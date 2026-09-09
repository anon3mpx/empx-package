// ─── Bounded RPC wallet-token discovery compatibility API ────────────────────
// Historical discovery and current balance resolution are deliberately split.
// This legacy array-returning helper composes the bounded RPC source with fresh
// balance reads; callers that need coverage details should use the detailed API.

import type { Provider } from "ethers";
import { resolveCandidateBalances } from "./discovery/resolveBalances.js";
import { RpcTransferDiscoverySource } from "./discovery/rpcTransferSource.js";
import type { CandidateToken } from "./types.js";

export interface DiscoverWalletTokensOptions {
  providers: Provider[];
  chainId: number;
  walletAddress: string;
  lookbackBlocks?: number;
  chunkSize?: number;
  multicallAddress?: string | null;
}

export async function discoverWalletTokens(
  opts: DiscoverWalletTokensOptions,
): Promise<CandidateToken[]> {
  if (opts.providers.length === 0) return [];

  const source = new RpcTransferDiscoverySource({
    providers: opts.providers,
    lookbackBlocks: opts.lookbackBlocks,
    chunkSize: opts.chunkSize,
  });
  const history = await source.discoverTokenAddresses({
    chainId: opts.chainId,
    walletAddress: opts.walletAddress,
  });
  const balances = await resolveCandidateBalances({
    provider: opts.providers[0],
    chainId: opts.chainId,
    walletAddress: opts.walletAddress,
    tokenAddresses: history.tokenAddresses,
    multicallAddress: opts.multicallAddress,
  });
  return balances.candidates;
}
