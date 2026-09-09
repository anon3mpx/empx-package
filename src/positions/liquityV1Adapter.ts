// ─── Liquity-V1-style CDP adapter (LiquidLoans and similar forks) ────────────────
// Values Liquity-V1-family CDP positions. Discovery is direct — no NFT
// balance gate, no log scan, no derivation guessing (all real problems for
// the V2 "Trove" adapter, liquityAdapter.ts) — the wallet's own address IS
// the position key: `Troves(address)` / `Vaults(address)` in the fork's
// single TroveManager contract. Verified against liquity/dev's own
// TroveManager.sol (2026-07-03): `Trove { debt, coll, stake, status,
// arrayIndex }`, Status enum nonExistent=0/active=1/closedByOwner=2/
// closedByLiquidation=3/closedByRedemption=4 — only `active` represents an
// open position with real collateral/debt.

import { Interface } from "ethers";
import type { Provider } from "ethers";
import { batchStaticCall, encodeCall, tryDecode, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
import { getLiquityV1Config } from "./liquityV1Config.js";
import type { LiquityV1Position, UnderlyingAmount } from "./types.js";

const STATUS_ACTIVE = 1n;

const TROVE_IFACE = new Interface([
  "function Troves(address) view returns (uint256 debt, uint256 coll, uint256 stake, uint8 status, uint128 arrayIndex)",
]);
const VAULT_IFACE = new Interface([
  "function Vaults(address) view returns (uint256 debt, uint256 coll, uint256 stake, uint8 status, uint128 arrayIndex)",
]);
const ERC20_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

export interface DetectLiquityV1Options {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  multicallAddress?: string | null;
}

/**
 * Discovers and values Liquity-V1-family CDP positions across all seeded
 * forks on a chain. One direct mapping read per seeded fork — no NFT gate,
 * no log scan (unlike the V2 adapter), since positions are keyed by address.
 */
export async function detectLiquityV1Positions(opts: DetectLiquityV1Options): Promise<LiquityV1Position[]> {
  const { provider, chainId, walletAddress } = opts;
  const multicallAddress = opts.multicallAddress ?? DEFAULT_MULTICALL3_ADDRESS;

  const configs = getLiquityV1Config(chainId);
  if (configs.length === 0) return [];

  const positions: LiquityV1Position[] = [];

  for (const config of configs) {
    const iface = config.namingScheme === "vault" ? VAULT_IFACE : TROVE_IFACE;
    const fnName = config.namingScheme === "vault" ? "Vaults" : "Troves";

    const [result] = await batchStaticCall(provider, [
      { target: config.troveManagerAddress, allowFailure: true, callData: encodeCall(iface, fnName, [walletAddress]) },
    ], multicallAddress);
    const decoded = tryDecode<[bigint, bigint, bigint, bigint]>(iface, fnName, result.returnData, result.success);
    if (decoded === null) continue;
    const [debt, coll, , status] = decoded;
    if (status !== STATUS_ACTIVE) continue;

    // Stablecoin metadata (fetch symbol/decimals). Collateral metadata comes
    // straight from the seed config — it's usually the chain's native gas
    // token, which has no ERC-20 contract to probe.
    const metaCalls = [
      { target: config.stablecoinAddress, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
      { target: config.stablecoinAddress, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
    ];
    const metaResults = await batchStaticCall(provider, metaCalls, multicallAddress);
    const stableSymbol = tryDecode<string>(ERC20_IFACE, "symbol", metaResults[0].returnData, metaResults[0].success) ?? "?";
    const stableDecimalsRaw = tryDecode<bigint>(ERC20_IFACE, "decimals", metaResults[1].returnData, metaResults[1].success);
    const stableDecimals = stableDecimalsRaw !== null ? Number(stableDecimalsRaw) : 18;

    const collateral: UnderlyingAmount = {
      tokenAddress: config.collateralAddress, symbol: config.collateralSymbol, decimals: config.collateralDecimals,
      amountRaw: coll, amount: Number(coll) / 10 ** config.collateralDecimals,
    };
    const debtAmount: UnderlyingAmount = {
      tokenAddress: config.stablecoinAddress, symbol: stableSymbol, decimals: stableDecimals,
      amountRaw: debt, amount: Number(debt) / 10 ** stableDecimals,
    };

    positions.push({
      type: "trove-v1",
      kind: "liquity-v1-vault",
      chainId,
      troveManagerAddress: config.troveManagerAddress,
      protocolLabel: config.label,
      status: "active",
      collateral,
      debt: debtAmount,
    });
  }

  return positions;
}
