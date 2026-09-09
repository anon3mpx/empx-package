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

export function normalizeDiscoveryState(
  state: WalletDiscoveryState,
): WalletDiscoveryState {
  if (state.indexedThroughBlock !== undefined) {
    assertBlockHeight(state.indexedThroughBlock, "indexedThroughBlock");
  }

  return {
    tokenAddresses: normalizeAddresses(state.tokenAddresses),
    ...(state.indexedThroughBlock === undefined
      ? {}
      : { indexedThroughBlock: state.indexedThroughBlock }),
  };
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

export function mergeDiscoveryState(
  previous: WalletDiscoveryState | undefined,
  update: {
    tokenAddresses: string[];
    indexedThroughBlock: number;
    complete: boolean;
  },
): WalletDiscoveryState {
  assertBlockHeight(update.indexedThroughBlock, "indexedThroughBlock");
  const normalizedPrevious = normalizeDiscoveryState(previous ?? { tokenAddresses: [] });
  const tokenAddresses = normalizeAddresses([
    ...normalizedPrevious.tokenAddresses,
    ...update.tokenAddresses,
  ]);

  const indexedThroughBlock = update.complete
    ? Math.max(
        normalizedPrevious.indexedThroughBlock ?? 0,
        update.indexedThroughBlock,
      )
    : normalizedPrevious.indexedThroughBlock;

  return {
    tokenAddresses,
    ...(indexedThroughBlock === undefined ? {} : { indexedThroughBlock }),
  };
}
