// ─── Compound-III ("Comet") market registry ──────────────────────────────────────
//
// Each Comet deployment is a single, self-describing contract per base
// asset (e.g. "cUSDCv3" on Arbitrum) — NOT a Comptroller + many cTokens like
// Compound V2. Seeding just the Comet address is enough: `numAssets()` +
// `getAssetInfo(i)` enumerate every supported collateral asset for that
// market on-chain, so there is no per-collateral seed list needed (unlike
// the CL position-manager list, which needs both a factory AND a manager).
//
// Verified 2026-07-03: every address here is sourced from Compound's own
// official deployment manifest (github.com/compound-finance/comet,
// `deployments/<chain>/<market>/roots.json`), cross-checked on-chain
// (bytecode present, `baseToken()`/`numAssets()`/`symbol()` all resolve to
// the expected values) — never guessed from memory.

export interface CompoundV3MarketEntry {
  /** Display label, e.g. "Compound V3 USDC". */
  label: string;
  cometAddress: string;
}

export const COMPOUND_V3_MARKETS: Record<number, CompoundV3MarketEntry[]> = {
  42161: [
    { label: "Compound V3 USDC", cometAddress: "0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf" },
    { label: "Compound V3 USDC.e", cometAddress: "0xA5EDBDD9646f8dFF606d7448e414884C7d905dCA" },
    { label: "Compound V3 USDT", cometAddress: "0xd98Be00b5D27fc98112BdE293e487f8D4cA57d07" },
    { label: "Compound V3 WETH", cometAddress: "0x6f7D514bbD4aFf3BcD1140B7344b32f063dEe486" },
  ],
  8453: [
    { label: "Compound V3 USDC", cometAddress: "0xb125E6687d4313864e53df431d5425969c15Eb2F" },
    { label: "Compound V3 USDbC", cometAddress: "0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf" },
    { label: "Compound V3 WETH", cometAddress: "0x46e6b214b524310239732D51387075E0e70970bf" },
    { label: "Compound V3 AERO", cometAddress: "0x784efeB622244d2348d4F2522f8860B96fbEcE89" },
    { label: "Compound V3 USDS", cometAddress: "0x2c776041CCFe903071AF44aa147368a9c8EEA518" },
  ],
  10: [
    { label: "Compound V3 USDC", cometAddress: "0x2e44e174f7D53F0212823acC11C01A11d58c5bCB" },
    { label: "Compound V3 USDT", cometAddress: "0x995E394b8B2437aC8Ce61Ee0bC610D617962B214" },
    { label: "Compound V3 WETH", cometAddress: "0xE36A30D249f7761327fd973001A32010b521b6Fd" },
  ],
  137: [
    { label: "Compound V3 USDC", cometAddress: "0xF25212E676D1F7F89Cd72fFEe66158f541246445" },
    { label: "Compound V3 USDT", cometAddress: "0xaeB318360f27748Acb200CE616E389A6C9409a07" },
  ],
};

/** Returns the configured Comet markets for a chain, or `[]` if none are
 *  set up yet (the adapter treats this as "no Compound V3 positions scanned
 *  on this chain", not an error). */
export function getCompoundV3Markets(chainId: number): CompoundV3MarketEntry[] {
  return COMPOUND_V3_MARKETS[chainId] ?? [];
}
