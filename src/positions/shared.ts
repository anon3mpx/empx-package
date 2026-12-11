// ─── Shared utilities for position adapters & discovery ───────────────────────

import { Interface, ZeroAddress, formatUnits, getAddress, type Provider } from "ethers";
import { batchStaticCall, encodeCall, resolveMulticallAddress, tryDecode, unwrapProvider } from "./multicall.js";
import type { CandidateToken, FungiblePosition, UnderlyingAmount } from "./types.js";

export const ERC20_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
]);

const SYMBOL_CALLDATA = encodeCall(ERC20_IFACE, "symbol");
const DECIMALS_CALLDATA = encodeCall(ERC20_IFACE, "decimals");

export interface TokenMetadata {
  symbol: string | null;
  decimals: number | null;
}

const MAX_TOKEN_META_CACHE = 4_096;
const tokenMetaCacheByProvider = new WeakMap<Provider, Map<string, TokenMetadata>>();

function getProviderTokenCache(provider: Provider): Map<string, TokenMetadata> {
  const keyProvider = unwrapProvider(provider);
  let map = tokenMetaCacheByProvider.get(keyProvider);
  if (!map) {
    map = new Map<string, TokenMetadata>();
    tokenMetaCacheByProvider.set(keyProvider, map);
  }
  return map;
}

function setCachedTokenMeta(map: Map<string, TokenMetadata>, key: string, value: TokenMetadata): void {
  if (map.size >= MAX_TOKEN_META_CACHE) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * Deduplicated, bounded-cached ERC-20 metadata lookup (`symbol()` + `decimals()`),
 * scoped per underlying Provider so separate providers/forks never collide.
 */
export async function fetchTokenMetadata(
  provider: Provider,
  chainId: number,
  addresses: readonly string[],
  multicallAddress: string | null,
  signal?: AbortSignal,
): Promise<Map<string, TokenMetadata>> {
  const tokenMetaCache = getProviderTokenCache(provider);
  const result = new Map<string, TokenMetadata>();
  const toFetch: Array<{ address: string; lower: string; cacheKey: string }> = [];
  const seen = new Set<string>();

  for (const rawAddr of addresses) {
    if (!rawAddr) continue;
    const lower = rawAddr.toLowerCase();
    if (lower === ZeroAddress || seen.has(lower)) continue;
    seen.add(lower);

    const cacheKey = `${chainId}:${lower}`;
    const cached = tokenMetaCache.get(cacheKey);
    if (cached) {
      result.set(lower, cached);
    } else {
      toFetch.push({ address: rawAddr, lower, cacheKey });
    }
  }

  if (toFetch.length > 0) {
    const calls = toFetch.flatMap((t) => [
      { target: t.address, allowFailure: true, callData: SYMBOL_CALLDATA },
      { target: t.address, allowFailure: true, callData: DECIMALS_CALLDATA },
    ]);
    const responses = await batchStaticCall(provider, calls, multicallAddress, { signal });
    for (let i = 0; i < toFetch.length; i++) {
      const symRes = responses[i * 2];
      const decRes = responses[i * 2 + 1];
      const symbol = tryDecode<string>(ERC20_IFACE, "symbol", symRes?.returnData ?? "0x", symRes?.success ?? false);
      const decRaw = tryDecode<bigint>(ERC20_IFACE, "decimals", decRes?.returnData ?? "0x", decRes?.success ?? false);
      const meta: TokenMetadata = { symbol, decimals: decRaw !== null ? Number(decRaw) : null };
      result.set(toFetch[i].lower, meta);
      if (meta.decimals !== null) {
        setCachedTokenMeta(tokenMetaCache, toFetch[i].cacheKey, meta);
      }
    }
  }

  return result;
}

export function toHumanAmount(amountRaw: bigint, decimals: number): number {
  return Number(formatUnits(amountRaw, decimals));
}

export function toUnderlyingAmount(
  tokenAddress: string,
  symbol: string | null,
  decimals: number,
  amountRaw: bigint,
): UnderlyingAmount {
  return {
    tokenAddress,
    symbol: symbol ?? "?",
    decimals,
    amountRaw,
    amount: toHumanAmount(amountRaw, decimals),
  };
}

export function assertBlockHeight(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a safe non-negative integer`);
  }
}

export function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} must be a positive integer`);
  }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new Error("Operation aborted");
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function uniqueChecksumAddresses(addresses: readonly string[]): string[] {
  const unique = new Map<string, string>();
  for (const address of addresses) {
    const checksum = getAddress(address);
    const key = checksum.toLowerCase();
    if (!unique.has(key)) unique.set(key, checksum);
  }
  return [...unique.values()];
}

export async function runWithConcurrency<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
  concurrency: number,
  label = "concurrency",
): Promise<T[]> {
  assertPositiveInteger(concurrency, label);
  const results = new Array<T>(tasks.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < tasks.length) {
      const index = nextIndex++;
      results[index] = await tasks[index]();
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()),
  );
  return results;
}

// ─── Shared exchange-rate lending receipt adapter ─────────────────────────────
// Powers Compound V2 cTokens, Sovryn iTokens, and LayerBank LTokens with one
// unified 2-round multicall implementation (~250 LOC deduplicated).

export interface ExchangeRateReceiptSpec {
  kind: "compound-v2-ctoken" | "sovryn-itoken" | "layerbank-ltoken";
  rateFn: string;
  underlyingFn: string;
  receiptDecimals: number;
  allowNativeUnderlying?: boolean;
  nativeSymbolTransform?: (receiptSymbol: string | null) => string;
}

export interface DetectExchangeRateReceiptOptions {
  provider: Provider;
  chainId: number;
  candidates: CandidateToken[];
  multicallAddress?: string | null;
  signal?: AbortSignal;
}

export async function detectExchangeRateReceiptPositions(
  opts: DetectExchangeRateReceiptOptions,
  spec: ExchangeRateReceiptSpec,
  iface: Interface,
): Promise<FungiblePosition[]> {
  const { provider, chainId, candidates, signal } = opts;
  const multicallAddress = resolveMulticallAddress(opts.multicallAddress);
  if (candidates.length === 0) return [];

  const rateData = encodeCall(iface, spec.rateFn);
  const underlyingData = encodeCall(iface, spec.underlyingFn);
  const probeCalls = candidates.flatMap((c) => [
    { target: c.address, allowFailure: true, callData: rateData },
    { target: c.address, allowFailure: true, callData: underlyingData },
  ]);
  const probeResults = await batchStaticCall(provider, probeCalls, multicallAddress, { signal });

  const matched: Array<{ candidate: CandidateToken; rate: bigint; underlyingAddress: string }> = [];
  for (let i = 0; i < candidates.length; i++) {
    const base = i * 2;
    const rate = tryDecode<bigint>(iface, spec.rateFn, probeResults[base].returnData, probeResults[base].success);
    const underlyingAddress = tryDecode<string>(
      iface, spec.underlyingFn, probeResults[base + 1].returnData, probeResults[base + 1].success,
    );
    if (rate === null || underlyingAddress === null) continue;
    matched.push({ candidate: candidates[i], rate, underlyingAddress });
  }
  if (matched.length === 0) return [];

  // Fetch receipt symbols + underlying token metadata (deduped & cached) in parallel.
  const symbolCalls = matched.map((m) => ({
    target: m.candidate.address, allowFailure: true, callData: SYMBOL_CALLDATA,
  }));
  const underlyingAddrs = matched
    .map((m) => m.underlyingAddress)
    .filter((a) => a.toLowerCase() !== ZeroAddress);

  const [symbolResults, metaMap] = await Promise.all([
    batchStaticCall(provider, symbolCalls, multicallAddress, { signal }),
    fetchTokenMetadata(provider, chainId, underlyingAddrs, multicallAddress, signal),
  ]);

  const positions: FungiblePosition[] = [];
  for (let i = 0; i < matched.length; i++) {
    const { candidate, rate, underlyingAddress } = matched[i];
    const receiptSymbol = tryDecode<string>(
      ERC20_IFACE, "symbol", symbolResults[i].returnData, symbolResults[i].success,
    );

    let underlyingSymbol: string | null;
    let decimals: number;
    if (spec.allowNativeUnderlying && underlyingAddress.toLowerCase() === ZeroAddress) {
      underlyingSymbol = spec.nativeSymbolTransform ? spec.nativeSymbolTransform(receiptSymbol) : "?";
      decimals = 18;
    } else {
      const meta = metaMap.get(underlyingAddress.toLowerCase());
      if (!meta || meta.decimals === null) continue;
      underlyingSymbol = meta.symbol;
      decimals = meta.decimals;
    }

    const underlyingRaw = (candidate.balanceRaw * rate) / 10n ** 18n;
    positions.push({
      type: "fungible",
      kind: spec.kind,
      chainId,
      positionTokenAddress: candidate.address,
      positionTokenSymbol: receiptSymbol ?? "?",
      positionTokenDecimals: spec.receiptDecimals,
      balanceRaw: candidate.balanceRaw,
      balance: toHumanAmount(candidate.balanceRaw, spec.receiptDecimals),
      underlying: [toUnderlyingAmount(underlyingAddress, underlyingSymbol, decimals, underlyingRaw)],
    });
  }

  return positions;
}
