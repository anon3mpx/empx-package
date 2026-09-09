export type DiscoveryWarningCode =
  | "PARTIAL_COVERAGE"
  | "SOURCE_UNAVAILABLE"
  | "PROVIDER_CHAIN_MISMATCH"
  | "RPC_RANGE_REDUCED"
  | "RPC_RANGE_FAILED"
  | "BALANCE_READ_FAILED";

export interface DiscoveryWarning {
  code: DiscoveryWarningCode;
  message: string;
  fromBlock?: number;
  toBlock?: number;
}

export interface WalletTokenDiscoveryRequest {
  chainId: number;
  walletAddress: string;
  fromBlock?: number;
  toBlock?: number;
  signal?: AbortSignal;
}

export interface WalletTokenAddressDiscoveryResult {
  source: string;
  tokenAddresses: string[];
  scannedFromBlock: number;
  scannedToBlock: number;
  indexedThroughBlock: number;
  complete: boolean;
  warnings: DiscoveryWarning[];
}

export interface WalletTokenDiscoverySource {
  discoverTokenAddresses(
    request: WalletTokenDiscoveryRequest,
  ): Promise<WalletTokenAddressDiscoveryResult>;
}

export interface WalletNftDiscoveryRequest extends WalletTokenDiscoveryRequest {
  contractAddress: string;
}

export interface WalletNftTokenIdDiscoveryResult {
  source: string;
  tokenIds: bigint[];
  scannedFromBlock: number;
  scannedToBlock: number;
  indexedThroughBlock: number;
  complete: boolean;
  warnings: DiscoveryWarning[];
}

export interface WalletNftDiscoverySource {
  discoverReceivedTokenIds(
    request: WalletNftDiscoveryRequest,
  ): Promise<WalletNftTokenIdDiscoveryResult>;
}

export interface WalletDiscoveryState {
  tokenAddresses: string[];
  indexedThroughBlock?: number;
}
