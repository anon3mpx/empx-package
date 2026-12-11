// ─── Liquity-V1-style CDP adapter (LiquidLoans and similar forks) ────────────────
import { Interface, type Provider } from "ethers";
import { batchStaticCall, encodeCall, resolveMulticallAddress, tryDecode } from "./multicall.js";
import { fetchTokenMetadata, toUnderlyingAmount } from "./shared.js";
import { getLiquityV1Config } from "./liquityV1Config.js";
import type { LiquityV1Position } from "./types.js";

const STATUS_ACTIVE = 1n;

const TROVE_IFACE = new Interface([
  "function Troves(address) view returns (uint256 debt, uint256 coll, uint256 stake, uint8 status, uint128 arrayIndex)",
]);
const VAULT_IFACE = new Interface([
  "function Vaults(address) view returns (uint256 debt, uint256 coll, uint256 stake, uint8 status, uint128 arrayIndex)",
]);

export interface DetectLiquityV1Options {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  multicallAddress?: string | null;
  signal?: AbortSignal;
}

export async function detectLiquityV1Positions(opts: DetectLiquityV1Options): Promise<LiquityV1Position[]> {
  const { provider, chainId, walletAddress, signal } = opts;
  const multicallAddress = resolveMulticallAddress(opts.multicallAddress);

  const configs = getLiquityV1Config(chainId);
  if (configs.length === 0) return [];

  // Step 1: batch ALL Liquity-V1 forks on this chain into 1 single RPC!
  const calls = configs.map((config) => {
    const iface = config.namingScheme === "vault" ? VAULT_IFACE : TROVE_IFACE;
    const fnName = config.namingScheme === "vault" ? "Vaults" : "Troves";
    return {
      target: config.troveManagerAddress,
      allowFailure: true,
      callData: encodeCall(iface, fnName, [walletAddress]),
    };
  });
  const results = await batchStaticCall(provider, calls, multicallAddress, { signal });

  const active: Array<{ config: typeof configs[number]; debt: bigint; coll: bigint }> = [];
  for (let i = 0; i < configs.length; i++) {
    const config = configs[i];
    const iface = config.namingScheme === "vault" ? VAULT_IFACE : TROVE_IFACE;
    const fnName = config.namingScheme === "vault" ? "Vaults" : "Troves";
    const decoded = tryDecode<[bigint, bigint, bigint, bigint]>(
      iface, fnName, results[i].returnData, results[i].success,
    );
    if (decoded === null || decoded[3] !== STATUS_ACTIVE) continue;
    active.push({ config, debt: decoded[0], coll: decoded[1] });
  }
  if (active.length === 0) return [];

  const metaMap = await fetchTokenMetadata(
    provider,
    chainId,
    active.map((a) => a.config.stablecoinAddress),
    multicallAddress,
    signal,
  );

  const positions: LiquityV1Position[] = [];
  for (const { config, debt, coll } of active) {
    const stableMeta = metaMap.get(config.stablecoinAddress.toLowerCase());
    if (!stableMeta || stableMeta.decimals === null) continue;

    positions.push({
      type: "trove-v1",
      kind: "liquity-v1-vault",
      chainId,
      troveManagerAddress: config.troveManagerAddress,
      protocolLabel: config.label,
      status: "active",
      collateral: toUnderlyingAmount(
        config.collateralAddress,
        config.collateralSymbol,
        config.collateralDecimals,
        coll,
      ),
      debt: toUnderlyingAmount(
        config.stablecoinAddress,
        stableMeta.symbol,
        stableMeta.decimals,
        debt,
      ),
    });
  }

  return positions;
}
