import { getAddress, type Provider } from "ethers";
import { discoverPositions } from "./discoverPositions.js";
import {
  assertProviderChain,
  resolveCandidateBalancesAfterChainValidation,
} from "./discovery/resolveBalances.js";
import {
  getIncrementalFromBlock,
  isAnchoredAtHistoryStart,
  mergeDiscoveryState,
  normalizeDiscoveryState,
  pruneZeroBalanceAddresses,
} from "./discovery/state.js";
import { withRpcTipCoverage } from "./discovery/tipCoverage.js";
import type { WalletDiscoveryStore } from "./discovery/store.js";
import type {
  DiscoveryWarning,
  WalletDiscoveryState,
  WalletNftDiscoverySource,
  WalletTokenDiscoverySource,
} from "./discovery/types.js";
import { SqdTransferDiscoverySource } from "./discovery/sqdTransferSource.js";
import { awaitWithAbort } from "./discovery/awaitWithAbort.js";
import { discoverAaveV3UserTokens } from "./aaveV3Discovery.js";
import { getErc4626VaultAddresses } from "./erc4626Vaults.js";
import {
  errorMessage,
  runWithConcurrency,
  throwIfAborted,
  uniqueChecksumAddresses,
} from "./shared.js";
import type { CandidateToken, DetectedPosition } from "./types.js";

export const SQD_POSITION_CHAIN_IDS = [
  1,
  8453,
  42161,
  137,
  43114,
  146,
  143,
  999,
  80094,
] as const;

export type SqdPositionChainId = typeof SQD_POSITION_CHAIN_IDS[number];
export type WalletPositionsDiscoveryStatus = "complete" | "partial" | "unavailable";

const DEFAULT_DISCOVERY_TIMEOUT_MS = 45_000;
const DISCOVERY_GRACE_MS = 5_000;
const DEFAULT_DIRECT_ADAPTER_CONCURRENCY = 2;
const DEFAULT_CHAIN_CONCURRENCY = 3;

type PositionDiscoverySource = WalletTokenDiscoverySource & Partial<WalletNftDiscoverySource>;

export interface WalletPositionsDiscoverySummary {
  status: WalletPositionsDiscoveryStatus;
  source: string;
  targetBlock: number;
  indexedThroughBlock?: number;
  tipScannedThroughBlock?: number;
  warnings: DiscoveryWarning[];
}

export interface GetWalletPositionsOptions {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  previousDiscoveryState?: WalletDiscoveryState;
  discoveryStore?: WalletDiscoveryStore;
  discoverySource?: PositionDiscoverySource;
  signal?: AbortSignal;
  multicallAddress?: string | null;
  extraCandidateAddresses?: string[];
  extraCandidateTokens?: CandidateToken[];
  /** Independent adapter families queried concurrently. When Multicall3 is
   *  enabled, omitting this coalesces all adapters into shared chunked batches. */
  adapterConcurrency?: number;
  includeSeededVaults?: boolean;
  includeAaveV3?: boolean;
  includeV3Positions?: boolean;
  includeLiquityPositions?: boolean;
  includeMorphoBluePositions?: boolean;
  includeCompoundV3Positions?: boolean;
  includeCdpVaultPositions?: boolean;
  includeLiquityV1Positions?: boolean;
  includeBalancerPositions?: boolean;
  maxTipBlocks?: number;
  pruneZeroBalanceTokens?: boolean;
}

export interface GetWalletPositionsResult {
  walletAddress: string;
  chainId: SqdPositionChainId;
  positions: DetectedPosition[];
  candidates: CandidateToken[];
  discovery: WalletPositionsDiscoverySummary;
  nextDiscoveryState: WalletDiscoveryState;
}

export interface WalletPositionsChainInput {
  chainId: number;
  provider: Provider;
  previousDiscoveryState?: WalletDiscoveryState;
  multicallAddress?: string | null;
  extraCandidateAddresses?: string[];
  extraCandidateTokens?: CandidateToken[];
  adapterConcurrency?: number;
  includeSeededVaults?: boolean;
  includeAaveV3?: boolean;
  includeV3Positions?: boolean;
  includeLiquityPositions?: boolean;
  includeMorphoBluePositions?: boolean;
  includeCompoundV3Positions?: boolean;
  includeCdpVaultPositions?: boolean;
  includeLiquityV1Positions?: boolean;
  includeBalancerPositions?: boolean;
  maxTipBlocks?: number;
  pruneZeroBalanceTokens?: boolean;
}

export interface GetWalletPositionsAcrossChainsOptions {
  walletAddress: string;
  chains: WalletPositionsChainInput[];
  discoverySource?: PositionDiscoverySource;
  discoveryStore?: WalletDiscoveryStore;
  chainConcurrency?: number;
  signal?: AbortSignal;
}

export interface WalletPositionsChainFailure {
  chainId: number;
  error: string;
}

export interface GetWalletPositionsAcrossChainsResult {
  walletAddress: string;
  positions: DetectedPosition[];
  results: GetWalletPositionsResult[];
  failures: WalletPositionsChainFailure[];
  complete: boolean;
}

function isSqdPositionChainId(chainId: number): chainId is SqdPositionChainId {
  return (SQD_POSITION_CHAIN_IDS as readonly number[]).includes(chainId);
}

function requireSqdPositionChainId(chainId: number): SqdPositionChainId {
  if (!isSqdPositionChainId(chainId)) {
    throw new Error(`SQD positions are not enabled for chain ${chainId}`);
  }
  return chainId;
}

function timeoutSignal(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const deadline = AbortSignal.timeout(ms);
  return signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
}

function sourceSupportsNftDiscovery(
  source: PositionDiscoverySource,
): source is WalletTokenDiscoverySource & WalletNftDiscoverySource {
  return typeof source.discoverReceivedTokenIds === "function";
}

function mergeCandidateTokens(
  discovered: readonly CandidateToken[],
  extra: readonly CandidateToken[] | undefined,
  probedAddresses: readonly string[],
): CandidateToken[] {
  const merged = new Map<string, CandidateToken>();
  for (const token of discovered) {
    const checksum = getAddress(token.address);
    merged.set(checksum.toLowerCase(), { address: checksum, balanceRaw: token.balanceRaw });
  }
  const probed = new Set(probedAddresses.map((address) => address.toLowerCase()));
  if (extra) {
    for (const token of extra) {
      if (token.balanceRaw <= 0n) continue;
      const checksum = getAddress(token.address);
      const key = checksum.toLowerCase();
      if (probed.has(key) || merged.has(key)) continue;
      merged.set(key, { address: checksum, balanceRaw: token.balanceRaw });
    }
  }
  return [...merged.values()];
}

export async function getWalletPositions(
  options: GetWalletPositionsOptions,
): Promise<GetWalletPositionsResult> {
  const chainId = requireSqdPositionChainId(options.chainId);
  const walletAddress = getAddress(options.walletAddress);
  const baseSource = options.discoverySource ?? new SqdTransferDiscoverySource();
  const maxTipBlocks = options.maxTipBlocks;
  const source: PositionDiscoverySource = maxTipBlocks === 0
    ? baseSource
    : withRpcTipCoverage(baseSource, {
        provider: options.provider,
        maxTipBlocks,
        skipChainValidation: true,
      });

  // Parallelize startup preflight: chain verification + block head + store load (1 RTT instead of 3).
  const [storedState, , targetBlock] = await Promise.all([
    options.previousDiscoveryState === undefined && options.discoveryStore !== undefined
      ? options.discoveryStore.get(chainId, walletAddress)
      : Promise.resolve(undefined),
    assertProviderChain(options.provider, chainId),
    options.provider.getBlockNumber(),
  ]);

  const previousState = normalizeDiscoveryState(
    options.previousDiscoveryState ?? storedState ?? { tokenAddresses: [] },
  );
  const resumable = isAnchoredAtHistoryStart(previousState);

  let state = previousState;
  let discoverySource = "discovery-state";
  let discoveryStatus: WalletPositionsDiscoveryStatus = "unavailable";
  let tipScannedThroughBlock: number | undefined;
  const discoveryWarnings: DiscoveryWarning[] = [];
  const discoverySignal = timeoutSignal(options.signal, DEFAULT_DISCOVERY_TIMEOUT_MS);
  const hardSignal = timeoutSignal(
    options.signal,
    DEFAULT_DISCOVERY_TIMEOUT_MS + DISCOVERY_GRACE_MS,
  );
  const includeSeededVaults = options.includeSeededVaults ?? true;
  const includeAaveV3 = options.includeAaveV3 ?? true;
  const pruneZeroBalanceTokens = options.pruneZeroBalanceTokens ?? true;
  const extraCandidateTokens = options.extraCandidateTokens ?? [];

  const aavePromise = includeAaveV3
    ? discoverAaveV3UserTokens({
        provider: options.provider,
        chainId,
        walletAddress,
        multicallAddress: options.multicallAddress,
        signal: discoverySignal,
        throwOnFailure: true,
      }).catch((error: unknown) => {
        throwIfAborted(options.signal);
        discoveryWarnings.push({
          code: "PROTOCOL_DISCOVERY_FAILED",
          message: `Aave V3 discovery failed: ${errorMessage(error)}`,
        });
        return [] as CandidateToken[];
      })
    : Promise.resolve([] as CandidateToken[]);

  async function discoverFromSqd(): Promise<void> {
    if (resumable && (previousState.indexedThroughBlock ?? -1) >= targetBlock) {
      discoveryStatus = "complete";
      return;
    }
    try {
      const discovery = await awaitWithAbort(
        source.discoverTokenAddresses({
          chainId,
          walletAddress,
          fromBlock: resumable ? getIncrementalFromBlock(previousState) : undefined,
          toBlock: targetBlock,
          signal: discoverySignal,
        }),
        hardSignal,
      );
      throwIfAborted(options.signal);
      discoverySource = discovery.source;
      state = mergeDiscoveryState(previousState, {
        tokenAddresses: discovery.tokenAddresses,
        indexedThroughBlock: discovery.indexedThroughBlock,
        complete: discovery.complete,
        scannedFromBlock: discovery.scannedFromBlock,
        coversHistoryStart: discovery.coversHistoryStart,
      });
      discoveryWarnings.push(...discovery.warnings);
      tipScannedThroughBlock = discovery.tipScannedThroughBlock;
      const coveredThrough = discovery.complete
        ? Math.max(discovery.indexedThroughBlock, tipScannedThroughBlock ?? -1)
        : discovery.indexedThroughBlock;
      const reachedTarget = discovery.complete && coveredThrough >= targetBlock;
      discoveryStatus = reachedTarget ? "complete" : "partial";
      if (!reachedTarget && !discoveryWarnings.some(
        (warning) => warning.code === "PARTIAL_COVERAGE",
      )) {
        discoveryWarnings.push({
          code: "PARTIAL_COVERAGE",
          message: `Discovery covered through block ${coveredThrough}, below RPC head ${targetBlock}`,
          fromBlock: coveredThrough + 1,
          toBlock: targetBlock,
        });
      }
    } catch (error) {
      throwIfAborted(options.signal);
      discoveryStatus = previousState.indexedThroughBlock === undefined
        ? "unavailable"
        : "partial";
      discoveryWarnings.push({
        code: "SOURCE_UNAVAILABLE",
        message: `SQD position discovery unavailable; returning positions from protocol seeds and known contracts: ${errorMessage(error)}`,
      });
    }
  }

  const [, aaveCandidates] = await Promise.all([discoverFromSqd(), aavePromise]);

  const probeAddresses = uniqueChecksumAddresses([
    ...state.tokenAddresses,
    ...(includeSeededVaults ? getErc4626VaultAddresses(chainId) : []),
    ...(options.extraCandidateAddresses ?? []),
  ]);
  const balances = await resolveCandidateBalancesAfterChainValidation({
    provider: options.provider,
    chainId,
    walletAddress,
    tokenAddresses: probeAddresses,
    multicallAddress: options.multicallAddress,
    signal: options.signal,
  });
  const candidates = mergeCandidateTokens(
    mergeCandidateTokens(balances.candidates, extraCandidateTokens, probeAddresses),
    aaveCandidates,
    probeAddresses,
  );
  const pruned = pruneZeroBalanceTokens
    ? pruneZeroBalanceAddresses(state, balances.zeroBalanceAddresses)
    : state;
  state = {
    ...pruned,
    tokenAddresses: uniqueChecksumAddresses([
      ...pruned.tokenAddresses,
      ...candidates.map((token) => token.address),
    ]),
  };

  if (options.discoveryStore !== undefined) {
    await options.discoveryStore.set(chainId, walletAddress, state);
  }

  const resolvedAdapterConcurrency = options.adapterConcurrency
    ?? (options.multicallAddress === null ? DEFAULT_DIRECT_ADAPTER_CONCURRENCY : undefined);

  const positions = await discoverPositions({
    provider: options.provider,
    chainId,
    walletAddress,
    candidateTokens: candidates,
    multicallAddress: options.multicallAddress,
    nftDiscoverySource: sourceSupportsNftDiscovery(source) ? source : undefined,
    adapterConcurrency: resolvedAdapterConcurrency,
    includeV3Positions: options.includeV3Positions,
    includeLiquityPositions: options.includeLiquityPositions,
    includeMorphoBluePositions: options.includeMorphoBluePositions,
    includeCompoundV3Positions: options.includeCompoundV3Positions,
    includeCdpVaultPositions: options.includeCdpVaultPositions,
    includeLiquityV1Positions: options.includeLiquityV1Positions,
    includeBalancerPositions: options.includeBalancerPositions,
    toBlock: targetBlock,
    signal: options.signal,
  });

  return {
    walletAddress,
    chainId,
    positions,
    candidates,
    discovery: {
      status: discoveryStatus,
      source: discoverySource,
      targetBlock,
      ...(state.indexedThroughBlock === undefined
        ? {}
        : { indexedThroughBlock: state.indexedThroughBlock }),
      ...(tipScannedThroughBlock === undefined ? {} : { tipScannedThroughBlock }),
      warnings: [...discoveryWarnings, ...balances.warnings],
    },
    nextDiscoveryState: state,
  };
}

export async function getWalletPositionsAcrossChains(
  options: GetWalletPositionsAcrossChainsOptions,
): Promise<GetWalletPositionsAcrossChainsResult> {
  const walletAddress = getAddress(options.walletAddress);
  const uniqueChains = new Map<number, WalletPositionsChainInput>();
  for (const chain of options.chains) {
    requireSqdPositionChainId(chain.chainId);
    if (!uniqueChains.has(chain.chainId)) uniqueChains.set(chain.chainId, chain);
  }
  const chains = [...uniqueChains.values()];
  const source = options.discoverySource ?? new SqdTransferDiscoverySource();
  const concurrency = options.chainConcurrency ?? DEFAULT_CHAIN_CONCURRENCY;

  const outcomes = await runWithConcurrency(
    chains.map((chain) => async (): Promise<{ ok: true; value: GetWalletPositionsResult } | { ok: false; failure: WalletPositionsChainFailure }> => {
      try {
        const value = await getWalletPositions({
          ...chain,
          walletAddress,
          discoverySource: source,
          discoveryStore: options.discoveryStore,
          signal: options.signal,
        });
        return { ok: true, value };
      } catch (error) {
        return { ok: false, failure: { chainId: chain.chainId, error: errorMessage(error) } };
      }
    }),
    concurrency,
    "chainConcurrency",
  );

  const results: GetWalletPositionsResult[] = [];
  const failures: WalletPositionsChainFailure[] = [];
  for (const outcome of outcomes) {
    if (outcome.ok) results.push(outcome.value);
    else failures.push(outcome.failure);
  }

  return {
    walletAddress,
    positions: results.flatMap((result) => result.positions),
    results,
    failures,
    complete: failures.length === 0
      && results.length === chains.length
      && results.every((result) => result.discovery.status === "complete"),
  };
}
