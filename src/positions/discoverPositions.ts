// ─── Position discovery orchestrator ────────────────────────────────────────────
// Runs the 5 fungible-token probes (ERC-4626, Aave aToken, Compound-V2
// cToken, Uniswap-V2 LP, Curve-style pool) against a wallet's candidate
// ERC-20 balances, plus the auto-classified CL NFT scan (Uniswap-V3 /
// Slipstream / Algebra / Ramses V3) and the Liquity-V2-family CDP ("Trove")
// scan, and returns everything found. This is the single entry point callers
// (the portfolio page, or a future `getPositions` agent tool) should use.
//
// Candidate discovery (which ERC-20s to probe) is the CALLER's job — reuse
// whatever balance-scan the caller already has (e.g. the portfolio page's
// existing whitelist scan, or a broader indexer). This module only answers
// "of these tokens, which are positions, and what are they worth."

import type { Provider } from "ethers";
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
  /** Override Multicall3 address, or pass `null` to force per-call fallback
   *  (e.g. a chain where Multicall3 isn't deployed). */
  multicallAddress?: string | null;
  /** Skip the CL NFT scan (auto-classified Uniswap-V3 / Slipstream / Algebra).
   *  No-ops on a chain with no configured position managers, so leaving this on is safe. */
  includeV3Positions?: boolean;
  /** Skip the Liquity-V2-family CDP scan. Involves an eth_getLogs scan (only
   *  for wallets where balanceOf() shows a Trove NFT — cheap gate for
   *  everyone else), so it's slightly heavier than the other adapters; still
   *  safe to leave on (no-ops on a chain with no configured registries). */
  includeLiquityPositions?: boolean;
  /** Historical NFT source forwarded only to the Liquity V2 adapter. */
  nftDiscoverySource?: WalletNftDiscoverySource;
  /** Skip the Morpho Blue raw-market scan. One extra call per seeded market
   *  (not per wallet balance), so cheap; no-ops on a chain with no
   *  configured markets. */
  includeMorphoBluePositions?: boolean;
  /** Skip the Compound V3 ("Comet") scan. One extra pair of calls per
   *  seeded market, cheap; no-ops on a chain with no configured markets. */
  includeCompoundV3Positions?: boolean;
  /** Skip the MakerDAO-style CDP scan (Lista/Helio and similar forks). One
   *  extra pair of calls per seeded collateral token, cheap; no-ops on a
   *  chain with no configured forks. */
  includeCdpVaultPositions?: boolean;
  /** Skip the Liquity-V1-family CDP scan (LiquidLoans and similar 0%-interest
   *  forks). Direct address-keyed read, no log scan — cheap; no-ops on a
   *  chain with no configured forks. */
  includeLiquityV1Positions?: boolean;
  /** Skip the Balancer-style Vault scan (V2/V3 BPT positions — PHUX, Tide,
   *  and similar forks). Probes candidate ERC-20 balances against the
   *  chain's seeded vault(s), cheap; no-ops on a chain with no configured vaults. */
  includeBalancerPositions?: boolean;
  /** Maximum number of independent adapter families queried concurrently.
   *  Defaults to all adapters for backward compatibility. Use a small value
   *  (1-3) with rate-limited public RPC endpoints. */
  adapterConcurrency?: number;
}

export async function runPositionDetectorTasks<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
  concurrency: number,
): Promise<T[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError("adapterConcurrency must be a positive integer");
  }
  const results = new Array<T>(tasks.length);
  let nextIndex = 0;
  async function worker(): Promise<void> {
    while (nextIndex < tasks.length) {
      const index = nextIndex++;
      results[index] = await tasks[index]();
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()),
  );
  return results;
}

/**
 * Discovers and values all supported position types for a wallet on one
 * chain. Fungible-token adapters run in parallel (independent, read-only);
 * the V3 scan runs alongside them if enabled.
 *
 * @example
 *   const positions = await discoverPositions({
 *     provider, chainId: 8453, walletAddress,
 *     candidateTokens: walletBalances.filter(b => b.balanceRaw > 0n),
 *   });
 */
export async function discoverPositions(
  opts: DiscoverPositionsOptions,
): Promise<DetectedPosition[]> {
  const { provider, chainId, walletAddress, candidateTokens, multicallAddress } = opts;
  const includeV3 = opts.includeV3Positions ?? true;
  const includeLiquity = opts.includeLiquityPositions ?? true;
  const includeMorphoBlue = opts.includeMorphoBluePositions ?? true;
  const includeCompoundV3 = opts.includeCompoundV3Positions ?? true;
  const includeCdpVault = opts.includeCdpVaultPositions ?? true;
  const includeLiquityV1 = opts.includeLiquityV1Positions ?? true;
  const includeBalancer = opts.includeBalancerPositions ?? true;

  const tasks: Array<() => Promise<DetectedPosition[]>> = [
    () => detectErc4626Positions({ provider, chainId, candidates: candidateTokens, multicallAddress }),
    () => detectAaveAtokenPositions({ provider, chainId, candidates: candidateTokens, multicallAddress }),
    () => detectCompoundV2Positions({ provider, chainId, candidates: candidateTokens, multicallAddress }),
    () => detectUniV2LpPositions({ provider, chainId, candidates: candidateTokens, multicallAddress }),
    () => detectCurvePositions({ provider, chainId, candidates: candidateTokens, multicallAddress }),
    () => detectSovrynLoanTokenPositions({ provider, chainId, candidates: candidateTokens, multicallAddress }),
    () => detectLayerBankPositions({ provider, chainId, candidates: candidateTokens, multicallAddress }),
    () => detectSovrynDexPositions({ provider, chainId, candidates: candidateTokens, multicallAddress }),
    // Single pass, auto-classified across all CL variants (Uniswap-V3/Slipstream/Algebra/Ramses V3).
    () => includeV3 ? detectClPositions({ provider, chainId, walletAddress, multicallAddress }) : Promise.resolve([]),
    () => includeLiquity ? detectLiquityPositions({
      provider,
      chainId,
      walletAddress,
      multicallAddress,
      nftDiscoverySource: opts.nftDiscoverySource,
    }) : Promise.resolve([]),
    () => includeMorphoBlue ? detectMorphoBluePositions({ provider, chainId, walletAddress, multicallAddress }) : Promise.resolve([]),
    () => includeCompoundV3 ? detectCompoundV3Positions({ provider, chainId, walletAddress, multicallAddress }) : Promise.resolve([]),
    () => includeCdpVault ? detectCdpVaultPositions({ provider, chainId, walletAddress, multicallAddress }) : Promise.resolve([]),
    () => includeLiquityV1 ? detectLiquityV1Positions({ provider, chainId, walletAddress, multicallAddress }) : Promise.resolve([]),
    () => includeBalancer ? detectBalancerPositions({ provider, chainId, candidates: candidateTokens, multicallAddress }) : Promise.resolve([]),
  ];
  const concurrency = opts.adapterConcurrency ?? tasks.length;
  const [erc4626, aave, compoundV2, uniV2Lp, curve, sovrynLoanToken, layerBank, sovrynDex, cl, liquity, morphoBlue, compoundV3, cdpVault, liquityV1, balancer] = await runPositionDetectorTasks(tasks, concurrency);

  return [...erc4626, ...aave, ...compoundV2, ...uniV2Lp, ...curve, ...sovrynLoanToken, ...layerBank, ...sovrynDex, ...cl, ...liquity, ...morphoBlue, ...compoundV3, ...cdpVault, ...liquityV1, ...balancer];
}
