import { getAddress } from "ethers";
import type { Provider } from "ethers";
import { discoverPositions } from "./discoverPositions.js";
import {
  assertProviderChain,
  resolveCandidateBalancesAfterChainValidation,
} from "./discovery/resolveBalances.js";
import {
  getIncrementalFromBlock,
  mergeDiscoveryState,
  normalizeDiscoveryState,
} from "./discovery/state.js";
import type {
  DiscoveryWarning,
  WalletDiscoveryState,
  WalletNftDiscoverySource,
  WalletTokenDiscoverySource,
} from "./discovery/types.js";
import { SqdTransferDiscoverySource } from "./discovery/sqdTransferSource.js";
import { awaitWithAbort } from "./discovery/awaitWithAbort.js";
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
const DEFAULT_ADAPTER_CONCURRENCY = 1;
const DEFAULT_CHAIN_CONCURRENCY = 2;

type PositionDiscoverySource = WalletTokenDiscoverySource & Partial<WalletNftDiscoverySource>;

export interface WalletPositionsDiscoverySummary {
  status: WalletPositionsDiscoveryStatus;
  source: string;
  targetBlock: number;
  indexedThroughBlock?: number;
  warnings: DiscoveryWarning[];
}

export interface GetWalletPositionsOptions {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  previousDiscoveryState?: WalletDiscoveryState;
  /** Optional source override for self-hosted SQD or deterministic testing. */
  discoverySource?: PositionDiscoverySource;
  /** Caller cancellation. Internal SQD work is also capped by a package-owned deadline. */
  signal?: AbortSignal;
  multicallAddress?: string | null;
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
}

export interface GetWalletPositionsAcrossChainsOptions {
  walletAddress: string;
  chains: WalletPositionsChainInput[];
  /** Shared source override. The default SQD source is stateless and safe to share. */
  discoverySource?: PositionDiscoverySource;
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

function timeoutSignal(signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(DEFAULT_DISCOVERY_TIMEOUT_MS);
  return signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
}

function sourceSupportsNftDiscovery(
  source: PositionDiscoverySource,
): source is WalletTokenDiscoverySource & WalletNftDiscoverySource {
  return typeof source.discoverReceivedTokenIds === "function";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function getWalletPositions(
  options: GetWalletPositionsOptions,
): Promise<GetWalletPositionsResult> {
  const chainId = requireSqdPositionChainId(options.chainId);
  const walletAddress = getAddress(options.walletAddress);
  const source = options.discoverySource ?? new SqdTransferDiscoverySource();
  const previousState = normalizeDiscoveryState(
    options.previousDiscoveryState ?? { tokenAddresses: [] },
  );

  await assertProviderChain(options.provider, chainId);
  const targetBlock = await options.provider.getBlockNumber();

  let state = previousState;
  let discoverySource = "discovery-state";
  let discoveryStatus: WalletPositionsDiscoveryStatus = "unavailable";
  const discoveryWarnings: DiscoveryWarning[] = [];
  const signal = timeoutSignal(options.signal);

  if ((previousState.indexedThroughBlock ?? -1) >= targetBlock) {
    discoveryStatus = "complete";
  } else {
    try {
      const discovery = await awaitWithAbort(
        source.discoverTokenAddresses({
          chainId,
          walletAddress,
          fromBlock: getIncrementalFromBlock(previousState),
          toBlock: targetBlock,
          signal,
        }),
        signal,
      );
      discoverySource = discovery.source;
      state = mergeDiscoveryState(previousState, {
        tokenAddresses: discovery.tokenAddresses,
        indexedThroughBlock: discovery.indexedThroughBlock,
        complete: discovery.complete,
      });
      discoveryWarnings.push(...discovery.warnings);
      const reachedTarget = discovery.complete
        && discovery.indexedThroughBlock >= targetBlock;
      discoveryStatus = reachedTarget ? "complete" : "partial";
      if (!reachedTarget && !discoveryWarnings.some(
        (warning) => warning.code === "PARTIAL_COVERAGE",
      )) {
        discoveryWarnings.push({
          code: "PARTIAL_COVERAGE",
          message: `SQD indexed through block ${discovery.indexedThroughBlock}, below RPC head ${targetBlock}`,
          fromBlock: discovery.indexedThroughBlock + 1,
          toBlock: targetBlock,
        });
      }
    } catch (error) {
      if (options.signal?.aborted) {
        if (options.signal.reason instanceof Error) throw options.signal.reason;
        throw new Error("Operation aborted");
      }
      discoveryStatus = previousState.indexedThroughBlock === undefined
        ? "unavailable"
        : "partial";
      discoveryWarnings.push({
        code: "SOURCE_UNAVAILABLE",
        message: `SQD position discovery unavailable; returning positions from known contracts: ${errorMessage(error)}`,
      });
    }
  }

  const balances = await resolveCandidateBalancesAfterChainValidation({
    provider: options.provider,
    chainId,
    walletAddress,
    tokenAddresses: state.tokenAddresses,
    multicallAddress: options.multicallAddress,
  });
  const positions = await discoverPositions({
    provider: options.provider,
    chainId,
    walletAddress,
    candidateTokens: balances.candidates,
    multicallAddress: options.multicallAddress,
    nftDiscoverySource: sourceSupportsNftDiscovery(source) ? source : undefined,
    adapterConcurrency: DEFAULT_ADAPTER_CONCURRENCY,
  });

  return {
    walletAddress,
    chainId,
    positions,
    candidates: balances.candidates,
    discovery: {
      status: discoveryStatus,
      source: discoverySource,
      targetBlock,
      ...(state.indexedThroughBlock === undefined
        ? {}
        : { indexedThroughBlock: state.indexedThroughBlock }),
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
  const resultsByIndex = new Array<GetWalletPositionsResult | undefined>(chains.length);
  const failuresByIndex = new Array<WalletPositionsChainFailure | undefined>(chains.length);
  const source = options.discoverySource ?? new SqdTransferDiscoverySource();
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < chains.length) {
      const index = nextIndex++;
      const chain = chains[index];
      try {
        resultsByIndex[index] = await getWalletPositions({
          ...chain,
          walletAddress,
          discoverySource: source,
          signal: options.signal,
        });
      } catch (error) {
        failuresByIndex[index] = {
          chainId: chain.chainId,
          error: errorMessage(error),
        };
      }
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(DEFAULT_CHAIN_CONCURRENCY, chains.length) },
      () => worker(),
    ),
  );

  const results = resultsByIndex.filter(
    (result): result is GetWalletPositionsResult => result !== undefined,
  );
  const failures = failuresByIndex.filter(
    (failure): failure is WalletPositionsChainFailure => failure !== undefined,
  );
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
