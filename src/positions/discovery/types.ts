export type DiscoveryWarningCode =
  | "PARTIAL_COVERAGE"
  | "SOURCE_UNAVAILABLE"
  | "PROVIDER_CHAIN_MISMATCH"
  | "RPC_RANGE_REDUCED"
  | "RPC_RANGE_FAILED"
  | "BALANCE_READ_FAILED"
  | "PROTOCOL_DISCOVERY_FAILED";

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
  /** Highest block such that `[scannedFromBlock, indexedThroughBlock]` is
   *  fully covered. For an incomplete result this is the contiguous prefix
   *  that was read before the failure; a value `<= scannedFromBlock` on an
   *  incomplete result means no usable progress. */
  indexedThroughBlock: number;
  complete: boolean;
  /** True when `scannedFromBlock` is the start of the source's available
   *  history, so no earlier transfer can exist in this source. */
  coversHistoryStart?: boolean;
  /** Unfinalized tip blocks that were also scanned (see `withRpcTipCoverage`).
   *  Results found there are included, but the range never becomes part of the
   *  persisted watermark because it can still reorg. */
  tipScannedThroughBlock?: number;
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
  /** Highest block such that `[scannedFromBlock, indexedThroughBlock]` is
   *  fully covered. For an incomplete result this is the contiguous prefix
   *  that was read before the failure; a value `<= scannedFromBlock` on an
   *  incomplete result means no usable progress. */
  indexedThroughBlock: number;
  complete: boolean;
  /** True when `scannedFromBlock` is the start of the source's available
   *  history, so no earlier transfer can exist in this source. */
  coversHistoryStart?: boolean;
  /** Unfinalized tip blocks that were also scanned (see `withRpcTipCoverage`).
   *  Results found there are included, but the range never becomes part of the
   *  persisted watermark because it can still reorg. */
  tipScannedThroughBlock?: number;
  warnings: DiscoveryWarning[];
}

export interface WalletNftDiscoverySource {
  discoverReceivedTokenIds(
    request: WalletNftDiscoveryRequest,
  ): Promise<WalletNftTokenIdDiscoveryResult>;
}

export interface WalletDiscoveryState {
  tokenAddresses: string[];
  /** First block of the indexed range. `0` means the range starts at the
   *  source's history start. Omitted by states written before 2.7.0. */
  indexedFromBlock?: number;
  indexedThroughBlock?: number;
}
