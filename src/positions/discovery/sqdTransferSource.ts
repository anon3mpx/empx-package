// ─── Zero-Dependency Native Fetch SQD Portal Transfer Discovery ───────────────
// Streams finalized ERC-20 / ERC-721 Transfer logs directly from SQD Portal's
// HTTP NDJSON API (/metadata, /finalized-head, POST /finalized-stream) using
// standard global `fetch` and `AbortSignal` — works in Node 20+, Edge, and
// browsers with zero external dependencies.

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
  create(config: SqdStreamConfig, signal?: AbortSignal): AsyncIterable<SqdBlockBatch>;
  getMetadata(
    portalUrl: string,
    signal?: AbortSignal,
  ): Promise<{ startBlock: number; finalizedHead: number }>;
}

export interface SqdTransferDiscoverySourceOptions {
  factory?: SqdDataSourceFactory;
  /** Injectable fetch implementation (defaults to globalThis.fetch). */
  fetchFn?: typeof fetch;
}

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

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRY_ATTEMPTS = 4;
const BASE_RETRY_DELAY_MS = 250;
const BATCH_FLUSH_BLOCKS = 256;

const startBlockCache = new Map<string, number>();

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

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Operation aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function retryDelayMs(response: Response, attempt: number): number {
  const header = response.headers.get("retry-after");
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 10_000);
  }
  return Math.min(BASE_RETRY_DELAY_MS * 2 ** attempt, 4_000);
}

async function fetchWithRetry(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(signal);
    const response = await fetchFn(url, { ...init, signal });
    if (response.ok || response.status === 204) return response;
    if (RETRYABLE_STATUSES.has(response.status) && attempt < MAX_RETRY_ATTEMPTS) {
      await response.body?.cancel().catch(() => undefined);
      await sleepWithAbort(retryDelayMs(response, attempt), signal);
      continue;
    }
    throw new Error(`SQD Portal request failed (${response.status}) for ${url}`);
  }
}

interface RawPortalBlock {
  header?: { number?: number; hash?: string };
  logs?: Array<{ address?: string; topics?: string[] }>;
}

function parsePortalBlockLine(line: string): { block: SqdStreamBlock; hash?: string } | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  const parsed = JSON.parse(trimmed) as RawPortalBlock;
  const number = parsed.header?.number;
  if (typeof number !== "number") {
    throw new Error("SQD Portal stream block omitted header.number");
  }
  const rawLogs = Array.isArray(parsed.logs) ? parsed.logs : [];
  const logs: SqdStreamLog[] = [];
  for (const l of rawLogs) {
    if (typeof l.address === "string" && Array.isArray(l.topics)) {
      logs.push({ address: l.address, topics: l.topics });
    }
  }
  return {
    block: { number, logs },
    hash: typeof parsed.header?.hash === "string" ? parsed.header.hash : undefined,
  };
}

class NativeFetchSqdFactory implements SqdDataSourceFactory {
  private readonly fetchFn: typeof fetch;

  constructor(fetchFn: typeof fetch = globalThis.fetch) {
    this.fetchFn = fetchFn;
  }

  async getMetadata(
    portalUrl: string,
    signal?: AbortSignal,
  ): Promise<{ startBlock: number; finalizedHead: number }> {
    const base = portalUrl.replace(/\/$/, "");
    const cachedStart = startBlockCache.get(base);

    const [startBlock, finalizedRes] = await Promise.all([
      cachedStart !== undefined
        ? Promise.resolve(cachedStart)
        : fetchWithRetry(this.fetchFn, `${base}/metadata`, { method: "GET" }, signal)
            .then((r) => r.json())
            .then((meta) => {
              const s = (meta as { start_block?: unknown }).start_block;
              if (typeof s !== "number") throw new Error("SQD Portal metadata omitted start_block");
              assertBlock(s, "SQD start block");
              startBlockCache.set(base, s);
              return s;
            }),
      fetchWithRetry(this.fetchFn, `${base}/finalized-head`, { method: "GET" }, signal)
        .then((r) => r.json()),
    ]);

    const finalizedHead = (finalizedRes as { number?: unknown } | null)?.number;
    if (typeof finalizedHead !== "number") {
      throw new Error("SQD Portal finalized-head omitted number");
    }
    assertBlock(finalizedHead, "SQD finalized head");
    return { startBlock, finalizedHead };
  }

  async *create(config: SqdStreamConfig, signal?: AbortSignal): AsyncIterable<SqdBlockBatch> {
    const streamUrl = `${config.portalUrl.replace(/\/$/, "")}/finalized-stream`;
    const logFilter: Record<string, string[]> = {
      topic0: [config.topic0.toLowerCase()],
      topic2: [config.topic2.toLowerCase()],
    };
    if (config.contractAddress) {
      logFilter.address = [config.contractAddress.toLowerCase()];
    }

    let cursor = config.fromBlock;
    let parentBlockHash: string | undefined;

    while (cursor <= config.toBlock) {
      throwIfAborted(signal);
      const body = JSON.stringify({
        type: "evm",
        fromBlock: cursor,
        toBlock: config.toBlock,
        ...(parentBlockHash ? { parentBlockHash } : {}),
        fields: SQD_STREAM_FIELDS,
        logs: [logFilter],
      });

      const response = await fetchWithRetry(
        this.fetchFn,
        streamUrl,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/x-ndjson, application/json" },
          body,
        },
        signal,
      );

      if (response.status === 204 || !response.body) return;

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let remainder = "";
      let batch: SqdStreamBlock[] = [];
      let advanced = false;

      try {
        while (true) {
          throwIfAborted(signal);
          const { done, value } = await reader.read();
          if (done) break;
          remainder += decoder.decode(value, { stream: true });

          let newlineIdx = remainder.indexOf("\n");
          while (newlineIdx !== -1) {
            const line = remainder.slice(0, newlineIdx);
            remainder = remainder.slice(newlineIdx + 1);
            const parsed = parsePortalBlockLine(line);
            if (parsed) {
              batch.push(parsed.block);
              cursor = parsed.block.number + 1;
              if (parsed.hash) parentBlockHash = parsed.hash;
              advanced = true;
              if (batch.length >= BATCH_FLUSH_BLOCKS) {
                yield { blocks: batch };
                batch = [];
              }
            }
            newlineIdx = remainder.indexOf("\n");
          }
        }

        remainder += decoder.decode();
        if (remainder.trim().length > 0) {
          const parsed = parsePortalBlockLine(remainder);
          if (parsed) {
            batch.push(parsed.block);
            cursor = parsed.block.number + 1;
            if (parsed.hash) parentBlockHash = parsed.hash;
            advanced = true;
          }
        }
      } finally {
        reader.releaseLock();
      }

      if (batch.length > 0) {
        yield { blocks: batch };
      }

      // Portal returns empty 200 or reaches toBlock when no more blocks remain.
      if (!advanced) return;
    }
  }
}

export class SqdTransferDiscoverySource
implements WalletTokenDiscoverySource, WalletNftDiscoverySource {
  private readonly factory: SqdDataSourceFactory;

  constructor(options: SqdTransferDiscoverySourceOptions = {}) {
    this.factory = options.factory ?? new NativeFetchSqdFactory(options.fetchFn);
  }

  async discoverTokenAddresses(
    request: WalletTokenDiscoveryRequest,
  ): Promise<WalletTokenAddressDiscoveryResult> {
    const tokenAddresses = new Map<string, string>();
    const scan = await this.scan(request, undefined, (log) => {
      // ERC-721 Transfer shares the ERC-20 signature but indexes tokenId as a 4th topic.
      if (log.topics.length !== 3) return;
      const lower = log.address.toLowerCase();
      if (!tokenAddresses.has(lower)) {
        tokenAddresses.set(lower, getAddress(log.address));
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
    const seenTopics = new Set<string>();
    const tokenIds = new Map<string, bigint>();
    const scan = await this.scan(request, contractAddress, (log) => {
      const topic = log.topics[3];
      if (topic === undefined) return;
      const topicLower = topic.toLowerCase();
      if (seenTopics.has(topicLower)) return;
      seenTopics.add(topicLower);
      const tokenId = BigInt(topic);
      const key = tokenId.toString();
      if (!tokenIds.has(key)) tokenIds.set(key, tokenId);
    });

    return {
      source: "sqd-portal",
      tokenIds: [...tokenIds.values()],
      ...scan,
    };
  }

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
    if (request.fromBlock !== undefined && request.toBlock !== undefined && requestedFrom > requestedTo) {
      throw new RangeError("fromBlock must not exceed toBlock");
    }

    const fromBlock = Math.max(requestedFrom, metadata.startBlock);
    const toBlock = Math.min(requestedTo, metadata.finalizedHead);
    const coversHistoryStart = requestedFrom <= metadata.startBlock;

    if (fromBlock > toBlock) {
      // Distinguish "requested range ends before dataset start" from "already caught up past finalized head".
      const emptyWatermark = requestedTo < metadata.startBlock
        ? requestedTo
        : metadata.finalizedHead;
      return {
        scannedFromBlock: emptyWatermark,
        scannedToBlock: emptyWatermark,
        indexedThroughBlock: emptyWatermark,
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
    const iterator = this.factory.create(config, request.signal)[Symbol.asyncIterator]();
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
