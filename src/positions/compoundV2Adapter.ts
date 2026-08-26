// ─── Compound-V2-style cToken adapter ───────────────────────────────────────────
// Detects + values Compound V2 cTokens and the very widely-forked lending
// pattern (Venus — $984M on BSC alone — plus many other Compound V2 forks).
// This is a DIFFERENT interest-bearing-token model than Aave's aToken:
//
//   - Aave aTokens: rebase 1:1 with the underlying (balanceOf grows over
//     time in underlying units — no conversion math needed).
//   - Compound-V2-style cTokens: balanceOf stays roughly constant; instead
//     each cToken redeems for a growing amount of underlying via
//     `exchangeRateStored()`. Non-rebasing, appreciating-exchange-rate.
//
// Verified live (2026-07-02) against Venus's real vUSDC on BSC
// (0xecA88125a5ADbe82614ffC12D0DB554E2e2867C8, cross-checked via official
// Venus docs + BscScan's own page title): `underlying()` resolved to BSC's
// canonical USDC, `exchangeRateStored()` + `totalSupply()` both responded.
//
// Formula: `underlyingRaw = cTokenBalanceRaw * exchangeRateStored / 1e18` —
// this is Compound's own documented, protocol-level-scaled formula; the
// decimals adjustment between the cToken (conventionally 8 decimals) and the
// underlying is already baked into how the protocol computes
// exchangeRateStored, so no separate decimals math is needed here.
//
// Detection: same fail-safe heuristic as the Aave adapter — try
// `exchangeRateStored()` + `underlying()`; if both resolve, treat it as a
// Compound-V2-style position. Read-only, so a false miss just means "not
// detected," never a mis-valued position.

import { Interface } from "ethers";
import type { Provider } from "ethers";
import { batchStaticCall, encodeCall, tryDecode, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
import type { CandidateToken, FungiblePosition, UnderlyingAmount } from "./types.js";

const CTOKEN_IFACE = new Interface([
  "function exchangeRateStored() view returns (uint256)",
  "function underlying() view returns (address)",
  "function symbol() view returns (string)",
]);
const ERC20_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

export interface DetectCompoundV2Options {
  provider: Provider;
  chainId: number;
  candidates: CandidateToken[];
  multicallAddress?: string | null;
}

export async function detectCompoundV2Positions(
  opts: DetectCompoundV2Options,
): Promise<FungiblePosition[]> {
  const { provider, chainId, candidates } = opts;
  const multicallAddress = opts.multicallAddress ?? DEFAULT_MULTICALL3_ADDRESS;
  if (candidates.length === 0) return [];

  // Step 1: probe both `exchangeRateStored()` and `underlying()` on every
  // candidate — require BOTH to resolve before treating it as a cToken
  // (guards against a token that coincidentally implements only one).
  const probeCalls = candidates.flatMap((c) => [
    { target: c.address, allowFailure: true, callData: encodeCall(CTOKEN_IFACE, "exchangeRateStored") },
    { target: c.address, allowFailure: true, callData: encodeCall(CTOKEN_IFACE, "underlying") },
  ]);
  const probeResults = await batchStaticCall(provider, probeCalls, multicallAddress);

  const cTokenCandidates: { candidate: CandidateToken; exchangeRate: bigint; underlyingAddress: string }[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const base = i * 2;
    const exchangeRate = tryDecode<bigint>(CTOKEN_IFACE, "exchangeRateStored", probeResults[base].returnData, probeResults[base].success);
    const underlyingAddress = tryDecode<string>(CTOKEN_IFACE, "underlying", probeResults[base + 1].returnData, probeResults[base + 1].success);
    if (exchangeRate === null || underlyingAddress === null) continue;
    cTokenCandidates.push({ candidate: candidates[i], exchangeRate, underlyingAddress });
  }
  if (cTokenCandidates.length === 0) return [];

  // Step 2: display metadata — cToken symbol + underlying symbol/decimals.
  const metaCalls = cTokenCandidates.flatMap((c) => [
    { target: c.candidate.address, allowFailure: true, callData: encodeCall(CTOKEN_IFACE, "symbol") },
    { target: c.underlyingAddress, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
    { target: c.underlyingAddress, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
  ]);
  const metaResults = await batchStaticCall(provider, metaCalls, multicallAddress);

  const positions: FungiblePosition[] = [];
  for (let i = 0; i < cTokenCandidates.length; i++) {
    const { candidate, exchangeRate, underlyingAddress } = cTokenCandidates[i];
    const base = i * 3;
    const cTokenSymbol = tryDecode<string>(CTOKEN_IFACE, "symbol", metaResults[base].returnData, metaResults[base].success);
    const underlyingSymbol = tryDecode<string>(ERC20_IFACE, "symbol", metaResults[base + 1].returnData, metaResults[base + 1].success);
    const underlyingDecimalsRaw = tryDecode<bigint>(ERC20_IFACE, "decimals", metaResults[base + 2].returnData, metaResults[base + 2].success);
    if (underlyingDecimalsRaw === null) continue;

    const decimals = Number(underlyingDecimalsRaw);
    const underlyingRaw = (candidate.balanceRaw * exchangeRate) / 10n ** 18n;
    const underlying: UnderlyingAmount[] = [{
      tokenAddress: underlyingAddress,
      symbol: underlyingSymbol ?? "?",
      decimals,
      amountRaw: underlyingRaw,
      amount: Number(underlyingRaw) / 10 ** decimals,
    }];

    positions.push({
      type: "fungible",
      kind: "compound-v2-ctoken",
      chainId,
      positionTokenAddress: candidate.address,
      positionTokenSymbol: cTokenSymbol ?? "?",
      positionTokenDecimals: 8, // Compound-V2-style cTokens conventionally use 8 decimals for the receipt itself
      balanceRaw: candidate.balanceRaw,
      balance: Number(candidate.balanceRaw) / 10 ** 8,
      underlying,
    });
  }

  return positions;
}
