// ─── Price Quotes ─────────────────────────────────────────────────────────────
import { Interface, formatUnits, type Provider } from "ethers";
import type { ChainConfig, QuoteUSDResult } from "../types.js";
import { ERROR_CODES } from "../types.js";
import { EmpxError } from "./errors.js";
import { findBestPath } from "./pathfinder.js";

const ERC20_META_IFACE = new Interface([
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
]);
const DECIMALS_DATA = ERC20_META_IFACE.encodeFunctionData("decimals");
const SYMBOL_DATA = ERC20_META_IFACE.encodeFunctionData("symbol");

const MAX_CACHE_ENTRIES = 2_048;
const DEFAULT_PRICE_CONCURRENCY = 8;

const _decimalsCache = new Map<string, number>();
const _decimalsInFlight = new Map<string, Promise<number>>();
const _symbolCache = new Map<string, string>();
const _symbolInFlight = new Map<string, Promise<string>>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export async function getTokenDecimals(
  provider: Provider,
  chainConfig: ChainConfig,
  tokenAddress: string,
): Promise<number> {
  if (tokenAddress.toLowerCase() === chainConfig.NATIVE_ADDRESS.toLowerCase()) {
    return chainConfig.nativeCurrency.decimals;
  }

  const cacheKey = `${chainConfig.chainId}:${tokenAddress.toLowerCase()}`;
  const cached = _decimalsCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const existing = _decimalsInFlight.get(cacheKey);
  if (existing) return existing;

  const req = provider
    .call({ to: tokenAddress, data: DECIMALS_DATA })
    .then((raw) => {
      const [dec] = ERC20_META_IFACE.decodeFunctionResult("decimals", raw);
      const num = Number(dec);
      setBounded(_decimalsCache, cacheKey, num);
      return num;
    })
    .finally(() => {
      _decimalsInFlight.delete(cacheKey);
    });

  _decimalsInFlight.set(cacheKey, req);
  return req;
}

export async function getTokenSymbol(
  provider: Provider,
  chainConfig: ChainConfig,
  tokenAddress: string,
): Promise<string> {
  if (tokenAddress.toLowerCase() === chainConfig.NATIVE_ADDRESS.toLowerCase()) {
    return chainConfig.nativeCurrency.symbol;
  }

  const cacheKey = `${chainConfig.chainId}:${tokenAddress.toLowerCase()}`;
  const cached = _symbolCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const existing = _symbolInFlight.get(cacheKey);
  if (existing) return existing;

  const req = provider
    .call({ to: tokenAddress, data: SYMBOL_DATA })
    .then((raw) => {
      const [sym] = ERC20_META_IFACE.decodeFunctionResult("symbol", raw);
      const str = String(sym);
      setBounded(_symbolCache, cacheKey, str);
      return str;
    })
    .finally(() => {
      _symbolInFlight.delete(cacheKey);
    });

  _symbolInFlight.set(cacheKey, req);
  return req;
}

export async function getTokenPriceUSD(
  provider: Provider,
  chainConfig: ChainConfig,
  tokenAddress: string,
  maxSteps = 3,
): Promise<number> {
  const stableAddress = chainConfig.USD_STABLE;
  const stableDecimals = chainConfig.USD_STABLE_DECIMALS;

  if (tokenAddress.toLowerCase() === stableAddress.toLowerCase()) {
    return 1.0;
  }

  const tokenDecimals = await getTokenDecimals(provider, chainConfig, tokenAddress);
  const oneUnit = 10n ** BigInt(tokenDecimals);

  const path = await findBestPath(
    provider, chainConfig, oneUnit,
    tokenAddress, stableAddress, maxSteps,
  );

  if (path.amounts.length === 0) return 0;
  const rawOut = BigInt(path.amounts[path.amounts.length - 1]);
  return Number(formatUnits(rawOut, stableDecimals));
}

function roundUsd(value: number): number {
  if (value === 0) return 0;
  // Preserve precision for low-price tokens (e.g. PLS ~$0.00004) while keeping
  // clean 6-decimal formatting for normal prices >= $0.01.
  if (Math.abs(value) < 0.01) return Number(value.toPrecision(6));
  return parseFloat(value.toFixed(6));
}

export async function getQuoteUSD(
  provider: Provider,
  chainConfig: ChainConfig,
  tokenAddress: string,
  rawAmount: string | bigint,
  maxSteps = 3,
): Promise<QuoteUSDResult> {
  const decimals = await getTokenDecimals(provider, chainConfig, tokenAddress);
  const pricePerToken = await getTokenPriceUSD(provider, chainConfig, tokenAddress, maxSteps);

  const humanAmount = Number(formatUnits(BigInt(rawAmount), decimals));
  const usd = humanAmount * pricePerToken;
  const clampedDecimals = Math.min(Math.max(decimals, 0), 20);

  return {
    usd: roundUsd(usd),
    pricePerToken: roundUsd(pricePerToken),
    decimals,
    humanAmount: parseFloat(humanAmount.toFixed(clampedDecimals)),
  };
}

export async function getMultipleTokenPricesUSD(
  provider: Provider,
  chainConfig: ChainConfig,
  tokenAddresses: string[],
  maxSteps = 3,
): Promise<Record<string, number>> {
  const uniqueByLower = new Map<string, string[]>();
  for (const addr of tokenAddresses) {
    const key = addr.toLowerCase();
    const list = uniqueByLower.get(key);
    if (list) list.push(addr);
    else uniqueByLower.set(key, [addr]);
  }

  const uniqueKeys = [...uniqueByLower.values()];
  const prices: Record<string, number> = {};
  let fatalError: unknown = null;
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (nextIndex < uniqueKeys.length && fatalError === null) {
      const group = uniqueKeys[nextIndex++];
      try {
        const price = await getTokenPriceUSD(provider, chainConfig, group[0], maxSteps);
        for (const addr of group) prices[addr] = price;
      } catch (err) {
        if (err instanceof EmpxError && err.code === ERROR_CODES.X402_PAYMENT_FAILED) {
          fatalError = err;
          return;
        }
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(DEFAULT_PRICE_CONCURRENCY, uniqueKeys.length) }, () => worker()),
  );

  if (fatalError !== null) throw fatalError;
  return prices;
}
