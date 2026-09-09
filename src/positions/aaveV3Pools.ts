// ─── Aave V3 pool registry (ProtocolDataProvider per chain) ────────────────────
//
// Aave aTokens are ERC-20 receipts, but they are only classified if they
// already appear in `candidateTokens`. Transfer-history discovery misses
// them when SQD times out or the mint is old. This seed list lets
// `discoverAaveV3UserTokens()` read `getUserReserveData(asset, user)` from
// Aave's ProtocolDataProvider — the same current-state pattern as Morpho
// Blue / Compound V3, not a deeper log scan.
//
// Addresses are Aave's official address-book deployments
// (github.com/bgd-labs/aave-address-book) as of 2026-09-05. Empty for a
// chain = no extra Aave probes (not an error).

export interface AaveV3ChainConfig {
  /** Display label, e.g. "Aave V3 Ethereum". */
  label: string;
  pool: string;
  protocolDataProvider: string;
}

export const AAVE_V3_POOLS: Record<number, AaveV3ChainConfig> = {
  1: {
    label: "Aave V3 Ethereum",
    pool: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
    protocolDataProvider: "0x0a16f2FCC0D44FaE41cc54e079281D84A363bECD",
  },
  8453: {
    label: "Aave V3 Base",
    pool: "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5",
    protocolDataProvider: "0x0F43731EB8d45A581f4a36DD74F5f358bc90C73A",
  },
  42161: {
    label: "Aave V3 Arbitrum",
    pool: "0x794a61358D6845594F94dc1DB02A252b5b4814aD",
    protocolDataProvider: "0x243Aa95cAC2a25651eda86e80bEe66114413c43b",
  },
};

export function getAaveV3Pool(chainId: number): AaveV3ChainConfig | null {
  return AAVE_V3_POOLS[chainId] ?? null;
}
