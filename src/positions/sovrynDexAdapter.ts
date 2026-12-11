// ─── Sovryn Dex adapter (Bancor-fork AMM — Converter + pool-token model) ────────
import { getAddress, Interface, type Provider } from "ethers";
import { batchStaticCall, encodeCall, resolveMulticallAddress, tryDecode } from "./multicall.js";
import { ERC20_IFACE, fetchTokenMetadata, toHumanAmount, toUnderlyingAmount } from "./shared.js";
import type { CandidateToken, FungiblePosition, UnderlyingAmount } from "./types.js";

const OWNED_IFACE = new Interface(["function owner() view returns (address)"]);
const CONVERTER_IFACE = new Interface([
  "function anchor() view returns (address)",
  "function connectorTokenCount() view returns (uint16)",
  "function connectorTokens(uint256) view returns (address)",
  "function reserveBalance(address) view returns (uint256)",
]);
const CONTAINER_IFACE = new Interface(["function poolTokens() view returns (address[])"]);

const OWNER_DATA = encodeCall(OWNED_IFACE, "owner");
const ANCHOR_DATA = encodeCall(CONVERTER_IFACE, "anchor");
const CONNECTOR_COUNT_DATA = encodeCall(CONVERTER_IFACE, "connectorTokenCount");
const POOL_TOKENS_DATA = encodeCall(CONTAINER_IFACE, "poolTokens");
const TOTAL_SUPPLY_DATA = encodeCall(ERC20_IFACE, "totalSupply");
const SYMBOL_DATA = encodeCall(ERC20_IFACE, "symbol");

export interface DetectSovrynDexOptions {
  provider: Provider;
  chainId: number;
  candidates: CandidateToken[];
  multicallAddress?: string | null;
  signal?: AbortSignal;
}

export async function detectSovrynDexPositions(
  opts: DetectSovrynDexOptions,
): Promise<FungiblePosition[]> {
  const { provider, chainId, candidates, signal } = opts;
  const multicallAddress = resolveMulticallAddress(opts.multicallAddress);
  if (candidates.length === 0) return [];

  // Round 1: probe owner() for every candidate.
  const ownerResults = await batchStaticCall(
    provider,
    candidates.map((c) => ({ target: c.address, allowFailure: true, callData: OWNER_DATA })),
    multicallAddress,
    { signal },
  );

  const withOwner: Array<{ candidate: CandidateToken; owner: string }> = [];
  for (let i = 0; i < candidates.length; i++) {
    const owner = tryDecode<string>(OWNED_IFACE, "owner", ownerResults[i].returnData, ownerResults[i].success);
    if (owner !== null) withOwner.push({ candidate: candidates[i], owner });
  }
  if (withOwner.length === 0) return [];

  // Round 2: probe owner as both Converter and PoolTokensContainer (reusing
  // connectorCount from this round instead of re-fetching it in Round 3!).
  const round2Calls = withOwner.flatMap((x) => [
    { target: x.owner, allowFailure: true, callData: ANCHOR_DATA },
    { target: x.owner, allowFailure: true, callData: CONNECTOR_COUNT_DATA },
    { target: x.owner, allowFailure: true, callData: POOL_TOKENS_DATA },
    { target: x.owner, allowFailure: true, callData: OWNER_DATA },
  ]);
  const round2Results = await batchStaticCall(provider, round2Calls, multicallAddress, { signal });

  interface ReserveTask {
    candidate: CandidateToken;
    converterAddress: string;
    indices: number[];
  }
  const tasks: ReserveTask[] = [];
  for (let i = 0; i < withOwner.length; i++) {
    const base = i * 4;
    const { candidate, owner } = withOwner[i];
    const anchorAddr = tryDecode<string>(CONVERTER_IFACE, "anchor", round2Results[base].returnData, round2Results[base].success);
    const connectorCount = tryDecode<bigint>(CONVERTER_IFACE, "connectorTokenCount", round2Results[base + 1].returnData, round2Results[base + 1].success);
    const poolTokens = tryDecode<string[]>(CONTAINER_IFACE, "poolTokens", round2Results[base + 2].returnData, round2Results[base + 2].success);
    const containerOwner = tryDecode<string>(OWNED_IFACE, "owner", round2Results[base + 3].returnData, round2Results[base + 3].success);

    if (anchorAddr !== null && connectorCount !== null && anchorAddr.toLowerCase() === candidate.address.toLowerCase()) {
      const count = Number(connectorCount);
      if (count > 0) {
        tasks.push({ candidate, converterAddress: owner, indices: Array.from({ length: count }, (_, k) => k) });
      }
    } else if (poolTokens !== null && containerOwner !== null) {
      const idx = poolTokens.findIndex((t) => t.toLowerCase() === candidate.address.toLowerCase());
      if (idx >= 0) tasks.push({ candidate, converterAddress: containerOwner, indices: [idx] });
    }
  }
  if (tasks.length === 0) return [];

  // Round 3: fetch connectorTokens(idx) + LP totalSupply & symbol in 1 merged batch.
  const connectorTokenCalls = tasks.flatMap((t) =>
    t.indices.map((idx) => ({
      target: t.converterAddress,
      allowFailure: true,
      callData: encodeCall(CONVERTER_IFACE, "connectorTokens", [idx]),
    })),
  );
  const supplyCalls = tasks.flatMap((t) => [
    { target: t.candidate.address, allowFailure: true, callData: TOTAL_SUPPLY_DATA },
    { target: t.candidate.address, allowFailure: true, callData: SYMBOL_DATA },
  ]);
  const round3Results = await batchStaticCall(
    provider,
    [...connectorTokenCalls, ...supplyCalls],
    multicallAddress,
    { signal },
  );

  let cursor = 0;
  const reserveTokensByTask: string[][] = [];
  for (const t of tasks) {
    const tokens: string[] = [];
    for (let k = 0; k < t.indices.length; k++) {
      const r = round3Results[cursor++];
      const token = tryDecode<string>(CONVERTER_IFACE, "connectorTokens", r.returnData, r.success);
      if (token !== null) tokens.push(token);
    }
    reserveTokensByTask.push(tokens);
  }
  const supplyBase = connectorTokenCalls.length;

  // Round 4: fetch reserveBalance(token) + deduplicated/cached reserve token metadata in parallel!
  const reserveBalanceCalls = tasks.flatMap((t, ti) =>
    reserveTokensByTask[ti].map((token) => ({
      target: t.converterAddress,
      allowFailure: true,
      callData: encodeCall(CONVERTER_IFACE, "reserveBalance", [token]),
    })),
  );
  const allReserveTokens = reserveTokensByTask.flat();
  const [reserveBalanceResults, metaMap] = await Promise.all([
    batchStaticCall(provider, reserveBalanceCalls, multicallAddress, { signal }),
    fetchTokenMetadata(provider, chainId, allReserveTokens, multicallAddress, signal),
  ]);

  cursor = 0;
  const positions: FungiblePosition[] = [];
  for (let ti = 0; ti < tasks.length; ti++) {
    const { candidate } = tasks[ti];
    const tokens = reserveTokensByTask[ti];
    const balances: bigint[] = [];
    for (let k = 0; k < tokens.length; k++) {
      const r = reserveBalanceResults[cursor++];
      balances.push(tryDecode<bigint>(CONVERTER_IFACE, "reserveBalance", r.returnData, r.success) ?? 0n);
    }

    const totalSupply = tryDecode<bigint>(
      ERC20_IFACE, "totalSupply", round3Results[supplyBase + ti * 2].returnData, round3Results[supplyBase + ti * 2].success,
    );
    const lpSymbol = tryDecode<string>(
      ERC20_IFACE, "symbol", round3Results[supplyBase + ti * 2 + 1].returnData, round3Results[supplyBase + ti * 2 + 1].success,
    );
    if (totalSupply === null || totalSupply === 0n) continue;

    const underlying: UnderlyingAmount[] = [];
    for (let k = 0; k < tokens.length; k++) {
      const checksumToken = getAddress(tokens[k]);
      const meta = metaMap.get(checksumToken.toLowerCase());
      if (!meta || meta.decimals === null) continue;
      const amountRaw = (balances[k] * candidate.balanceRaw) / totalSupply;
      underlying.push(toUnderlyingAmount(checksumToken, meta.symbol, meta.decimals, amountRaw));
    }
    if (underlying.length === 0) continue;

    positions.push({
      type: "fungible",
      kind: "sovryn-dex-pool-token",
      chainId,
      positionTokenAddress: candidate.address,
      positionTokenSymbol: lpSymbol ?? "?",
      positionTokenDecimals: 18,
      balanceRaw: candidate.balanceRaw,
      balance: toHumanAmount(candidate.balanceRaw, 18),
      underlying,
    });
  }

  return positions;
}
