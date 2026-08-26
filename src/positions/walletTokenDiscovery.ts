// ─── Zero-indexer wallet token discovery ────────────────────────────────────────
// Every adapter in this SDK values positions, but discovery for the fungible
// ones (erc4626/aave/compoundV2/uniV2Lp/curve/sovryn-itoken/layerbank-ltoken/
// balancer) needs a `candidateTokens` list — "which ERC-20s does this wallet
// actually hold?" That's normally solved with a third-party balance-indexing
// API (Covalent, Moralis, Alchemy token-balances, DeBank...). This module
// solves it WITHOUT one: scan `eth_getLogs` for `Transfer(*, wallet, *)` over
// a bounded recent block window to find every token contract that ever sent
// the wallet a balance, then batch-check `balanceOf()` on all of them and
// keep only the nonzero ones. Same technique used throughout this SDK's own
// build-out to find real position holders for live verification — just run
// in reverse (known wallet -> unknown tokens, instead of known token ->
// unknown wallet).
//
// Trade-offs (accepted, not bugs):
//   - BOUNDED window: can't scan from genesis on every chain (RPC cost +
//     time), so a wallet whose only incoming transfer for some token
//     happened before `lookbackBlocks` ago will miss that token. Callers on
//     a budget can pass a larger `lookbackBlocks` for a deeper (slower) scan.
//   - eth_getLogs RELIABILITY varies a lot per chain/RPC — several public
//     RPCs either lack it entirely or cap the block range tightly (RSK, BSC
//     public nodes hit this repeatedly during this SDK's build-out). Pass
//     multiple `providers` (ordered fallback list); each chunk tries them in
//     order and simply skips the chunk if all fail — a skipped chunk means
//     "some tokens transferred in that window might be missed," never a
//     wrong balance for tokens that ARE found (balanceOf is always read
//     fresh, not derived from historical log amounts).

import { Interface, zeroPadValue } from "ethers";
import type { Provider } from "ethers";
import { batchStaticCall, encodeCall, tryDecode, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
import type { CandidateToken } from "./types.js";

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ERC20_IFACE = new Interface(["function balanceOf(address) view returns (uint256)"]);

const DEFAULT_LOOKBACK_BLOCKS = 300_000;
const DEFAULT_CHUNK_SIZE = 5_000;

export interface DiscoverWalletTokensOptions {
  /** Ordered fallback list of read-only providers for the target chain. Each
   *  block-range chunk tries them in order until one succeeds — pass more
   *  than one when the chain's primary public RPC is known to gate/limit
   *  eth_getLogs (this SDK hit that repeatedly on RSK and BSC). */
  providers: Provider[];
  chainId: number;
  walletAddress: string;
  /** How many blocks back to scan for incoming Transfer events. Default 300,000
   *  (tune per chain's block time — this is a block count, not a duration). */
  lookbackBlocks?: number;
  /** Max block range per eth_getLogs call — public RPCs commonly cap this
   *  well below what an internal node would allow. Default 5,000. */
  chunkSize?: number;
  multicallAddress?: string | null;
}

/**
 * Discovers a wallet's real ERC-20 holdings on one chain with zero external
 * indexing APIs, then returns them as `CandidateToken[]` — the exact input
 * shape `discoverPositions()` (and each individual fungible-token adapter)
 * expects for its `candidateTokens` / `candidates` parameter.
 */
export async function discoverWalletTokens(
  opts: DiscoverWalletTokensOptions,
): Promise<CandidateToken[]> {
  const { providers, walletAddress } = opts;
  const lookbackBlocks = opts.lookbackBlocks ?? DEFAULT_LOOKBACK_BLOCKS;
  const chunkSize = opts.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const multicallAddress = opts.multicallAddress ?? DEFAULT_MULTICALL3_ADDRESS;
  if (providers.length === 0) return [];

  const latestBlock = await firstSuccessful(providers, (p) => p.getBlockNumber());
  if (latestBlock === null) return [];

  const fromBlock = Math.max(0, latestBlock - lookbackBlocks);
  const paddedWallet = zeroPadValue(walletAddress, 32);
  const discoveredTokens = new Set<string>();

  for (let start = fromBlock; start <= latestBlock; start += chunkSize) {
    const end = Math.min(start + chunkSize - 1, latestBlock);
    const logs = await firstSuccessful(providers, (p) =>
      p.getLogs({
        fromBlock: start,
        toBlock: end,
        topics: [TRANSFER_TOPIC, null, paddedWallet],
      }),
    );
    if (logs === null) continue; // every provider failed this chunk — skip, not fatal.
    for (const log of logs) discoveredTokens.add(log.address.toLowerCase());
  }

  if (discoveredTokens.size === 0) return [];

  const primaryProvider = providers[0];
  const tokenAddresses = [...discoveredTokens];
  const balanceCalls = tokenAddresses.map((address) => ({
    target: address, allowFailure: true,
    callData: encodeCall(ERC20_IFACE, "balanceOf", [walletAddress]),
  }));
  const balanceResults = await batchStaticCall(primaryProvider, balanceCalls, multicallAddress);

  const candidates: CandidateToken[] = [];
  for (let i = 0; i < tokenAddresses.length; i++) {
    const balanceRaw = tryDecode<bigint>(ERC20_IFACE, "balanceOf", balanceResults[i].returnData, balanceResults[i].success);
    if (balanceRaw !== null && balanceRaw > 0n) {
      candidates.push({ address: tokenAddresses[i], balanceRaw });
    }
  }
  return candidates;
}

async function firstSuccessful<T>(
  providers: Provider[],
  fn: (provider: Provider) => Promise<T>,
): Promise<T | null> {
  for (const provider of providers) {
    try {
      return await fn(provider);
    } catch {
      // Try the next provider in the fallback list.
    }
  }
  return null;
}
