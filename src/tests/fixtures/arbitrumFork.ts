export const ARBITRUM_FORK_FIXTURE = {
  chainId: 42161,
  /** Candidate block pinned from a read-only Arbitrum RPC check on 2026-07-16. */
  blockNumber: 484_534_563,
  rpcEnv: "ARBITRUM_FORK_RPC_URL",
  tokenIn: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", // USDC
  tokenOut: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1", // WETH
  multicall: "0xFCc2Dd827E5E398a3288f31f7fF2e4124199001a",
  /** Holds more than 10m USDC at blockNumber; impersonated on Anvil only. */
  holder: "0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32",
  quoteAmounts: [
    10_000_000_000n, // 10,000 USDC
    50_000_000_000n, // 50,000 USDC
    100_000_000_000n, // 100,000 USDC
  ],
} as const;
