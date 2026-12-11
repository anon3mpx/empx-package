// ─── ERC-4626 vault adapter ─────────────────────────────────────────────────────
import { Interface, type Provider } from "ethers";
import { batchStaticCall, encodeCall, resolveMulticallAddress, tryDecode } from "./multicall.js";
import { ERC20_IFACE, fetchTokenMetadata, toHumanAmount, toUnderlyingAmount } from "./shared.js";
import type { CandidateToken, FungiblePosition } from "./types.js";

const VAULT_IFACE = new Interface([
  "function asset() view returns (address)",
  "function convertToAssets(uint256 shares) view returns (uint256 assets)",
]);
const ASSET_DATA = encodeCall(VAULT_IFACE, "asset");
const SYMBOL_DATA = encodeCall(ERC20_IFACE, "symbol");
const DECIMALS_DATA = encodeCall(ERC20_IFACE, "decimals");

export interface DetectErc4626Options {
  provider: Provider;
  chainId: number;
  candidates: CandidateToken[];
  multicallAddress?: string | null;
  signal?: AbortSignal;
}

export async function detectErc4626Positions(
  opts: DetectErc4626Options,
): Promise<FungiblePosition[]> {
  const { provider, chainId, candidates, signal } = opts;
  const multicallAddress = resolveMulticallAddress(opts.multicallAddress);
  if (candidates.length === 0) return [];

  const assetResults = await batchStaticCall(
    provider,
    candidates.map((c) => ({ target: c.address, allowFailure: true, callData: ASSET_DATA })),
    multicallAddress,
    { signal },
  );

  const vaultCandidates: Array<{ candidate: CandidateToken; assetAddress: string }> = [];
  for (let i = 0; i < candidates.length; i++) {
    const assetAddress = tryDecode<string>(
      VAULT_IFACE, "asset", assetResults[i].returnData, assetResults[i].success,
    );
    if (assetAddress !== null) vaultCandidates.push({ candidate: candidates[i], assetAddress });
  }
  if (vaultCandidates.length === 0) return [];

  const vaultCalls = vaultCandidates.flatMap((v) => [
    { target: v.candidate.address, allowFailure: true, callData: encodeCall(VAULT_IFACE, "convertToAssets", [v.candidate.balanceRaw]) },
    { target: v.candidate.address, allowFailure: true, callData: SYMBOL_DATA },
    { target: v.candidate.address, allowFailure: true, callData: DECIMALS_DATA },
  ]);

  const [vaultResults, underlyingMeta] = await Promise.all([
    batchStaticCall(provider, vaultCalls, multicallAddress, { signal }),
    fetchTokenMetadata(
      provider,
      chainId,
      vaultCandidates.map((v) => v.assetAddress),
      multicallAddress,
      signal,
    ),
  ]);

  const positions: FungiblePosition[] = [];
  for (let i = 0; i < vaultCandidates.length; i++) {
    const { candidate, assetAddress } = vaultCandidates[i];
    const base = i * 3;
    const assetsRaw = tryDecode<bigint>(
      VAULT_IFACE, "convertToAssets", vaultResults[base].returnData, vaultResults[base].success,
    );
    const vaultSymbol = tryDecode<string>(
      ERC20_IFACE, "symbol", vaultResults[base + 1].returnData, vaultResults[base + 1].success,
    );
    const vaultDecimalsRaw = tryDecode<bigint>(
      ERC20_IFACE, "decimals", vaultResults[base + 2].returnData, vaultResults[base + 2].success,
    );
    const uMeta = underlyingMeta.get(assetAddress.toLowerCase());
    if (assetsRaw === null || !uMeta || uMeta.decimals === null) continue;

    const decimals = uMeta.decimals;
    const vaultDecimals = vaultDecimalsRaw !== null ? Number(vaultDecimalsRaw) : decimals;
    positions.push({
      type: "fungible",
      kind: "erc4626-vault",
      chainId,
      positionTokenAddress: candidate.address,
      positionTokenSymbol: vaultSymbol ?? "?",
      positionTokenDecimals: vaultDecimals,
      balanceRaw: candidate.balanceRaw,
      balance: toHumanAmount(candidate.balanceRaw, vaultDecimals),
      underlying: [toUnderlyingAmount(assetAddress, uMeta.symbol, decimals, assetsRaw)],
    });
  }

  return positions;
}
