import { getAddress } from "ethers";

export interface WalletTestChain {
  name: "ethereum" | "base" | "arbitrum" | "polygon" | "avalanche"
    | "sonic" | "monad" | "hyperevm" | "berachain";
  chainId: 1 | 8453 | 42161 | 137 | 43114 | 146 | 143 | 999 | 80094;
  rpcEnvironmentName: "ETHEREUM_RPC_URL" | "BASE_RPC_URL" | "ARBITRUM_RPC_URL"
    | "POLYGON_RPC_URL" | "AVALANCHE_RPC_URL" | "SONIC_RPC_URL"
    | "MONAD_RPC_URL" | "HYPEREVM_RPC_URL" | "BERACHAIN_RPC_URL";
}

const CHAINS: readonly WalletTestChain[] = [
  { name: "ethereum", chainId: 1, rpcEnvironmentName: "ETHEREUM_RPC_URL" },
  { name: "base", chainId: 8453, rpcEnvironmentName: "BASE_RPC_URL" },
  { name: "arbitrum", chainId: 42161, rpcEnvironmentName: "ARBITRUM_RPC_URL" },
  { name: "polygon", chainId: 137, rpcEnvironmentName: "POLYGON_RPC_URL" },
  { name: "avalanche", chainId: 43114, rpcEnvironmentName: "AVALANCHE_RPC_URL" },
  { name: "sonic", chainId: 146, rpcEnvironmentName: "SONIC_RPC_URL" },
  { name: "monad", chainId: 143, rpcEnvironmentName: "MONAD_RPC_URL" },
  { name: "hyperevm", chainId: 999, rpcEnvironmentName: "HYPEREVM_RPC_URL" },
  { name: "berachain", chainId: 80094, rpcEnvironmentName: "BERACHAIN_RPC_URL" },
];

export function parseWalletAddresses(value: string | undefined): string[] {
  const rawAddresses = (value ?? "")
    .split(",")
    .map((address) => address.trim())
    .filter(Boolean);

  if (rawAddresses.length === 0) {
    throw new Error(
      "POSITIONS_WALLETS must contain at least one valid EVM wallet address",
    );
  }

  const addresses: string[] = [];
  const seen = new Set<string>();
  for (const rawAddress of rawAddresses) {
    let address: string;
    try {
      address = getAddress(rawAddress);
    } catch {
      throw new Error(`Invalid wallet address in POSITIONS_WALLETS: ${rawAddress}`);
    }
    const key = address.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      addresses.push(address);
    }
  }
  return addresses;
}

export function parseSelectedChains(value: string | undefined): WalletTestChain[] {
  const requested = (value?.trim()
    || "ethereum,base,arbitrum,polygon,avalanche,sonic,monad,hyperevm,berachain")
    .split(",")
    .map((chain) => chain.trim().toLowerCase())
    .filter(Boolean);
  const selected: WalletTestChain[] = [];

  for (const requestedChain of requested) {
    const chain = CHAINS.find(
      (candidate) => candidate.name === requestedChain
        || String(candidate.chainId) === requestedChain,
    );
    if (!chain) {
      throw new Error(
        `Unsupported POSITIONS_CHAINS value: ${requestedChain}. Supported names: ${CHAINS.map((candidate) => candidate.name).join(", ")}`,
      );
    }
    if (!selected.some((candidate) => candidate.chainId === chain.chainId)) {
      selected.push(chain);
    }
  }

  return selected;
}

export function parseOptionalBlock(
  value: string | undefined,
  environmentName: string,
): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${environmentName} must be a safe non-negative integer`);
  }
  return parsed;
}

export function parsePositiveInteger(
  value: string | undefined,
  environmentName: string,
  defaultValue: number,
): number {
  const parsed = value === undefined || value.trim() === ""
    ? defaultValue
    : Number(value.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${environmentName} must be a positive integer`);
  }
  return parsed;
}

export interface BlockRange {
  fromBlock: number;
  toBlock: number;
}

export function buildBlockRanges(
  fromBlock: number,
  toBlock: number,
  chunkSize: number,
): BlockRange[] {
  const ranges: BlockRange[] = [];
  for (let start = fromBlock; start <= toBlock; start += chunkSize) {
    ranges.push({
      fromBlock: start,
      toBlock: Math.min(start + chunkSize - 1, toBlock),
    });
  }
  return ranges;
}

export function stringifyPositionResults(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, nestedValue: unknown) => typeof nestedValue === "bigint"
      ? nestedValue.toString()
      : nestedValue,
    2,
  );
}
