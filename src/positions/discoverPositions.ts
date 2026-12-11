// ─── Position discovery orchestrator ────────────────────────────────────────────
// Runs all enabled position adapters against a wallet on one chain. When
// Multicall3 is enabled and adapterConcurrency > 1, wraps the provider in a
// transparent microtask Multicall3 coalescer so concurrent Step-1 probes merge
// into shared chunked `aggregate3` RPCs instead of firing 15+ separate batches.

import type { Provider } from "ethers";
import { createCoalescedMulticallProvider, resolveMulticallAddress } from "./multicall.js";
import { runWithConcurrency } from "./shared.js";
import { detectErc4626Positions } from "./erc4626Adapter.js";
import { detectAaveAtokenPositions } from "./aaveAdapter.js";
import { detectCompoundV2Positions } from "./compoundV2Adapter.js";
import { detectUniV2LpPositions } from "./uniV2LpAdapter.js";
import { detectCurvePositions } from "./curveAdapter.js";
import { detectClPositions } from "./uniV3PositionAdapter.js";
import { detectLiquityPositions } from "./liquityAdapter.js";
import { detectMorphoBluePositions } from "./morphoBlueAdapter.js";
import { detectCompoundV3Positions } from "./compoundV3Adapter.js";
import { detectCdpVaultPositions } from "./cdpVaultAdapter.js";
import { detectLiquityV1Positions } from "./liquityV1Adapter.js";
import { detectBalancerPositions } from "./balancerAdapter.js";
import { detectSovrynLoanTokenPositions } from "./sovrynLoanTokenAdapter.js";
import { detectLayerBankPositions } from "./layerBankAdapter.js";
import { detectSovrynDexPositions } from "./sovrynDexAdapter.js";
import type { CandidateToken, DetectedPosition } from "./types.js";
import type { WalletNftDiscoverySource } from "./discovery/types.js";

export interface DiscoverPositionsOptions {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  /** ERC-20 balances to probe (from the caller's existing balance scan). */
  candidateTokens: CandidateToken[];
  /** Override Multicall3 address, or pass `null` to force per-call fallback. */
  multicallAddress?: string | null;
  includeV3Positions?: boolean;
  includeLiquityPositions?: boolean;
  nftDiscoverySource?: WalletNftDiscoverySource;
  includeMorphoBluePositions?: boolean;
  includeCompoundV3Positions?: boolean;
  includeCdpVaultPositions?: boolean;
  includeLiquityV1Positions?: boolean;
  includeBalancerPositions?: boolean;
  /** Maximum number of independent adapter families queried concurrently.
   *  Defaults to all adapters (coalesced into shared chunked Multicall3 batches). */
  adapterConcurrency?: number;
  /** Optional head block forwarded to Liquity NFT log discovery to avoid redundant getBlockNumber(). */
  toBlock?: number;
  signal?: AbortSignal;
}

export function runPositionDetectorTasks<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
  concurrency: number,
): Promise<T[]> {
  return runWithConcurrency(tasks, concurrency, "adapterConcurrency");
}

export async function discoverPositions(
  opts: DiscoverPositionsOptions,
): Promise<DetectedPosition[]> {
  const { provider, chainId, walletAddress, candidateTokens, signal, toBlock } = opts;
  const resolvedMulticall = resolveMulticallAddress(opts.multicallAddress);
  const includeV3 = opts.includeV3Positions ?? true;
  const includeLiquity = opts.includeLiquityPositions ?? true;
  const includeMorphoBlue = opts.includeMorphoBluePositions ?? true;
  const includeCompoundV3 = opts.includeCompoundV3Positions ?? true;
  const includeCdpVault = opts.includeCdpVaultPositions ?? true;
  const includeLiquityV1 = opts.includeLiquityV1Positions ?? true;
  const includeBalancer = opts.includeBalancerPositions ?? true;

  const taskCount = 15;
  const concurrency = opts.adapterConcurrency ?? taskCount;
  const effectiveProvider = resolvedMulticall !== null && concurrency > 1
    ? createCoalescedMulticallProvider(provider, resolvedMulticall, { signal })
    : provider;

  const tasks: Array<() => Promise<DetectedPosition[]>> = [
    () => detectErc4626Positions({ provider: effectiveProvider, chainId, candidates: candidateTokens, multicallAddress: resolvedMulticall, signal }),
    () => detectAaveAtokenPositions({ provider: effectiveProvider, chainId, candidates: candidateTokens, multicallAddress: resolvedMulticall, signal }),
    () => detectCompoundV2Positions({ provider: effectiveProvider, chainId, candidates: candidateTokens, multicallAddress: resolvedMulticall, signal }),
    () => detectUniV2LpPositions({ provider: effectiveProvider, chainId, candidates: candidateTokens, multicallAddress: resolvedMulticall, signal }),
    () => detectCurvePositions({ provider: effectiveProvider, chainId, candidates: candidateTokens, multicallAddress: resolvedMulticall, signal }),
    () => detectSovrynLoanTokenPositions({ provider: effectiveProvider, chainId, candidates: candidateTokens, multicallAddress: resolvedMulticall, signal }),
    () => detectLayerBankPositions({ provider: effectiveProvider, chainId, candidates: candidateTokens, multicallAddress: resolvedMulticall, signal }),
    () => detectSovrynDexPositions({ provider: effectiveProvider, chainId, candidates: candidateTokens, multicallAddress: resolvedMulticall, signal }),
    () => includeV3 ? detectClPositions({ provider: effectiveProvider, chainId, walletAddress, multicallAddress: resolvedMulticall, signal }) : Promise.resolve([]),
    () => includeLiquity ? detectLiquityPositions({
      provider: effectiveProvider,
      chainId,
      walletAddress,
      multicallAddress: resolvedMulticall,
      nftDiscoverySource: opts.nftDiscoverySource,
      toBlock,
      signal,
    }) : Promise.resolve([]),
    () => includeMorphoBlue ? detectMorphoBluePositions({ provider: effectiveProvider, chainId, walletAddress, multicallAddress: resolvedMulticall, signal }) : Promise.resolve([]),
    () => includeCompoundV3 ? detectCompoundV3Positions({ provider: effectiveProvider, chainId, walletAddress, multicallAddress: resolvedMulticall, signal }) : Promise.resolve([]),
    () => includeCdpVault ? detectCdpVaultPositions({ provider: effectiveProvider, chainId, walletAddress, multicallAddress: resolvedMulticall, signal }) : Promise.resolve([]),
    () => includeLiquityV1 ? detectLiquityV1Positions({ provider: effectiveProvider, chainId, walletAddress, multicallAddress: resolvedMulticall, signal }) : Promise.resolve([]),
    () => includeBalancer ? detectBalancerPositions({ provider: effectiveProvider, chainId, candidates: candidateTokens, multicallAddress: resolvedMulticall, signal }) : Promise.resolve([]),
  ];

  const grouped = await runPositionDetectorTasks(tasks, concurrency);
  return grouped.flat();
}
