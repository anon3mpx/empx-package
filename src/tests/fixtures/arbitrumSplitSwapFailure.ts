/**
 * Deterministic regression fixture for the failed EMPSEAL-UI Arbitrum quote.
 *
 * The token, amount, allocation, multicall, and minimum-output values are the
 * captured production evidence. The concrete adapter addresses were not
 * included in that evidence, so valid deterministic addresses model the
 * observed fact that every leg reused the exact same adapter sequence without
 * claiming those addresses were the production sequence.
 */
export const ARBITRUM_SPLIT_SWAP_FAILURE = {
  sdkVersion: "2.2.0",
  chainId: 42161,
  amountIn: "947555",
  tokenIn: "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
  tokenOut: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
  usde: "0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34",
  multicall: "0xFCc2Dd827E5E398a3288f31f7fF2e4124199001a",
  sharesBps: [4000, 3500, 2500] as const,
  aggregateMinimumOut: "509701925957486",
  adapterSequence: [
    "0x1111111111111111111111111111111111111111",
    "0x2222222222222222222222222222222222222222",
    "0x3333333333333333333333333333333333333333",
  ] as const,
  approvalSufficient: true,
  failureStage: "estimateGas",
  revertReason: "Insufficient amountOut",
  transactionBroadcast: false,
  exactAdapterAddressesCaptured: false,
} as const;

export const ARBITRUM_SPLIT_SWAP_FAILURE_PATH = [
  ARBITRUM_SPLIT_SWAP_FAILURE.tokenIn,
  ARBITRUM_SPLIT_SWAP_FAILURE.tokenOut,
  ARBITRUM_SPLIT_SWAP_FAILURE.usde,
  ARBITRUM_SPLIT_SWAP_FAILURE.tokenOut,
] as const;

export const ARBITRUM_SPLIT_SWAP_FAILURE_LEGS =
  ARBITRUM_SPLIT_SWAP_FAILURE.sharesBps.map((shareBps) => ({
    shareBps,
    path: [...ARBITRUM_SPLIT_SWAP_FAILURE_PATH],
    adapters: [...ARBITRUM_SPLIT_SWAP_FAILURE.adapterSequence],
  }));
