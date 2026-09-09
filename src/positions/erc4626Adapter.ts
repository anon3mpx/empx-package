// ─── ERC-4626 vault adapter ─────────────────────────────────────────────────────
// Auto-detects + values ANY conformant ERC-4626 tokenized vault (Morpho
// MetaMorpho, Euler, and most yield vaults). Zero protocol-specific valuation
// code — this is a real EIP with a strict interface, so any candidate ERC-20
// that answers `asset()` is treated as a vault share. Known Morpho vault
// share tokens are seeded in `erc4626Vaults.ts` so `getWalletPositions()` can
// probe them even when Transfer history never saw the mint.
//
// Detection: call `asset()`. Non-4626 tokens don't implement it and the call
// reverts/fails to decode — we simply skip them (no false-positive risk: a
// misidentified token would fail the follow-up `convertToAssets` call too).
// Valuation: `convertToAssets(balance)` converts shares → underlying units
// directly (accounts for accrued yield baked into the exchange rate).

import { Interface } from "ethers";
import type { Provider } from "ethers";
import { batchStaticCall, encodeCall, tryDecode, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
import type { CandidateToken, FungiblePosition, UnderlyingAmount } from "./types.js";

const VAULT_IFACE = new Interface([
  "function asset() view returns (address)",
  "function convertToAssets(uint256 shares) view returns (uint256 assets)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);
const ERC20_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

export interface DetectErc4626Options {
  provider: Provider;
  chainId: number;
  candidates: CandidateToken[];
  multicallAddress?: string | null;
}

export async function detectErc4626Positions(
  opts: DetectErc4626Options,
): Promise<FungiblePosition[]> {
  const { provider, chainId, candidates } = opts;
  const multicallAddress = opts.multicallAddress ?? DEFAULT_MULTICALL3_ADDRESS;
  if (candidates.length === 0) return [];

  // Step 1: probe `asset()` on every candidate.
  const assetCalls = candidates.map((c) => ({
    target: c.address,
    allowFailure: true,
    callData: encodeCall(VAULT_IFACE, "asset"),
  }));
  const assetResults = await batchStaticCall(provider, assetCalls, multicallAddress);

  const vaultCandidates = candidates
    .map((c, i) => ({
      candidate: c,
      assetAddress: tryDecode<string>(VAULT_IFACE, "asset", assetResults[i].returnData, assetResults[i].success),
    }))
    .filter((c): c is { candidate: CandidateToken; assetAddress: string } => c.assetAddress !== null);

  if (vaultCandidates.length === 0) return [];

  // Step 2: for confirmed vault candidates, fetch convertToAssets + display
  // metadata (vault symbol/decimals, underlying symbol/decimals) in one batch.
  const calls = vaultCandidates.flatMap((v) => [
    { target: v.candidate.address, allowFailure: true, callData: encodeCall(VAULT_IFACE, "convertToAssets", [v.candidate.balanceRaw]) },
    { target: v.candidate.address, allowFailure: true, callData: encodeCall(VAULT_IFACE, "symbol") },
    { target: v.candidate.address, allowFailure: true, callData: encodeCall(VAULT_IFACE, "decimals") },
    { target: v.assetAddress, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
    { target: v.assetAddress, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
  ]);
  const results = await batchStaticCall(provider, calls, multicallAddress);

  const positions: FungiblePosition[] = [];
  for (let i = 0; i < vaultCandidates.length; i++) {
    const { candidate, assetAddress } = vaultCandidates[i];
    const base = i * 5;
    const assetsRaw = tryDecode<bigint>(VAULT_IFACE, "convertToAssets", results[base].returnData, results[base].success);
    const vaultSymbol = tryDecode<string>(VAULT_IFACE, "symbol", results[base + 1].returnData, results[base + 1].success);
    const vaultDecimalsRaw = tryDecode<bigint>(VAULT_IFACE, "decimals", results[base + 2].returnData, results[base + 2].success);
    const underlyingSymbol = tryDecode<string>(ERC20_IFACE, "symbol", results[base + 3].returnData, results[base + 3].success);
    const underlyingDecimals = tryDecode<bigint>(ERC20_IFACE, "decimals", results[base + 4].returnData, results[base + 4].success);

    if (assetsRaw === null || underlyingDecimals === null) continue; // not a real 4626 vault after all

    const decimals = Number(underlyingDecimals);
    const underlying: UnderlyingAmount[] = [{
      tokenAddress: assetAddress,
      symbol: underlyingSymbol ?? "?",
      decimals,
      amountRaw: assetsRaw,
      amount: Number(assetsRaw) / 10 ** decimals,
    }];

    // Vault SHARE decimals are NOT guaranteed to match the underlying's
    // (e.g. an 18-decimal share wrapping 6-decimal USDC is common — Morpho
    // MetaMorpho vaults do exactly this). Using the underlying's decimals
    // here would silently misdisplay the raw share balance by orders of
    // magnitude; valuation is unaffected (convertToAssets already returns
    // underlying units), only this display field depends on it.
    const vaultDecimals = vaultDecimalsRaw !== null ? Number(vaultDecimalsRaw) : decimals;
    positions.push({
      type: "fungible",
      kind: "erc4626-vault",
      chainId,
      positionTokenAddress: candidate.address,
      positionTokenSymbol: vaultSymbol ?? "?",
      positionTokenDecimals: vaultDecimals,
      balanceRaw: candidate.balanceRaw,
      balance: Number(candidate.balanceRaw) / 10 ** vaultDecimals,
      underlying,
    });
  }

  return positions;
}
