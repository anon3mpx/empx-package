// ─── Aave-V3-style aToken adapter ───────────────────────────────────────────────
// Detects + values Aave V3 aTokens and forks that kept the same interface
// (Radiant, Spark, Kinza, Seamless, and most Aave-V3-derived money markets —
// forks typically reuse the AToken.sol contract with light modification).
// `getWalletPositions()` also seeds official Aave V3 pools and feeds current
// `getUserReserveData` balances in as candidates, so this adapter no longer
// depends on Transfer history to see aTokens or variable-debt tokens.
//
// IMPORTANT — this is a HEURISTIC, not an EIP. Unlike ERC-4626, there is no
// formal standard for "this ERC-20 is an interest-bearing lending receipt."
// We detect via `UNDERLYING_ASSET_ADDRESS()`, a getter present on Aave V2/V3
// AToken contracts and most forks that didn't rename it. This is FAIL-SAFE,
// not fail-dangerous: if a fork renamed/removed the getter, the position is
// simply not detected (never mis-valued) — the call is read-only.
//
// Valuation: aTokens rebase 1:1 with the underlying (balanceOf already
// reflects principal + accrued interest in underlying units) — no conversion
// math needed, unlike ERC-4626's convertToAssets.

import { Interface } from "ethers";
import type { Provider } from "ethers";
import { batchStaticCall, encodeCall, tryDecode, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
import type { CandidateToken, FungiblePosition, UnderlyingAmount } from "./types.js";

const ATOKEN_IFACE = new Interface([
  "function UNDERLYING_ASSET_ADDRESS() view returns (address)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);
const ERC20_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

export interface DetectAaveOptions {
  provider: Provider;
  chainId: number;
  candidates: CandidateToken[];
  multicallAddress?: string | null;
}

export async function detectAaveAtokenPositions(
  opts: DetectAaveOptions,
): Promise<FungiblePosition[]> {
  const { provider, chainId, candidates } = opts;
  const multicallAddress = opts.multicallAddress ?? DEFAULT_MULTICALL3_ADDRESS;
  if (candidates.length === 0) return [];

  const underlyingCalls = candidates.map((c) => ({
    target: c.address,
    allowFailure: true,
    callData: encodeCall(ATOKEN_IFACE, "UNDERLYING_ASSET_ADDRESS"),
  }));
  const underlyingResults = await batchStaticCall(provider, underlyingCalls, multicallAddress);

  const aTokenCandidates = candidates
    .map((c, i) => ({
      candidate: c,
      underlyingAddress: tryDecode<string>(
        ATOKEN_IFACE, "UNDERLYING_ASSET_ADDRESS", underlyingResults[i].returnData, underlyingResults[i].success,
      ),
    }))
    .filter((c): c is { candidate: CandidateToken; underlyingAddress: string } => c.underlyingAddress !== null);

  if (aTokenCandidates.length === 0) return [];

  const calls = aTokenCandidates.flatMap((a) => [
    { target: a.candidate.address, allowFailure: true, callData: encodeCall(ATOKEN_IFACE, "symbol") },
    { target: a.underlyingAddress, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
    { target: a.underlyingAddress, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
  ]);
  const results = await batchStaticCall(provider, calls, multicallAddress);

  const positions: FungiblePosition[] = [];
  for (let i = 0; i < aTokenCandidates.length; i++) {
    const { candidate, underlyingAddress } = aTokenCandidates[i];
    const base = i * 3;
    const aTokenSymbol = tryDecode<string>(ATOKEN_IFACE, "symbol", results[base].returnData, results[base].success);
    const underlyingSymbol = tryDecode<string>(ERC20_IFACE, "symbol", results[base + 1].returnData, results[base + 1].success);
    const underlyingDecimals = tryDecode<bigint>(ERC20_IFACE, "decimals", results[base + 2].returnData, results[base + 2].success);

    if (underlyingDecimals === null) continue; // couldn't confirm underlying — skip rather than mis-value

    const decimals = Number(underlyingDecimals);
    // aTokens are 1:1 with the underlying in underlying-decimal units.
    const underlying: UnderlyingAmount[] = [{
      tokenAddress: underlyingAddress,
      symbol: underlyingSymbol ?? "?",
      decimals,
      amountRaw: candidate.balanceRaw,
      amount: Number(candidate.balanceRaw) / 10 ** decimals,
    }];

    positions.push({
      type: "fungible",
      kind: "aave-atoken",
      chainId,
      positionTokenAddress: candidate.address,
      positionTokenSymbol: aTokenSymbol ?? "?",
      positionTokenDecimals: decimals,
      balanceRaw: candidate.balanceRaw,
      balance: Number(candidate.balanceRaw) / 10 ** decimals,
      underlying,
    });
  }

  return positions;
}
