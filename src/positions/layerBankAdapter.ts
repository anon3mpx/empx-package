// ─── LayerBank-style loan token ("LToken") adapter ──────────────────────────────
// Detects + values LayerBank's LTokens (lRBTC, etc.) — LayerBank's own docs
// and DefiLlama's adapter (which routes it through DefiLlama's generic
// "compound" TVL helper) both confirm this is architecturally the same
// rebase-via-exchange-rate model as Compound V2's cToken, just with slightly
// different names:
//   - Compound V2: exchangeRateStored() + underlying()
//   - LayerBank LToken: exchangeRate() + underlying() (same name as Compound)
// Verified live (2026-07-04) against the real RSK deployment: Core/Comptroller
// at 0xc30991623fb2a63E6e1B59A29987E1EEE57447bF (`allMarkets()` — NOT
// `getAllMarkets()`, despite that being DefiLlama's label for it) returned 5
// real LToken markets; lRBTC (0x30d6a5CFE5EA4B32123b961eBF1168940E2131A3) has
// `underlying()` == the zero address (native-token market convention) and
// `exchangeRate()` resolved. Manual math (`balanceOf * exchangeRate / 1e18`)
// matched the protocol's own `underlyingBalanceOf()` getter exactly for a
// real holder, confirming the formula.
//
// Detection: same fail-safe heuristic as Compound V2 — probe both
// `exchangeRate()` + `underlying()`; if both resolve, treat it as an LToken.
// Zero seed list needed (probes any candidate ERC-20 balance). Native-token
// markets (underlying() == 0x0) fall back to the LToken's own symbol with
// its leading "l" stripped (LayerBank's own naming convention, e.g.
// "lRBTC" -> "RBTC") since there's no ERC-20 contract to query for a native
// gas token's symbol/decimals; native EVM gas tokens are conventionally 18 decimals.

import { Interface, ZeroAddress } from "ethers";
import type { Provider } from "ethers";
import { batchStaticCall, encodeCall, tryDecode, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
import type { CandidateToken, FungiblePosition, UnderlyingAmount } from "./types.js";

const LTOKEN_IFACE = new Interface([
  "function exchangeRate() view returns (uint256)",
  "function underlying() view returns (address)",
  "function symbol() view returns (string)",
]);
const ERC20_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

export interface DetectLayerBankOptions {
  provider: Provider;
  chainId: number;
  candidates: CandidateToken[];
  multicallAddress?: string | null;
}

export async function detectLayerBankPositions(
  opts: DetectLayerBankOptions,
): Promise<FungiblePosition[]> {
  const { provider, chainId, candidates } = opts;
  const multicallAddress = opts.multicallAddress ?? DEFAULT_MULTICALL3_ADDRESS;
  if (candidates.length === 0) return [];

  const probeCalls = candidates.flatMap((c) => [
    { target: c.address, allowFailure: true, callData: encodeCall(LTOKEN_IFACE, "exchangeRate") },
    { target: c.address, allowFailure: true, callData: encodeCall(LTOKEN_IFACE, "underlying") },
    { target: c.address, allowFailure: true, callData: encodeCall(LTOKEN_IFACE, "symbol") },
  ]);
  const probeResults = await batchStaticCall(provider, probeCalls, multicallAddress);

  const lTokenCandidates: { candidate: CandidateToken; exchangeRate: bigint; underlyingAddress: string; lTokenSymbol: string | null }[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const base = i * 3;
    const exchangeRate = tryDecode<bigint>(LTOKEN_IFACE, "exchangeRate", probeResults[base].returnData, probeResults[base].success);
    const underlyingAddress = tryDecode<string>(LTOKEN_IFACE, "underlying", probeResults[base + 1].returnData, probeResults[base + 1].success);
    const lTokenSymbol = tryDecode<string>(LTOKEN_IFACE, "symbol", probeResults[base + 2].returnData, probeResults[base + 2].success);
    if (exchangeRate === null || underlyingAddress === null) continue;
    lTokenCandidates.push({ candidate: candidates[i], exchangeRate, underlyingAddress, lTokenSymbol });
  }
  if (lTokenCandidates.length === 0) return [];

  const nonNativeCandidates = lTokenCandidates.filter((c) => c.underlyingAddress !== ZeroAddress);
  const metaCalls = nonNativeCandidates.flatMap((c) => [
    { target: c.underlyingAddress, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
    { target: c.underlyingAddress, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
  ]);
  const metaResults = await batchStaticCall(provider, metaCalls, multicallAddress);

  const positions: FungiblePosition[] = [];
  let metaCursor = 0;
  for (const c of lTokenCandidates) {
    const { candidate, exchangeRate, underlyingAddress, lTokenSymbol } = c;

    let underlyingSymbol: string | null;
    let decimals: number;
    if (underlyingAddress === ZeroAddress) {
      underlyingSymbol = lTokenSymbol?.replace(/^l/, "") ?? "?";
      decimals = 18;
    } else {
      underlyingSymbol = tryDecode<string>(ERC20_IFACE, "symbol", metaResults[metaCursor].returnData, metaResults[metaCursor].success);
      const decimalsRaw = tryDecode<bigint>(ERC20_IFACE, "decimals", metaResults[metaCursor + 1].returnData, metaResults[metaCursor + 1].success);
      metaCursor += 2;
      if (decimalsRaw === null) continue;
      decimals = Number(decimalsRaw);
    }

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
      kind: "layerbank-ltoken",
      chainId,
      positionTokenAddress: candidate.address,
      positionTokenSymbol: lTokenSymbol ?? "?",
      positionTokenDecimals: 18, // LTokens conventionally use 18 decimals for the receipt itself
      balanceRaw: candidate.balanceRaw,
      balance: Number(candidate.balanceRaw) / 10 ** 18,
      underlying,
    });
  }

  return positions;
}
