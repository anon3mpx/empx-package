// ─── Known ERC-4626 vault registry (Morpho MetaMorpho and listed peers) ────────
//
// ERC-4626 valuation is already protocol-agnostic (`erc4626Adapter.ts` probes
// `asset()` on any candidate share token). The gap is candidate discovery:
// incoming Transfer scans miss vault shares minted far behind head, which is
// how Base CSUSDC was dropped. This seed list feeds those share tokens into
// `getWalletPositions()` as extra `balanceOf(wallet)` probes — the same shape
// as `morphoBlueMarkets.ts`, not a Transfer-history deepening.
//
// Entries are Morpho Vault V1/V2 share tokens sourced from Morpho's official
// GraphQL API (api.morpho.org) on 2026-09-04, ranked by totalAssetsUsd, and
// restricted to `listed: true` plus the documented Base CSUSDC canary (which
// is listed). Unlisted high-TVL vaults are an honest long-tail gap. Empty
// for a chain = no extra vault probes (SQD/RPC candidates still classify).

export interface Erc4626VaultEntry {
  /** Display label, e.g. "Clearstar USDC Reactor". */
  label: string;
  /** Vault share token (the ERC-4626 contract the wallet holds). */
  vaultAddress: string;
}

export const ERC4626_VAULTS: Record<number, Erc4626VaultEntry[]> = {
  8453: [
    // Base — Morpho listed vaults. CSUSDC is the documented discovery miss:
    // share mint ~16–18M blocks behind head vs a 300k-block RPC lookback.
    { label: "Gauntlet USDC Prime", vaultAddress: "0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61" },
    { label: "Spark USDC Vault", vaultAddress: "0x7BfA7C4f149E7415b73bdeDfe609237e29CBF34A" },
    { label: "Steakhouse USDC", vaultAddress: "0xbeeF010f9cb27031ad51e3333f9aF9C6B1228183" },
    { label: "Steakhouse Prime USDC", vaultAddress: "0xBEEFE94c8aD530842bfE7d8B397938fFc1cb83b2" },
    { label: "Pangolins USDC", vaultAddress: "0x1401d1271C47648AC70cBcdfA3776D4A87CE006B" },
    { label: "Moonwell Flagship USDC", vaultAddress: "0xc1256Ae5FF1cf2719D4937adb3bbCCab2E00A2Ca" },
    { label: "Metronome msETH Vault", vaultAddress: "0x43Cd00De63485618A5CEEBE0de364cD6cBeB26E7" },
    { label: "Moonwell Flagship ETH", vaultAddress: "0xa0E430870c4604CcfC7B38Ca7845B1FF653D0ff1" },
    { label: "Steakhouse High Yield USDC v1.1", vaultAddress: "0xBEEFA7B88064FeEF0cEe02AAeBBd95D30df3878F" },
    { label: "Yearn OG USDC", vaultAddress: "0xef417a2512C5a41f69AE4e021648b69a7CdE5D03" },
    { label: "Gauntlet USDC Core", vaultAddress: "0xc0c5689e6f4D256E861F65465b691aeEcC0dEb12" },
    { label: "Moonwell Flagship EURC", vaultAddress: "0xf24608E0CCb972b0b0f4A6446a0BBf58c701a026" },
    { label: "Clearstar USDC Reactor", vaultAddress: "0x1D3b1Cd0a0f242d598834b3F2d126dC6bd774657" },
    { label: "Yield Clearstar USDC", vaultAddress: "0xE74c499fA461AF1844fCa84204490877787cED56" },
  ],
  1: [
    { label: "Steakhouse USDT", vaultAddress: "0xbEef047a543E45807105E51A8BBEFCc5950fcfBa" },
    { label: "Steakhouse USDC", vaultAddress: "0xBEEF01735c132Ada46AA9aA4c54623cAA92A64CB" },
    { label: "Steakhouse ETH", vaultAddress: "0xBEEf050ecd6a16c4e7bfFbB52Ebba7846C4b8cD4" },
    { label: "Gauntlet USDC Prime", vaultAddress: "0xdd0f28e19C1780eb6396170735D45153D261490d" },
    { label: "Vault Bridge WBTC", vaultAddress: "0x812B2C6Ab3f4471c0E43D4BB61098a9211017427" },
    { label: "Smokehouse USDT", vaultAddress: "0xA0804346780b4c2e3bE118ac957D1DB82F9d7484" },
    { label: "Hakutora USDC", vaultAddress: "0x974c8FBf4fd795F66B85B73ebC988A51F1A040a9" },
    { label: "Smokehouse USDC", vaultAddress: "0xBEeFFF209270748ddd194831b3fa287a5386f5bC" },
    { label: "Vault Bridge WETH", vaultAddress: "0x31A5684983EeE865d943A696AAC155363bA024f9" },
    { label: "Vault Bridge USDC", vaultAddress: "0xBEefb9f61CC44895d8AEc381373555a64191A9c4" },
    { label: "Gauntlet USDC RWA", vaultAddress: "0xA8875aaeBc4f830524e35d57F9772FfAcbdD6C45" },
    { label: "Yearn OG USDC", vaultAddress: "0xF9bdDd4A9b3A45f980e11fDDE96e16364dDBEc49" },
    { label: "SwissBorg Morpho USDC", vaultAddress: "0x4Ff4186188f8406917293A9e01A1ca16d3cf9E59" },
  ],
  42161: [
    { label: "Steakhouse High Yield USDC", vaultAddress: "0x5c0C306Aaa9F877de636f4d5822cA9F2E81563BA" },
    { label: "Gauntlet USDC Core", vaultAddress: "0x7e97fa6893871A2751B5fE961978DCCb2c201E65" },
    { label: "Gauntlet USDC Prime", vaultAddress: "0x7c574174DA4b2be3f705c6244B4BfA0815a8B3Ed" },
    { label: "Hyperithm USDC Apex", vaultAddress: "0x4B6F1C9E5d470b97181786b26da0d0945A7cf027" },
  ],
};

/** Documented Base Morpho vault whose share Transfer sat outside the old
 *  RPC lookback. Kept as a named constant so tests can assert it is seeded
 *  without depending on list order. */
export const BASE_CSUSDC_VAULT = "0x1D3b1Cd0a0f242d598834b3F2d126dC6bd774657";

/** Returns configured ERC-4626 vault share tokens for a chain, or `[]` if
 *  none are seeded yet (no extra probes; not an error). */
export function getErc4626Vaults(chainId: number): Erc4626VaultEntry[] {
  return ERC4626_VAULTS[chainId] ?? [];
}

export function getErc4626VaultAddresses(chainId: number): string[] {
  return getErc4626Vaults(chainId).map((entry) => entry.vaultAddress);
}
