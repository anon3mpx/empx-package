import { getAddress, zeroPadValue } from "ethers";
import type { Filter, Log, Provider } from "ethers";
import { assertProviderChain } from "./resolveBalances.js";
import type {
  DiscoveryWarning,
  WalletNftDiscoveryRequest,
  WalletNftDiscoverySource,
  WalletNftTokenIdDiscoveryResult,
  WalletTokenAddressDiscoveryResult,
  WalletTokenDiscoveryRequest,
  WalletTokenDiscoverySource,
} from "./types.js";

export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const DEFAULT_LOOKBACK_BLOCKS = 300_000;
const DEFAULT_CHUNK_SIZE = 5_000;
const DEFAULT_MIN_CHUNK_SIZE = 100;

export interface RpcTransferDiscoveryOptions {
  providers: Provider[];
  lookbackBlocks?: number;
  chunkSize?: number;
  minChunkSize?: number;
}

interface ScanResult {
  logs: Log[];
  warnings: DiscoveryWarning[];
  failedRanges: Array<{ fromBlock: number; toBlock: number }>;
}

function assertBlock(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a safe non-negative integer`);
  }
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} must be a positive integer`);
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new Error("Operation aborted");
}

function isRangeLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /block range|range too|too many|response size|payload|query returned more|limit exceeded/i.test(message);
}

async function firstSuccessful<T>(
  providers: readonly Provider[],
  operation: (provider: Provider) => Promise<T>,
): Promise<T | null> {
  for (const provider of providers) {
    try {
      return await operation(provider);
    } catch {
      // Continue through the caller-provided fallback list.
    }
  }
  return null;
}

export class RpcTransferDiscoverySource
implements WalletTokenDiscoverySource, WalletNftDiscoverySource {
  readonly providers: Provider[];
  readonly lookbackBlocks: number;
  readonly chunkSize: number;
  readonly minChunkSize: number;

  constructor(options: RpcTransferDiscoveryOptions) {
    if (options.providers.length === 0) {
      throw new Error("RpcTransferDiscoverySource requires at least one provider");
    }
    this.lookbackBlocks = options.lookbackBlocks ?? DEFAULT_LOOKBACK_BLOCKS;
    this.chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
    this.minChunkSize = options.minChunkSize ?? DEFAULT_MIN_CHUNK_SIZE;
    assertPositiveInteger(this.lookbackBlocks, "lookbackBlocks");
    assertPositiveInteger(this.chunkSize, "chunkSize");
    assertPositiveInteger(this.minChunkSize, "minChunkSize");
    if (this.minChunkSize > this.chunkSize) {
      throw new RangeError("minChunkSize cannot exceed chunkSize");
    }
    this.providers = [...options.providers];
  }

  async discoverTokenAddresses(
    request: WalletTokenDiscoveryRequest,
  ): Promise<WalletTokenAddressDiscoveryResult> {
    const { fromBlock, toBlock } = await this.resolveRange(request);
    const filter: Omit<Filter, "fromBlock" | "toBlock"> = {
      topics: [TRANSFER_TOPIC, null, zeroPadValue(getAddress(request.walletAddress), 32)],
    };
    const scan = await this.scan(filter, fromBlock, toBlock, request.signal);
    const addresses = new Map<string, string>();
    for (const log of scan.logs) {
      // ERC-721 Transfer shares the ERC-20 signature but indexes tokenId as a
      // fourth topic. Those contracts are NFT collections, not fungible tokens.
      if (log.topics.length !== 3) continue;
      const address = getAddress(log.address);
      if (!addresses.has(address.toLowerCase())) {
        addresses.set(address.toLowerCase(), address);
      }
    }

    return {
      source: "rpc-transfer",
      tokenAddresses: [...addresses.values()],
      scannedFromBlock: fromBlock,
      scannedToBlock: toBlock,
      indexedThroughBlock: this.indexedThrough(scan, fromBlock, toBlock),
      complete: scan.failedRanges.length === 0,
      coversHistoryStart: fromBlock === 0,
      warnings: scan.warnings,
    };
  }

  async discoverReceivedTokenIds(
    request: WalletNftDiscoveryRequest,
  ): Promise<WalletNftTokenIdDiscoveryResult> {
    const { fromBlock, toBlock } = await this.resolveRange(request);
    const contractAddress = getAddress(request.contractAddress);
    const filter: Omit<Filter, "fromBlock" | "toBlock"> = {
      address: contractAddress,
      topics: [TRANSFER_TOPIC, null, zeroPadValue(getAddress(request.walletAddress), 32)],
    };
    const scan = await this.scan(filter, fromBlock, toBlock, request.signal);
    const tokenIds = new Map<string, bigint>();
    for (const log of scan.logs) {
      const encodedTokenId = log.topics[3];
      if (encodedTokenId === undefined) continue;
      const tokenId = BigInt(encodedTokenId);
      if (!tokenIds.has(tokenId.toString())) tokenIds.set(tokenId.toString(), tokenId);
    }

    return {
      source: "rpc-transfer",
      tokenIds: [...tokenIds.values()],
      scannedFromBlock: fromBlock,
      scannedToBlock: toBlock,
      indexedThroughBlock: this.indexedThrough(scan, fromBlock, toBlock),
      complete: scan.failedRanges.length === 0,
      coversHistoryStart: fromBlock === 0,
      warnings: scan.warnings,
    };
  }

  private async resolveRange(
    request: WalletTokenDiscoveryRequest,
  ): Promise<{ fromBlock: number; toBlock: number }> {
    assertPositiveInteger(request.chainId, "chainId");
    getAddress(request.walletAddress);
    throwIfAborted(request.signal);
    for (const provider of this.providers) {
      await assertProviderChain(provider, request.chainId);
    }

    const toBlock = request.toBlock ?? await firstSuccessful(
      this.providers,
      (provider) => provider.getBlockNumber(),
    );
    if (toBlock === null) {
      throw new Error("SOURCE_UNAVAILABLE: every RPC provider failed to return a block head");
    }
    assertBlock(toBlock, "toBlock");
    const fromBlock = request.fromBlock
      ?? Math.max(0, toBlock - this.lookbackBlocks + 1);
    assertBlock(fromBlock, "fromBlock");
    if (fromBlock > toBlock) {
      throw new RangeError("fromBlock cannot exceed toBlock");
    }
    return { fromBlock, toBlock };
  }

  private async scan(
    baseFilter: Omit<Filter, "fromBlock" | "toBlock">,
    fromBlock: number,
    toBlock: number,
    signal?: AbortSignal,
  ): Promise<ScanResult> {
    const result: ScanResult = { logs: [], warnings: [], failedRanges: [] };
    for (let start = fromBlock; start <= toBlock; start += this.chunkSize) {
      const end = Math.min(start + this.chunkSize - 1, toBlock);
      await this.scanRange(baseFilter, start, end, result, signal);
    }
    if (result.failedRanges.length > 0) {
      result.warnings.push({
        code: "PARTIAL_COVERAGE",
        message: `${result.failedRanges.length} RPC block range(s) could not be read`,
      });
    }
    return result;
  }

  private async scanRange(
    baseFilter: Omit<Filter, "fromBlock" | "toBlock">,
    fromBlock: number,
    toBlock: number,
    result: ScanResult,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    let sawRangeLimit = false;
    for (const provider of this.providers) {
      try {
        const logs = await provider.getLogs({ ...baseFilter, fromBlock, toBlock });
        result.logs.push(...logs);
        return;
      } catch (error) {
        sawRangeLimit ||= isRangeLimitError(error);
      }
    }

    const size = toBlock - fromBlock + 1;
    if (sawRangeLimit && size > this.minChunkSize) {
      const midpoint = Math.floor((fromBlock + toBlock) / 2);
      result.warnings.push({
        code: "RPC_RANGE_REDUCED",
        message: `Reduced rejected RPC range ${fromBlock}-${toBlock}`,
        fromBlock,
        toBlock,
      });
      await this.scanRange(baseFilter, fromBlock, midpoint, result, signal);
      await this.scanRange(baseFilter, midpoint + 1, toBlock, result, signal);
      return;
    }

    result.failedRanges.push({ fromBlock, toBlock });
    result.warnings.push({
      code: "RPC_RANGE_FAILED",
      message: `Every RPC provider failed for block range ${fromBlock}-${toBlock}`,
      fromBlock,
      toBlock,
    });
  }

  private indexedThrough(scan: ScanResult, fromBlock: number, toBlock: number): number {
    if (scan.failedRanges.length === 0) return toBlock;
    const firstFailed = Math.min(...scan.failedRanges.map((range) => range.fromBlock));
    // `firstFailed - 1` can precede `fromBlock` (no progress); clamp only to
    // keep the height non-negative. Callers treat `<= scannedFromBlock` on an
    // incomplete result as no usable coverage.
    return Math.max(0, firstFailed - 1);
  }
}
