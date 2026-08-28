import type { Provider } from "ethers";
import type { CandidateToken } from "../types.js";
import {
  assertProviderChain,
  resolveCandidateBalancesAfterChainValidation,
} from "./resolveBalances.js";
import {
  getIncrementalFromBlock,
  mergeDiscoveryState,
} from "./state.js";
import type {
  DiscoveryWarning,
  WalletDiscoveryState,
  WalletTokenAddressDiscoveryResult,
  WalletTokenDiscoverySource,
} from "./types.js";

export interface DiscoverWalletTokensDetailedOptions {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  source: WalletTokenDiscoverySource;
  previousState?: WalletDiscoveryState;
  fromBlock?: number;
  toBlock?: number;
  multicallAddress?: string | null;
  balanceChunkSize?: number;
  directCallConcurrency?: number;
  signal?: AbortSignal;
}

export interface DiscoverWalletTokensDetailedResult {
  candidates: CandidateToken[];
  state: WalletDiscoveryState;
  discovery: WalletTokenAddressDiscoveryResult;
  warnings: DiscoveryWarning[];
}

export async function discoverWalletTokensDetailed(
  options: DiscoverWalletTokensDetailedOptions,
): Promise<DiscoverWalletTokensDetailedResult> {
  await assertProviderChain(options.provider, options.chainId);
  const incrementalFromBlock = getIncrementalFromBlock(options.previousState);
  const discovery = await options.source.discoverTokenAddresses({
    chainId: options.chainId,
    walletAddress: options.walletAddress,
    fromBlock: options.fromBlock ?? incrementalFromBlock,
    toBlock: options.toBlock,
    signal: options.signal,
  });
  const state = mergeDiscoveryState(options.previousState, {
    tokenAddresses: discovery.tokenAddresses,
    indexedThroughBlock: discovery.indexedThroughBlock,
    complete: discovery.complete,
  });
  const balances = await resolveCandidateBalancesAfterChainValidation({
    provider: options.provider,
    chainId: options.chainId,
    walletAddress: options.walletAddress,
    tokenAddresses: state.tokenAddresses,
    multicallAddress: options.multicallAddress,
    balanceChunkSize: options.balanceChunkSize,
    directCallConcurrency: options.directCallConcurrency,
    signal: options.signal,
  });

  return {
    candidates: balances.candidates,
    state,
    discovery,
    warnings: [...discovery.warnings, ...balances.warnings],
  };
}
