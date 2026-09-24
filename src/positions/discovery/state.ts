import { getAddress } from "ethers";
import type { WalletDiscoveryState } from "./types.js";

function assertBlockHeight(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a safe non-negative integer`);
  }
}

function normalizeAddresses(addresses: readonly string[]): string[] {
  const normalized = new Map<string, string>();
  for (const address of addresses) {
    const checksum = getAddress(address);
    const key = checksum.toLowerCase();
    if (!normalized.has(key)) normalized.set(key, checksum);
  }
  return [...normalized.values()];
}

function withRange(
  tokenAddresses: string[],
  indexedFromBlock: number | undefined,
  indexedThroughBlock: number | undefined,
): WalletDiscoveryState {
  return {
    tokenAddresses,
    ...(indexedFromBlock === undefined || indexedThroughBlock === undefined
      ? {}
      : { indexedFromBlock }),
    ...(indexedThroughBlock === undefined ? {} : { indexedThroughBlock }),
  };
}

export function normalizeDiscoveryState(
  state: WalletDiscoveryState,
): WalletDiscoveryState {
  if (state.indexedThroughBlock !== undefined) {
    assertBlockHeight(state.indexedThroughBlock, "indexedThroughBlock");
  }
  if (state.indexedFromBlock !== undefined) {
    assertBlockHeight(state.indexedFromBlock, "indexedFromBlock");
    if (
      state.indexedThroughBlock !== undefined
      && state.indexedFromBlock > state.indexedThroughBlock
    ) {
      throw new RangeError("indexedFromBlock cannot exceed indexedThroughBlock");
    }
  }

  return withRange(
    normalizeAddresses(state.tokenAddresses),
    state.indexedFromBlock,
    state.indexedThroughBlock,
  );
}

export function getIncrementalFromBlock(
  state?: WalletDiscoveryState,
): number | undefined {
  if (state?.indexedThroughBlock === undefined) return undefined;
  assertBlockHeight(state.indexedThroughBlock, "indexedThroughBlock");
  if (state.indexedThroughBlock === Number.MAX_SAFE_INTEGER) {
    throw new RangeError("indexedThroughBlock cannot be incremented safely");
  }
  return state.indexedThroughBlock + 1;
}

/** True when the watermark covers the source's whole history, so resuming at
 *  `indexedThroughBlock + 1` cannot miss older transfers. States written
 *  before `indexedFromBlock` existed are trusted as anchored. */
export function isAnchoredAtHistoryStart(state?: WalletDiscoveryState): boolean {
  if (state?.indexedThroughBlock === undefined) return false;
  return state.indexedFromBlock === undefined || state.indexedFromBlock === 0;
}

export interface DiscoveryStateUpdate {
  tokenAddresses: string[];
  indexedThroughBlock: number;
  complete: boolean;
  /** When supplied, the update is treated as covering
   *  `[scannedFromBlock, indexedThroughBlock]` (a contiguous prefix when
   *  incomplete) and merged as a block range. When omitted, only a complete
   *  update advances the watermark. */
  scannedFromBlock?: number;
  coversHistoryStart?: boolean;
}

export function mergeDiscoveryState(
  previous: WalletDiscoveryState | undefined,
  update: DiscoveryStateUpdate,
): WalletDiscoveryState {
  assertBlockHeight(update.indexedThroughBlock, "indexedThroughBlock");
  const prior = normalizeDiscoveryState(previous ?? { tokenAddresses: [] });
  const tokenAddresses = normalizeAddresses([
    ...prior.tokenAddresses,
    ...update.tokenAddresses,
  ]);

  if (update.scannedFromBlock === undefined) {
    const indexedThroughBlock = update.complete
      ? Math.max(prior.indexedThroughBlock ?? 0, update.indexedThroughBlock)
      : prior.indexedThroughBlock;
    return withRange(tokenAddresses, prior.indexedFromBlock, indexedThroughBlock);
  }

  assertBlockHeight(update.scannedFromBlock, "scannedFromBlock");
  const coveredFrom = update.coversHistoryStart ? 0 : update.scannedFromBlock;
  const coveredThrough = update.indexedThroughBlock;
  const madeProgress = update.complete
    ? coveredThrough >= update.scannedFromBlock
    : coveredThrough > update.scannedFromBlock;
  if (!madeProgress) {
    return withRange(tokenAddresses, prior.indexedFromBlock, prior.indexedThroughBlock);
  }
  if (prior.indexedThroughBlock === undefined) {
    return withRange(tokenAddresses, coveredFrom, coveredThrough);
  }

  const priorFrom = prior.indexedFromBlock;
  const touches = coveredFrom <= prior.indexedThroughBlock + 1
    && (priorFrom === undefined || priorFrom <= coveredThrough + 1);
  if (touches) {
    const indexedFromBlock = priorFrom === undefined
      ? (coveredFrom === 0 ? 0 : undefined)
      : Math.min(priorFrom, coveredFrom);
    return withRange(
      tokenAddresses,
      indexedFromBlock,
      Math.max(prior.indexedThroughBlock, coveredThrough),
    );
  }
  // Disjoint ranges cannot be represented by one watermark. Prefer the range
  // anchored at the history start, since only that one allows resumption.
  if (coveredFrom === 0 && priorFrom !== undefined && priorFrom > 0) {
    return withRange(tokenAddresses, coveredFrom, coveredThrough);
  }
  return withRange(tokenAddresses, prior.indexedFromBlock, prior.indexedThroughBlock);
}

/** Drops addresses whose current balance was read as zero. Safe because any
 *  later mint or transfer to the wallet is re-discovered by the next
 *  incremental scan. Addresses whose balance could not be read are kept. */
export function pruneZeroBalanceAddresses(
  state: WalletDiscoveryState,
  zeroBalanceAddresses: readonly string[],
): WalletDiscoveryState {
  const zero = new Set(zeroBalanceAddresses.map((address) => address.toLowerCase()));
  return {
    ...state,
    tokenAddresses: state.tokenAddresses.filter(
      (address) => !zero.has(address.toLowerCase()),
    ),
  };
}
