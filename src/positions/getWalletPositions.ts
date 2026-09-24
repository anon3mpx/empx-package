import { getAddress } from "ethers";
import type { Provider } from "ethers";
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
/** Extra time a source gets to return partial progress after the discovery
 *  deadline fires, before the call stops waiting for it. */
const DISCOVERY_GRACE_MS = 5_000;
const DEFAULT_ADAPTER_CONCURRENCY = 1;
const DEFAULT_CHAIN_CONCURRENCY = 2;

type PositionDiscoverySource = WalletTokenDiscoverySource & Partial<WalletNftDiscoverySource>;

export interface WalletPositionsDiscoverySummary {
  status: WalletPositionsDiscoveryStatus;
  source: string;
  targetBlock: number;
  indexedThroughBlock?: number;
  /** Highest unfinalized block also scanned over RPC, when above the watermark. */
  tipScannedThroughBlock?: number;
  warnings: DiscoveryWarning[];
}

export interface GetWalletPositionsOptions {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  previousDiscoveryState?: WalletDiscoveryState;
  /** Caller-owned store. Loads previous state when `previousDiscoveryState` is
   *  omitted, and always saves `nextDiscoveryState` after the call. */
  discoveryStore?: WalletDiscoveryStore;
  /** Optional source override for self-hosted SQD or deterministic testing. */
  discoverySource?: PositionDiscoverySource;
  /** Caller cancellation. Internal SQD work is also capped by a package-owned deadline. */
  signal?: AbortSignal;
  multicallAddress?: string | null;
  /** Extra ERC-20 addresses to `balanceOf` alongside SQD discoveries and seeded vaults. */
  extraCandidateAddresses?: string[];
  /** Extra current balances from an indexer. RPC reads win for probed addresses. */
  extraCandidateTokens?: CandidateToken[];
  /** Independent adapter families queried concurrently. Defaults to 1 for public RPCs. */
  adapterConcurrency?: number;
  /** Probe the chain-scoped ERC-4626 vault seed list. Defaults to true. */
  includeSeededVaults?: boolean;
  /** Discover Aave V3 aToken / debt-token balances via ProtocolDataProvider. Defaults to true. */
  includeAaveV3?: boolean;
  /** Largest gap between the SQD finalized head and the RPC tip that is
   *  bridged with `eth_getLogs`. `0` disables the tip scan. Defaults to 20,000. */
  maxTipBlocks?: number;
  /** Drop tokens with a current zero balance from `nextDiscoveryState`.
   *  Defaults to true. */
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
  maxTipBlocks?: number;
  pruneZeroBalanceTokens?: boolean;
}

export interface GetWalletPositionsAcrossChainsOptions {
  walletAddress: string;
  chains: WalletPositionsChainInput[];
  /** Shared source override. The default SQD source is stateless and safe to share. */
  discoverySource?: PositionDiscoverySource;
  /** Shared caller-owned store applied to every chain unless that chain
   *  already passed `previousDiscoveryState`. */
  discoveryStore?: WalletDiscoveryStore;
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

function throwIfCallerAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new Error("Operation aborted");
}

function sourceSupportsNftDiscovery(
  source: PositionDiscoverySource,
): source is WalletTokenDiscoverySource & WalletNftDiscoverySource {
  return typeof source.discoverReceivedTokenIds === "function";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function uniqueChecksumAddresses(addresses: readonly string[]): string[] {
  const unique = new Map<string, string>();
  for (const address of addresses) {
    const checksum = getAddress(address);
    const key = checksum.toLowerCase();
    if (!unique.has(key)) unique.set(key, checksum);
  }
  return [...unique.values()];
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
      // RPC already decided this address (nonzero, zero, or failed read).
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
    : withRpcTipCoverage(baseSource, { provider: options.provider, maxTipBlocks });
  const storedState = options.previousDiscoveryState === undefined
    && options.discoveryStore !== undefined
    ? await options.discoveryStore.get(chainId, walletAddress)
    : undefined;
  const previousState = normalizeDiscoveryState(
    options.previousDiscoveryState ?? storedState ?? { tokenAddresses: [] },
  );
  // A watermark that does not start at the history start (for example one
  // written by a lookback-limited RPC scan) cannot be resumed: earlier
  // transfers were never scanned. Rescan from the start and merge ranges.
  const resumable = isAnchoredAtHistoryStart(previousState);

  await assertProviderChain(options.provider, chainId);
  const targetBlock = await options.provider.getBlockNumber();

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
        throwIfCallerAborted(options.signal);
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
      throwIfCallerAborted(options.signal);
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
      throwIfCallerAborted(options.signal);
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

  // Persist discovery progress before valuation so an adapter failure does
  // not discard a potentially long SQD scan.
  if (options.discoveryStore !== undefined) {
    await options.discoveryStore.set(chainId, walletAddress, state);
  }

  const positions = await discoverPositions({
    provider: options.provider,
    chainId,
    walletAddress,
    candidateTokens: candidates,
    multicallAddress: options.multicallAddress,
    nftDiscoverySource: sourceSupportsNftDiscovery(source) ? source : undefined,
    adapterConcurrency: options.adapterConcurrency ?? DEFAULT_ADAPTER_CONCURRENCY,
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
          discoveryStore: options.discoveryStore,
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
