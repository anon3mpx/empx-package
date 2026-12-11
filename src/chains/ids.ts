export const CHAIN_IDS = {
  PULSECHAIN: 369,
  BSC: 56,
  ARBITRUM: 42161,
  BASE: 8453,
  POLYGON: 137,
  AVALANCHE: 43114,
  OPTIMISM: 10,
  MONAD: 143,
  SONIC: 146,
  SEI: 1329,
  BERACHAIN: 80094,
  ROOTSTOCK: 30,
  HYPEREVM: 999,
  ETHW: 10001,
} as const;

export type SupportedChainId = (typeof CHAIN_IDS)[keyof typeof CHAIN_IDS];
