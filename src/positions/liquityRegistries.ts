// ─── Liquity-V2-family CDP registry (the ONE seed list, per fork) ────────────────
//
// Liquity V2 (and its "Friendly Fork" ecosystem — liquity.org/forks) is a
// multicollateral CDP protocol: a single `CollateralRegistry` per fork maps
// N collateral "branches", each with its own TroveManager/TroveNFT/ActivePool.
// Seeding just the CollateralRegistry address auto-discovers every branch —
// `totalCollaterals()` + `getToken(i)` + `getTroveManager(i)` are all public
// getters, verified against liquity/bold's own ICollateralRegistry.sol.
//
// Verified 2026-07-03: every address here is sourced from a fork's own
// official deployment manifest (GitHub `addresses/<chainId>.json`, matching
// the pattern in felixprotocol/felix-contracts) and cross-checked on-chain
// (bytecode present, `getTroveManager(i)`/`getToken(i)` enumeration matches
// the manifest) — never guessed from memory.

export interface LiquityRegistryEntry {
  /** Display label, e.g. "Felix". */
  label: string;
  /** The CollateralRegistry contract address for this fork on this chain. */
  collateralRegistry: string;
}

export const LIQUITY_REGISTRIES: Record<number, LiquityRegistryEntry[]> = {
  999: [
    // Felix (usefelix.xyz) on HyperEVM — verified against
    // github.com/felixprotocol/felix-contracts/blob/main/addresses/999.json,
    // cross-checked on-chain (4 branches enumerated: WHYPE/kHYPE/wstHYPE/uBTC,
    // troveManager addresses match the manifest exactly).
    { label: "Felix", collateralRegistry: "0x9De1e57049c475736289Cb006212F3E1DCe4711B" },
  ],

  // ── Honest gaps (NOT populated — do not guess-fill) ──────────────────────
  // Other confirmed-live forks on EmpX chains (liquity.org/forks, checked
  // 2026-07-03) not yet verified: Nerite (Arbitrum), Aesyx (Avalanche),
  // Soneta (Sonic). Beraborrow (Berachain) is listed "Q4", not yet live.
  // Each needs its own official deployment-manifest lookup (check for a
  // GitHub `addresses/<chainId>.json` or equivalent docs page first) before
  // adding — do not assume they share Felix's addresses.
};

/** Returns the configured registries for a chain, or `[]` if none are set up
 *  yet (the Liquity adapter treats this as "no CDP positions scanned on this
 *  chain", not an error). */
export function getLiquityRegistries(chainId: number): LiquityRegistryEntry[] {
  return LIQUITY_REGISTRIES[chainId] ?? [];
}
