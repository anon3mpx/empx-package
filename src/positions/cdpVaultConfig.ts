// ─── MakerDAO-style CDP registry (Lista/Helio and similar Vat/CdpManager forks) ──
//
// Lista CDP (formerly "Helio Protocol") is a genuine MakerDAO fork — Vat
// (core ledger, urns keyed by ilk+address) + per-collateral Join adapters +
// an `Interaction` contract that exposes convenient per-user getters
// (`locked(token, user)`, `borrowed(token, user)`) so callers never need to
// deal with raw ilk-encoding or Vat urns directly. Verified against
// lista-dao/lista-dao-contracts' own Interaction.sol (2026-07-03):
// `locked()` returns raw collateral (`vat.urns(ilk, usr).ink`); `borrowed()`
// returns actual debt already converted from normalized debt × rate (no
// extra rate math needed on our end).
//
// Seeding: one `interactionAddress` per fork/chain, plus the list of
// collateral token addresses it supports (sourced from the fork's own
// public vault-list API — api.lista.org/api/defiLlama/cdp-vault-list, the
// same endpoint DefiLlama's own TVL adapter reads). The stablecoin address
// (lisUSD/HAY) is fetched dynamically via `interaction.hay()`, not seeded.

export interface CdpVaultChainConfig {
  label: string;
  interactionAddress: string;
  /** Collateral token addresses this fork's Interaction contract supports
   *  (each maps to its own "ilk" internally). */
  collateralTokens: string[];
}

export const CDP_VAULT_CONFIG: Record<number, CdpVaultChainConfig[]> = {
  56: [
    {
      // Lista CDP (Helio Protocol) — verified: Interaction contract has real
      // bytecode, `locked()`/`borrowed()` selectors resolve without reverting.
      // Collateral token list sourced from Lista's own public vault-list API
      // (2026-07-03), each address verified via its own symbol()/decimals()
      // call — do not trust the address-to-symbol mapping from memory, one
      // guess here was wrong (0xa2E3... is wBETH, not BNBx as first assumed).
      // ETH (0x2170ed08...) was in the vault-list but confirmed reverting
      // with "inactive collateral" on Interaction.locked() — left out.
      label: "Lista CDP",
      interactionAddress: "0xB68443Ee3e828baD1526b3e0Bdf2Dfc6b1975ec4",
      collateralTokens: [
        "0xB0b84D294e0C75A6abe60171b70edEb2EFd14A1B", // slisBNB
        "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c", // BTCB
        "0xa2E3356610840701BDf5611a53974510Ae27E2e1", // wBETH
      ],
    },
  ],

  // ── Honest gaps (NOT populated — do not guess-fill) ──────────────────────
  // - Lista's full vault-list API returns 30+ collateral tokens; only the 4
  //   biggest are seeded here. Each additional one is a one-line addition
  //   once verified (no code changes needed — `collateralTokens` is just a
  //   flat array the adapter iterates).
  // - MoneyOnChain and RIF ON CHAIN (Rootstock, ~$63M combined) use a
  //   DIFFERENT "dual-token bonded stablecoin" design, NOT a MakerDAO-style
  //   Vat/urn model — do not assume they fit this adapter without verifying
  //   their actual architecture first.
};

export function getCdpVaultConfig(chainId: number): CdpVaultChainConfig[] {
  return CDP_VAULT_CONFIG[chainId] ?? [];
}
