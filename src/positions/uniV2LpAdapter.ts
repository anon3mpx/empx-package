// ─── Uniswap-V2-style LP adapter ────────────────────────────────────────────────
// Auto-detects + values ANY Uniswap-V2-style LP token (Sushi, Pancake, and most
// AMM forks — even ve(3,3)-style DEXs like Aerodrome/Velodrome expose this same
// read interface for their pools). No protocol-specific code, no seed list.
//
// Detection: probe `token0()` + `token1()` + `getReserves()` + `totalSupply()`.
// If all four resolve, treat as an LP token — this exact 4-function shape is
// close to universal for constant-product-style pools.
// Valuation: wallet's underlying share = reserve * (balance / totalSupply).

import { Interface } from "ethers";
import type { Provider } from "ethers";
import { batchStaticCall, encodeCall, tryDecode, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
import type { CandidateToken, FungiblePosition, UnderlyingAmount } from "./types.js";

const PAIR_IFACE = new Interface([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
  "function totalSupply() view returns (uint256)",
  "function symbol() view returns (string)",
]);
const ERC20_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

export interface DetectUniV2LpOptions {
  provider: Provider;
  chainId: number;
  candidates: CandidateToken[];
  multicallAddress?: string | null;
}

export async function detectUniV2LpPositions(
  opts: DetectUniV2LpOptions,
): Promise<FungiblePosition[]> {
  const { provider, chainId, candidates } = opts;
  const multicallAddress = opts.multicallAddress ?? DEFAULT_MULTICALL3_ADDRESS;
  if (candidates.length === 0) return [];

  // Step 1: probe the 4-function LP shape on every candidate.
  const probeCalls = candidates.flatMap((c) => [
    { target: c.address, allowFailure: true, callData: encodeCall(PAIR_IFACE, "token0") },
    { target: c.address, allowFailure: true, callData: encodeCall(PAIR_IFACE, "token1") },
    { target: c.address, allowFailure: true, callData: encodeCall(PAIR_IFACE, "getReserves") },
    { target: c.address, allowFailure: true, callData: encodeCall(PAIR_IFACE, "totalSupply") },
  ]);
  const probeResults = await batchStaticCall(provider, probeCalls, multicallAddress);

  interface LpCandidate {
    candidate: CandidateToken;
    token0: string; token1: string;
    reserve0: bigint; reserve1: bigint;
    totalSupply: bigint;
  }
  const lpCandidates: LpCandidate[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const base = i * 4;
    const token0 = tryDecode<string>(PAIR_IFACE, "token0", probeResults[base].returnData, probeResults[base].success);
    const token1 = tryDecode<string>(PAIR_IFACE, "token1", probeResults[base + 1].returnData, probeResults[base + 1].success);
    const reserves = tryDecode<[bigint, bigint, number]>(PAIR_IFACE, "getReserves", probeResults[base + 2].returnData, probeResults[base + 2].success);
    const totalSupply = tryDecode<bigint>(PAIR_IFACE, "totalSupply", probeResults[base + 3].returnData, probeResults[base + 3].success);

    if (token0 === null || token1 === null || reserves === null || totalSupply === null || totalSupply === 0n) continue;
    lpCandidates.push({
      candidate: candidates[i], token0, token1,
      reserve0: reserves[0], reserve1: reserves[1], totalSupply,
    });
  }

  if (lpCandidates.length === 0) return [];

  // Step 2: fetch display metadata (LP symbol + both underlying tokens' symbol/decimals).
  const metaCalls = lpCandidates.flatMap((lp) => [
    { target: lp.candidate.address, allowFailure: true, callData: encodeCall(PAIR_IFACE, "symbol") },
    { target: lp.token0, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
    { target: lp.token0, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
    { target: lp.token1, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
    { target: lp.token1, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
  ]);
  const metaResults = await batchStaticCall(provider, metaCalls, multicallAddress);

  const positions: FungiblePosition[] = [];
  for (let i = 0; i < lpCandidates.length; i++) {
    const lp = lpCandidates[i];
    const base = i * 5;
    const lpSymbol = tryDecode<string>(PAIR_IFACE, "symbol", metaResults[base].returnData, metaResults[base].success);
    const symbol0 = tryDecode<string>(ERC20_IFACE, "symbol", metaResults[base + 1].returnData, metaResults[base + 1].success);
    const decimals0 = tryDecode<bigint>(ERC20_IFACE, "decimals", metaResults[base + 2].returnData, metaResults[base + 2].success);
    const symbol1 = tryDecode<string>(ERC20_IFACE, "symbol", metaResults[base + 3].returnData, metaResults[base + 3].success);
    const decimals1 = tryDecode<bigint>(ERC20_IFACE, "decimals", metaResults[base + 4].returnData, metaResults[base + 4].success);

    if (decimals0 === null || decimals1 === null) continue;

    const d0 = Number(decimals0);
    const d1 = Number(decimals1);
    // Pro-rata share of each reserve. Order matters: multiply before divide
    // to preserve precision with bigint math, matching on-chain semantics.
    const share0Raw = (lp.reserve0 * lp.candidate.balanceRaw) / lp.totalSupply;
    const share1Raw = (lp.reserve1 * lp.candidate.balanceRaw) / lp.totalSupply;

    const underlying: UnderlyingAmount[] = [
      { tokenAddress: lp.token0, symbol: symbol0 ?? "?", decimals: d0, amountRaw: share0Raw, amount: Number(share0Raw) / 10 ** d0 },
      { tokenAddress: lp.token1, symbol: symbol1 ?? "?", decimals: d1, amountRaw: share1Raw, amount: Number(share1Raw) / 10 ** d1 },
    ];

    positions.push({
      type: "fungible",
      kind: "uniswap-v2-lp",
      chainId,
      positionTokenAddress: lp.candidate.address,
      positionTokenSymbol: lpSymbol ?? `${symbol0}-${symbol1} LP`,
      positionTokenDecimals: 18, // LP tokens are conventionally 18 decimals; used only for raw-balance display
      balanceRaw: lp.candidate.balanceRaw,
      balance: Number(lp.candidate.balanceRaw) / 10 ** 18,
      underlying,
    });
  }

  return positions;
}
