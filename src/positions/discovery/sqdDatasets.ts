export const SQD_EVM_DATASETS: Readonly<Record<number, string>> = {
  1: "https://portal.sqd.dev/datasets/ethereum-mainnet",
  8453: "https://portal.sqd.dev/datasets/base-mainnet",
  42161: "https://portal.sqd.dev/datasets/arbitrum-one",
  137: "https://portal.sqd.dev/datasets/polygon-mainnet",
  43114: "https://portal.sqd.dev/datasets/avalanche-mainnet",
  146: "https://portal.sqd.dev/datasets/sonic-mainnet",
  143: "https://portal.sqd.dev/datasets/monad-mainnet",
  999: "https://portal.sqd.dev/datasets/hyperliquid-mainnet",
  80094: "https://portal.sqd.dev/datasets/berachain-mainnet",
};

export function getSqdDataset(chainId: number): string {
  if (!Number.isSafeInteger(chainId) || chainId < 1) {
    throw new RangeError("chainId must be a positive safe integer");
  }
  const dataset = SQD_EVM_DATASETS[chainId];
  if (dataset === undefined) {
    throw new Error(`SQD dataset is not enabled for chain ${chainId}`);
  }
  return dataset;
}
