// ─── Uniswap-V2-style LP adapter ────────────────────────────────────────────────
import { Interface, type Provider } from "ethers";
import { batchStaticCall, encodeCall, resolveMulticallAddress, tryDecode } from "./multicall.js";
import { ERC20_IFACE, fetchTokenMetadata, toHumanAmount, toUnderlyingAmount } from "./shared.js";
import type { CandidateToken, FungiblePosition } from "./types.js";

const PAIR_IFACE = new Interface([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
]);
const TOKEN0_DATA = encodeCall(PAIR_IFACE, "token0");
const TOKEN1_DATA = encodeCall(PAIR_IFACE, "token1");
const RESERVES_DATA = encodeCall(PAIR_IFACE, "getReserves");
const TOTAL_SUPPLY_DATA = encodeCall(ERC20_IFACE, "totalSupply");
const SYMBOL_DATA = encodeCall(ERC20_IFACE, "symbol");

export interface DetectUniV2LpOptions {
  provider: Provider;
  chainId: number;
  candidates: CandidateToken[];
  multicallAddress?: string | null;
  signal?: AbortSignal;
}

export async function detectUniV2LpPositions(
  opts: DetectUniV2LpOptions,
): Promise<FungiblePosition[]> {
  const { provider, chainId, candidates, signal } = opts;
  const multicallAddress = resolveMulticallAddress(opts.multicallAddress);
  if (candidates.length === 0) return [];

  // Step 1: lightweight 2-call probe (token0 + getReserves) instead of 4 calls per token.
  const probeCalls = candidates.flatMap((c) => [
    { target: c.address, allowFailure: true, callData: TOKEN0_DATA },
    { target: c.address, allowFailure: true, callData: RESERVES_DATA },
  ]);
  const probeResults = await batchStaticCall(provider, probeCalls, multicallAddress, { signal });

  interface MatchedPair {
    candidate: CandidateToken;
    token0: string;
    reserve0: bigint;
    reserve1: bigint;
  }
  const matched: MatchedPair[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const token0 = tryDecode<string>(
      PAIR_IFACE, "token0", probeResults[i * 2].returnData, probeResults[i * 2].success,
    );
    const reserves = tryDecode<[bigint, bigint, number]>(
      PAIR_IFACE, "getReserves", probeResults[i * 2 + 1].returnData, probeResults[i * 2 + 1].success,
    );
    if (token0 === null || reserves === null) continue;
    matched.push({ candidate: candidates[i], token0, reserve0: reserves[0], reserve1: reserves[1] });
  }
  if (matched.length === 0) return [];

  // Step 2: only for confirmed V2 pairs, fetch token1 + totalSupply + LP symbol.
  const pairCalls = matched.flatMap((m) => [
    { target: m.candidate.address, allowFailure: true, callData: TOKEN1_DATA },
    { target: m.candidate.address, allowFailure: true, callData: TOTAL_SUPPLY_DATA },
    { target: m.candidate.address, allowFailure: true, callData: SYMBOL_DATA },
  ]);
  const pairResults = await batchStaticCall(provider, pairCalls, multicallAddress, { signal });

  interface ResolvedPair extends MatchedPair {
    token1: string;
    totalSupply: bigint;
    lpSymbol: string | null;
  }
  const resolved: ResolvedPair[] = [];
  for (let i = 0; i < matched.length; i++) {
    const base = i * 3;
    const token1 = tryDecode<string>(
      PAIR_IFACE, "token1", pairResults[base].returnData, pairResults[base].success,
    );
    const totalSupply = tryDecode<bigint>(
      ERC20_IFACE, "totalSupply", pairResults[base + 1].returnData, pairResults[base + 1].success,
    );
    const lpSymbol = tryDecode<string>(
      ERC20_IFACE, "symbol", pairResults[base + 2].returnData, pairResults[base + 2].success,
    );
    if (token1 === null || totalSupply === null || totalSupply === 0n) continue;
    resolved.push({ ...matched[i], token1, totalSupply, lpSymbol });
  }
  if (resolved.length === 0) return [];

  // Step 3: deduplicated/cached token0 & token1 metadata.
  const metaMap = await fetchTokenMetadata(
    provider,
    chainId,
    resolved.flatMap((lp) => [lp.token0, lp.token1]),
    multicallAddress,
    signal,
  );

  const positions: FungiblePosition[] = [];
  for (const lp of resolved) {
    const m0 = metaMap.get(lp.token0.toLowerCase());
    const m1 = metaMap.get(lp.token1.toLowerCase());
    if (!m0 || m0.decimals === null || !m1 || m1.decimals === null) continue;

    const share0Raw = (lp.reserve0 * lp.candidate.balanceRaw) / lp.totalSupply;
    const share1Raw = (lp.reserve1 * lp.candidate.balanceRaw) / lp.totalSupply;
    const sym0 = m0.symbol ?? "?";
    const sym1 = m1.symbol ?? "?";

    positions.push({
      type: "fungible",
      kind: "uniswap-v2-lp",
      chainId,
      positionTokenAddress: lp.candidate.address,
      positionTokenSymbol: lp.lpSymbol ?? `${sym0}-${sym1} LP`,
      positionTokenDecimals: 18,
      balanceRaw: lp.candidate.balanceRaw,
      balance: toHumanAmount(lp.candidate.balanceRaw, 18),
      underlying: [
        toUnderlyingAmount(lp.token0, sym0, m0.decimals, share0Raw),
        toUnderlyingAmount(lp.token1, sym1, m1.decimals, share1Raw),
      ],
    });
  }

  return positions;
}
