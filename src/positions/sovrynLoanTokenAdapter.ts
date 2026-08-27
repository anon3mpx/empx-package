// ─── Sovryn-style loan token ("iToken") adapter ─────────────────────────────────
// Detects + values Sovryn Lend's iTokens (iRBTC, iDOC, iUSDT, iBPRO, iXUSD,
// iDLLR on Rootstock) — architecturally this bZx-derived "LoanToken" contract
// is the SAME rebase-via-exchange-rate model as Compound V2's cToken
// (balanceOf stays ~constant, value accrues via a growing per-token price),
// just with different function names:
//   - Compound V2: exchangeRateStored() + underlying()
//   - Sovryn iToken: tokenPrice() + loanTokenAddress()
// Formula is identical too: `underlyingRaw = balanceRaw * tokenPrice / 1e18`
// — confirmed against Sovryn's OWN `assetBalanceOf()` getter source
// (LoanTokenLogicStandard.sol: `balanceOf(_owner).mul(tokenPrice()).div(10**18)`),
// and cross-checked live (2026-07-04) against the real iRBTC deployment
// (0xa9DcDC63eaBb8a2b6f39D7fF9429d88340044a7A, from Sovryn-smart-contracts'
// own deployment manifest): `tokenPrice()` resolved to ~1.029e18,
// `loanTokenAddress()` resolved to WRBTC, `symbol()` = "iWRBTC".
//
// Detection: same fail-safe heuristic as Compound V2 — probe both
// `tokenPrice()` + `loanTokenAddress()`; if both resolve, treat it as an
// iToken. Zero seed list needed (probes any candidate ERC-20 balance).

import { Interface } from "ethers";
import type { Provider } from "ethers";
import { batchStaticCall, encodeCall, tryDecode, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
import type { CandidateToken, FungiblePosition, UnderlyingAmount } from "./types.js";

const ITOKEN_IFACE = new Interface([
  "function tokenPrice() view returns (uint256)",
  "function loanTokenAddress() view returns (address)",
  "function symbol() view returns (string)",
]);
const ERC20_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

export interface DetectSovrynLoanTokenOptions {
  provider: Provider;
  chainId: number;
  candidates: CandidateToken[];
  multicallAddress?: string | null;
}

export async function detectSovrynLoanTokenPositions(
  opts: DetectSovrynLoanTokenOptions,
): Promise<FungiblePosition[]> {
  const { provider, chainId, candidates } = opts;
  const multicallAddress = opts.multicallAddress ?? DEFAULT_MULTICALL3_ADDRESS;
  if (candidates.length === 0) return [];

  const probeCalls = candidates.flatMap((c) => [
    { target: c.address, allowFailure: true, callData: encodeCall(ITOKEN_IFACE, "tokenPrice") },
    { target: c.address, allowFailure: true, callData: encodeCall(ITOKEN_IFACE, "loanTokenAddress") },
  ]);
  const probeResults = await batchStaticCall(provider, probeCalls, multicallAddress);

  const iTokenCandidates: { candidate: CandidateToken; tokenPrice: bigint; underlyingAddress: string }[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const base = i * 2;
    const tokenPrice = tryDecode<bigint>(ITOKEN_IFACE, "tokenPrice", probeResults[base].returnData, probeResults[base].success);
    const underlyingAddress = tryDecode<string>(ITOKEN_IFACE, "loanTokenAddress", probeResults[base + 1].returnData, probeResults[base + 1].success);
    if (tokenPrice === null || underlyingAddress === null) continue;
    iTokenCandidates.push({ candidate: candidates[i], tokenPrice, underlyingAddress });
  }
  if (iTokenCandidates.length === 0) return [];

  const metaCalls = iTokenCandidates.flatMap((c) => [
    { target: c.candidate.address, allowFailure: true, callData: encodeCall(ITOKEN_IFACE, "symbol") },
    { target: c.underlyingAddress, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
    { target: c.underlyingAddress, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
  ]);
  const metaResults = await batchStaticCall(provider, metaCalls, multicallAddress);

  const positions: FungiblePosition[] = [];
  for (let i = 0; i < iTokenCandidates.length; i++) {
    const { candidate, tokenPrice, underlyingAddress } = iTokenCandidates[i];
    const base = i * 3;
    const iTokenSymbol = tryDecode<string>(ITOKEN_IFACE, "symbol", metaResults[base].returnData, metaResults[base].success);
    const underlyingSymbol = tryDecode<string>(ERC20_IFACE, "symbol", metaResults[base + 1].returnData, metaResults[base + 1].success);
    const underlyingDecimalsRaw = tryDecode<bigint>(ERC20_IFACE, "decimals", metaResults[base + 2].returnData, metaResults[base + 2].success);
    if (underlyingDecimalsRaw === null) continue;

    const decimals = Number(underlyingDecimalsRaw);
    const underlyingRaw = (candidate.balanceRaw * tokenPrice) / 10n ** 18n;
    const underlying: UnderlyingAmount[] = [{
      tokenAddress: underlyingAddress,
      symbol: underlyingSymbol ?? "?",
      decimals,
      amountRaw: underlyingRaw,
      amount: Number(underlyingRaw) / 10 ** decimals,
    }];

    positions.push({
      type: "fungible",
      kind: "sovryn-itoken",
      chainId,
      positionTokenAddress: candidate.address,
      positionTokenSymbol: iTokenSymbol ?? "?",
      positionTokenDecimals: 18, // iTokens conventionally use 18 decimals for the receipt itself
      balanceRaw: candidate.balanceRaw,
      balance: Number(candidate.balanceRaw) / 10 ** 18,
      underlying,
    });
  }

  return positions;
}
