import { getAddress } from "ethers";
import { normalizeDiscoveryState } from "./state.js";
import type { WalletDiscoveryState } from "./types.js";

/** Caller-owned persistence for incremental wallet discovery.
 *  The SDK never opens a database; pass this into `getWalletPositions()` so
 *  it can load `previousDiscoveryState` and save `nextDiscoveryState`. */
export interface WalletDiscoveryStore {
  get(chainId: number, walletAddress: string): Promise<WalletDiscoveryState | undefined>;
  set(chainId: number, walletAddress: string, state: WalletDiscoveryState): Promise<void>;
}

export function discoveryStateKey(chainId: number, walletAddress: string): string {
  return `${chainId}:${getAddress(walletAddress).toLowerCase()}`;
}

function cloneState(state: WalletDiscoveryState): WalletDiscoveryState {
  return normalizeDiscoveryState(state);
}

/** In-memory store, safe for browsers and tests. Keyed by chainId + wallet. */
export function createMemoryDiscoveryStore(): WalletDiscoveryStore {
  const entries = new Map<string, WalletDiscoveryState>();
  return {
    async get(chainId, walletAddress) {
      const stored = entries.get(discoveryStateKey(chainId, walletAddress));
      return stored === undefined ? undefined : cloneState(stored);
    },
    async set(chainId, walletAddress, state) {
      entries.set(discoveryStateKey(chainId, walletAddress), cloneState(state));
    },
  };
}
