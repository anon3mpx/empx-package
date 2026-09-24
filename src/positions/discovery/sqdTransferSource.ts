import { DataSourceBuilder } from "@subsquid/evm-stream";
import { getAddress, zeroPadValue } from "ethers";
import { getSqdDataset } from "./sqdDatasets.js";
import { awaitWithAbort } from "./awaitWithAbort.js";
import { TRANSFER_TOPIC } from "./rpcTransferSource.js";
import type {
  DiscoveryWarning,
  WalletNftDiscoveryRequest,
  WalletNftDiscoverySource,
  WalletNftTokenIdDiscoveryResult,
  WalletTokenAddressDiscoveryResult,
  WalletTokenDiscoveryRequest,
  WalletTokenDiscoverySource,
} from "./types.js";

export interface SqdStreamConfig {
  portalUrl: string;
  fromBlock: number;
  toBlock: number;
  topic0: string;
  topic2: string;
  contractAddress?: string;
}

export interface SqdStreamLog {
  address: string;
  topics: string[];
}

export interface SqdStreamBlock {
  number: number;
  logs: SqdStreamLog[];
}

export interface SqdBlockBatch {
  blocks: SqdStreamBlock[];
}

export interface SqdDataSourceFactory {
  create(config: SqdStreamConfig): AsyncIterable<SqdBlockBatch>;
  getMetadata(
    portalUrl: string,
    signal?: AbortSignal,
  ): Promise<{ startBlock: number; finalizedHead: number }>;
}

export interface SqdTransferDiscoverySourceOptions {
  factory?: SqdDataSourceFactory;
}

// @subsquid/evm-stream 0.1.3 types block cursor fields as implicit, but its
// Portal request builder does not add them. Without these runtime fields the
// Portal returns `header: {}`, so the client cannot advance its stream cursor
// and repeatedly requests the same page until the public Portal rate-limits it.
export const SQD_STREAM_FIELDS = {
  block: {
    number: true,
    hash: true,
    parentHash: true,
  },
  log: {
    address: true,
    topics: true,
  },
} as const;

type SqdTypedFields = {
  log: {
    address: true;
    topics: true;
  };
};

function assertBlock(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a safe non-negative integer`);
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new Error("Operation aborted");
}

async function readJson(url: string, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`SQD Portal request failed (${response.status}) for ${url}`);
  }
  return response.json();
}

class DefaultSqdDataSourceFactory implements SqdDataSourceFactory {
  async getMetadata(
    portalUrl: string,
    signal?: AbortSignal,
  ): Promise<{ startBlock: number; finalizedHead: number }> {
    const [metadata, finalized] = await Promise.all([
      readJson(`${portalUrl}/metadata`, signal),
      readJson(`${portalUrl}/finalized-head`, signal),
    ]);
    const startBlock = (metadata as { start_block?: unknown }).start_block;
    const finalizedHead = (finalized as { number?: unknown }).number;
    if (typeof startBlock !== "number") {
      throw new Error("SQD Portal metadata omitted start_block");
    }
    if (typeof finalizedHead !== "number") {
      throw new Error("SQD Portal finalized-head omitted number");
    }
    assertBlock(startBlock, "SQD start block");
    assertBlock(finalizedHead, "SQD finalized head");
    return { startBlock, finalizedHead };
  }

  async *create(config: SqdStreamConfig): AsyncIterable<SqdBlockBatch> {
    const dataSource = new DataSourceBuilder()
      .setPortal(config.portalUrl)
      .setFields(SQD_STREAM_FIELDS as unknown as SqdTypedFields)
      .setBlockRange({ from: config.fromBlock, to: config.toBlock })
      .addLog({
        where: {
          ...(config.contractAddress ? { address: [config.contractAddress] } : {}),
          topic0: [config.topic0],
          topic2: [config.topic2],
        },
        range: { from: config.fromBlock, to: config.toBlock },
      })
      .build();

    for await (const batch of dataSource.getFinalizedStream({
      from: config.fromBlock,
      to: config.toBlock,
    })) {
      yield {
        blocks: batch.blocks.map((block) => ({
          number: block.header.number,
          logs: block.logs.map((log) => ({
            address: log.address,
            topics: log.topics,
          })),
        })),
      };
    }
  }
}

export class SqdTransferDiscoverySource
implements WalletTokenDiscoverySource, WalletNftDiscoverySource {
  private readonly factory: SqdDataSourceFactory;

  constructor(options: SqdTransferDiscoverySourceOptions = {}) {
    this.factory = options.factory ?? new DefaultSqdDataSourceFactory();
  }

  async discoverTokenAddresses(
    request: WalletTokenDiscoveryRequest,
  ): Promise<WalletTokenAddressDiscoveryResult> {
    const tokenAddresses = new Map<string, string>();
    const scan = await this.scan(request, undefined, (log) => {
      // ERC-721 Transfer shares the ERC-20 signature but indexes tokenId as a
      // fourth topic. Those contracts are NFT collections, not fungible tokens.
      if (log.topics.length !== 3) return;
      const address = getAddress(log.address);
      if (!tokenAddresses.has(address.toLowerCase())) {
        tokenAddresses.set(address.toLowerCase(), address);
      }
    });

    return {
      source: "sqd-portal",
      tokenAddresses: [...tokenAddresses.values()],
      ...scan,
    };
  }

  async discoverReceivedTokenIds(
    request: WalletNftDiscoveryRequest,
  ): Promise<WalletNftTokenIdDiscoveryResult> {
    const contractAddress = getAddress(request.contractAddress);
    const tokenIds = new Map<string, bigint>();
    const scan = await this.scan(request, contractAddress, (log) => {
      const topic = log.topics[3];
      if (topic === undefined) return;
      const tokenId = BigInt(topic);
      if (!tokenIds.has(tokenId.toString())) tokenIds.set(tokenId.toString(), tokenId);
    });

    return {
      source: "sqd-portal",
      tokenIds: [...tokenIds.values()],
      ...scan,
    };
  }

  /** Streams matching logs into `visit` as they arrive (nothing is buffered).
   *  If the stream fails or is aborted after some batches, the blocks already
   *  delivered are a contiguous prefix, so the result is returned as
   *  incomplete with `indexedThroughBlock` at the last delivered block. */
  private async scan(
    request: WalletTokenDiscoveryRequest,
    contractAddress: string | undefined,
    visit: (log: SqdStreamLog) => void,
  ): Promise<{
    scannedFromBlock: number;
    scannedToBlock: number;
    indexedThroughBlock: number;
    complete: boolean;
    coversHistoryStart: boolean;
    warnings: DiscoveryWarning[];
  }> {
    throwIfAborted(request.signal);
    const portalUrl = getSqdDataset(request.chainId);
    let metadata: { startBlock: number; finalizedHead: number };
    try {
      metadata = await this.factory.getMetadata(portalUrl, request.signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`SOURCE_UNAVAILABLE: SQD metadata failed: ${message}`);
    }
    assertBlock(metadata.startBlock, "SQD start block");
    assertBlock(metadata.finalizedHead, "SQD finalized head");

    const requestedFrom = request.fromBlock ?? metadata.startBlock;
    const requestedTo = request.toBlock ?? metadata.finalizedHead;
    assertBlock(requestedFrom, "fromBlock");
    assertBlock(requestedTo, "toBlock");
    const fromBlock = Math.max(requestedFrom, metadata.startBlock);
    const toBlock = Math.min(requestedTo, metadata.finalizedHead);
    const coversHistoryStart = requestedFrom <= metadata.startBlock;
    if (fromBlock > toBlock) {
      return {
        scannedFromBlock: metadata.finalizedHead,
        scannedToBlock: metadata.finalizedHead,
        indexedThroughBlock: metadata.finalizedHead,
        complete: true,
        coversHistoryStart: false,
        warnings: [],
      };
    }

    const config: SqdStreamConfig = {
      portalUrl,
      fromBlock,
      toBlock,
      topic0: TRANSFER_TOPIC,
      topic2: zeroPadValue(getAddress(request.walletAddress), 32),
      ...(contractAddress ? { contractAddress } : {}),
    };
    let coveredThrough = fromBlock - 1;
    const iterator = this.factory.create(config)[Symbol.asyncIterator]();
    let exhausted = false;
    try {
      while (true) {
        const next = await awaitWithAbort(iterator.next(), request.signal);
        if (next.done) {
          exhausted = true;
          break;
        }
        throwIfAborted(request.signal);
        for (const block of next.value.blocks) {
          for (const log of block.logs) visit(log);
          if (block.number > coveredThrough) coveredThrough = Math.min(block.number, toBlock);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (coveredThrough <= fromBlock) {
        throw new Error(`SOURCE_UNAVAILABLE: SQD stream failed: ${message}`);
      }
      return {
        scannedFromBlock: fromBlock,
        scannedToBlock: toBlock,
        indexedThroughBlock: coveredThrough,
        complete: false,
        coversHistoryStart,
        warnings: [{
          code: "PARTIAL_COVERAGE",
          message: `SQD stream stopped after block ${coveredThrough}: ${message}`,
          fromBlock: coveredThrough + 1,
          toBlock,
        }],
      };
    } finally {
      if (!exhausted && iterator.return !== undefined) {
        void iterator.return().catch(() => undefined);
      }
    }
    return {
      scannedFromBlock: fromBlock,
      scannedToBlock: toBlock,
      indexedThroughBlock: toBlock,
      complete: true,
      coversHistoryStart,
      warnings: [],
    };
  }
}
