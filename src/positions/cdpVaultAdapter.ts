// ─── MakerDAO-style CDP adapter (Lista/Helio and similar forks) ─────────────────
import { Interface, ZeroAddress, type Provider } from "ethers";
import { batchStaticCall, encodeCall, resolveMulticallAddress, tryDecode } from "./multicall.js";
import { fetchTokenMetadata, toUnderlyingAmount } from "./shared.js";
import { getCdpVaultConfig } from "./cdpVaultConfig.js";
import type { CdpVaultPosition } from "./types.js";

const INTERACTION_IFACE = new Interface([
  "function locked(address token, address usr) view returns (uint256)",
  "function borrowed(address token, address usr) view returns (uint256)",
  "function hay() view returns (address)",
]);
const HAY_DATA = encodeCall(INTERACTION_IFACE, "hay");

export interface DetectCdpVaultOptions {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  multicallAddress?: string | null;
  signal?: AbortSignal;
}

export async function detectCdpVaultPositions(opts: DetectCdpVaultOptions): Promise<CdpVaultPosition[]> {
  const { provider, chainId, walletAddress, signal } = opts;
  const multicallAddress = resolveMulticallAddress(opts.multicallAddress);

  const configs = getCdpVaultConfig(chainId);
  if (configs.length === 0) return [];

  // Step 1: batch locked + borrowed + hay() across ALL configs in 1 single RPC!
  const calls: Array<{ target: string; allowFailure: boolean; callData: string }> = [];
  const configSlices: Array<{ start: number; hayIndex: number }> = [];
  for (const config of configs) {
    const start = calls.length;
    for (const token of config.collateralTokens) {
      calls.push(
        { target: config.interactionAddress, allowFailure: true, callData: encodeCall(INTERACTION_IFACE, "locked", [token, walletAddress]) },
        { target: config.interactionAddress, allowFailure: true, callData: encodeCall(INTERACTION_IFACE, "borrowed", [token, walletAddress]) },
      );
    }
    const hayIndex = calls.length;
    calls.push({ target: config.interactionAddress, allowFailure: true, callData: HAY_DATA });
    configSlices.push({ start, hayIndex });
  }

  const results = await batchStaticCall(provider, calls, multicallAddress, { signal });

  interface ActiveVault {
    config: typeof configs[number];
    token: string;
    lockedRaw: bigint;
    borrowedRaw: bigint;
    stableAddr: string | null;
  }
  const active: ActiveVault[] = [];
  for (let ci = 0; ci < configs.length; ci++) {
    const config = configs[ci];
    const { start, hayIndex } = configSlices[ci];
    const stableAddr = tryDecode<string>(
      INTERACTION_IFACE, "hay", results[hayIndex].returnData, results[hayIndex].success,
    );
    for (let ti = 0; ti < config.collateralTokens.length; ti++) {
      const base = start + ti * 2;
      const lockedRaw = tryDecode<bigint>(
        INTERACTION_IFACE, "locked", results[base].returnData, results[base].success,
      ) ?? 0n;
      const borrowedRaw = tryDecode<bigint>(
        INTERACTION_IFACE, "borrowed", results[base + 1].returnData, results[base + 1].success,
      ) ?? 0n;
      if (lockedRaw > 0n || borrowedRaw > 0n) {
        active.push({ config, token: config.collateralTokens[ti], lockedRaw, borrowedRaw, stableAddr });
      }
    }
  }
  if (active.length === 0) return [];

  const tokenAddrs = active.flatMap((a) => (a.stableAddr ? [a.token, a.stableAddr] : [a.token]));
  const metaMap = await fetchTokenMetadata(provider, chainId, tokenAddrs, multicallAddress, signal);

  const positions: CdpVaultPosition[] = [];
  for (const a of active) {
    const collMeta = metaMap.get(a.token.toLowerCase());
    if (!collMeta || collMeta.decimals === null) continue;
    const stableMeta = a.stableAddr ? metaMap.get(a.stableAddr.toLowerCase()) : undefined;
    const stableDecimals = stableMeta?.decimals ?? (a.stableAddr ? null : 18);
    if (stableDecimals === null) continue;

    positions.push({
      type: "cdp-vault",
      kind: "makerdao-style-cdp",
      chainId,
      interactionAddress: a.config.interactionAddress,
      protocolLabel: a.config.label,
      collateral: toUnderlyingAmount(a.token, collMeta.symbol, collMeta.decimals, a.lockedRaw),
      debt: toUnderlyingAmount(
        a.stableAddr ?? ZeroAddress,
        stableMeta?.symbol ?? "?",
        stableDecimals,
        a.borrowedRaw,
      ),
    });
  }

  return positions;
}
