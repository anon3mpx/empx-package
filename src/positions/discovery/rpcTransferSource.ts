import { getAddress, zeroPadValue, type Filter, type Log, type Provider } from "ethers";
import { assertProviderChain } from "./resolveBalances.js";
import {
  assertBlockHeight,
  assertPositiveInteger,
  throwIfAborted,
} from "../shared.js";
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
const DEFAULT_SCAN_CONCURRENCY = 3;

export interface RpcTransferDiscoveryOptions {
  providers: Provider[];
  lookbackBlocks?: number;
  chunkSize?: number;
  minChunkSize?: number;
  /** Maximum parallel `eth_getLogs` chunks after initial adaptive sizing. Default 3. */
  scanConcurrency?: number;
  /** @internal Skip redundant getNetwork() when caller already verified provider chain. */
  skipChainValidation?: boolean;
}

interface ScanResult {
  logs: Log[];
  warnings: DiscoveryWarning[];
  failedRanges: Array<{ fromBlock: number; toBlock: number }>;
}

function isRangeLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /block range|range too|too many|response size|payload|query returned more|limit exceeded/i.test(message);
}

function isChainMismatchError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("PROVIDER_CHAIN_MISMATCH");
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
  readonly scanConcurrency: number;
  private readonly skipChainValidation: boolean;

  constructor(options: RpcTransferDiscoveryOptions) {
    if (options.providers.length === 0) {
      throw new Error("RpcTransferDiscoverySource requires at least one provider");
    }
    this.lookbackBlocks = options.lookbackBlocks ?? DEFAULT_LOOKBACK_BLOCKS;
    this.chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
    this.minChunkSize = options.minChunkSize ?? DEFAULT_MIN_CHUNK_SIZE;
    this.scanConcurrency = options.scanConcurrency ?? DEFAULT_SCAN_CONCURRENCY;
    this.skipChainValidation = options.skipChainValidation ?? false;
    assertPositiveInteger(this.lookbackBlocks, "lookbackBlocks");
    assertPositiveInteger(this.chunkSize, "chunkSize");
    assertPositiveInteger(this.minChunkSize, "minChunkSize");
    assertPositiveInteger(this.scanConcurrency, "scanConcurrency");
    if (this.minChunkSize > this.chunkSize) {
      throw new RangeError("minChunkSize cannot exceed chunkSize");
    }
    this.providers = [...options.providers];
  }

  async discoverTokenAddresses(
    request: WalletTokenDiscoveryRequest,
  ): Promise<WalletTokenAddressDiscoveryResult> {
    const { fromBlock, toBlock, activeProviders } = await this.resolveRange(request);
    const filter: Omit<Filter, "fromBlock" | "toBlock"> = {
      topics: [TRANSFER_TOPIC, null, zeroPadValue(getAddress(request.walletAddress), 32)],
    };
    const scan = await this.scan(activeProviders, filter, fromBlock, toBlock, request.signal);
    const addresses = new Map<string, string>();
    for (const log of scan.logs) {
      if (log.topics.length !== 3) continue;
      const lower = log.address.toLowerCase();
      if (!addresses.has(lower)) addresses.set(lower, getAddress(log.address));
    }

    return {
      source: "rpc-transfer",
      tokenAddresses: [...addresses.values()],
      scannedFromBlock: fromBlock,
      scannedToBlock: toBlock,
      indexedThroughBlock: this.indexedThrough(scan, toBlock),
      complete: scan.failedRanges.length === 0,
      coversHistoryStart: fromBlock === 0,
      warnings: scan.warnings,
    };
  }

  async discoverReceivedTokenIds(
    request: WalletNftDiscoveryRequest,
  ): Promise<WalletNftTokenIdDiscoveryResult> {
    const { fromBlock, toBlock, activeProviders } = await this.resolveRange(request);
    const contractAddress = getAddress(request.contractAddress);
    const filter: Omit<Filter, "fromBlock" | "toBlock"> = {
      address: contractAddress,
      topics: [TRANSFER_TOPIC, null, zeroPadValue(getAddress(request.walletAddress), 32)],
    };
    const scan = await this.scan(activeProviders, filter, fromBlock, toBlock, request.signal);
    const seenTopics = new Set<string>();
    const tokenIds = new Map<string, bigint>();
    for (const log of scan.logs) {
      const encodedTokenId = log.topics[3];
      if (encodedTokenId === undefined) continue;
      const lowerTopic = encodedTokenId.toLowerCase();
      if (seenTopics.has(lowerTopic)) continue;
      seenTopics.add(lowerTopic);
      const tokenId = BigInt(encodedTokenId);
      const key = tokenId.toString();
      if (!tokenIds.has(key)) tokenIds.set(key, tokenId);
    }

    return {
      source: "rpc-transfer",
      tokenIds: [...tokenIds.values()],
      scannedFromBlock: fromBlock,
      scannedToBlock: toBlock,
      indexedThroughBlock: this.indexedThrough(scan, toBlock),
      complete: scan.failedRanges.length === 0,
      coversHistoryStart: fromBlock === 0,
      warnings: scan.warnings,
    };
  }

  private async resolveRange(
    request: WalletTokenDiscoveryRequest,
  ): Promise<{ fromBlock: number; toBlock: number; activeProviders: Provider[] }> {
    assertPositiveInteger(request.chainId, "chainId");
    getAddress(request.walletAddress);
    throwIfAborted(request.signal);

    let activeProviders = this.providers;
    if (!this.skipChainValidation) {
      // Validate providers in parallel: propagate explicit chain mismatches,
      // but allow unreachable fallback entries as long as >= 1 provider succeeds.
      const checks = await Promise.allSettled(
        this.providers.map((provider) => assertProviderChain(provider, request.chainId)),
      );
      const healthy: Provider[] = [];
      let firstTransportError: unknown = null;
      for (let i = 0; i < checks.length; i++) {
        const outcome = checks[i];
        if (outcome.status === "fulfilled") {
          healthy.push(this.providers[i]);
        } else if (isChainMismatchError(outcome.reason)) {
          throw outcome.reason;
        } else if (firstTransportError === null) {
          firstTransportError = outcome.reason;
        }
      }
      if (healthy.length === 0) {
        throw firstTransportError ?? new Error("SOURCE_UNAVAILABLE: no RPC provider reachable");
      }
      activeProviders = healthy;
    }

    const toBlock = request.toBlock ?? await firstSuccessful(
      activeProviders,
      (provider) => provider.getBlockNumber(),
    );
    if (toBlock === null) {
      throw new Error("SOURCE_UNAVAILABLE: every RPC provider failed to return a block head");
    }
    assertBlockHeight(toBlock, "toBlock");
    const fromBlock = request.fromBlock
      ?? Math.max(0, toBlock - this.lookbackBlocks + 1);
    assertBlockHeight(fromBlock, "fromBlock");
    if (fromBlock > toBlock) {
      throw new RangeError("fromBlock cannot exceed toBlock");
    }
    return { fromBlock, toBlock, activeProviders };
  }

  private async scan(
    providers: readonly Provider[],
    baseFilter: Omit<Filter, "fromBlock" | "toBlock">,
    fromBlock: number,
    toBlock: number,
    signal?: AbortSignal,
  ): Promise<ScanResult> {
    const result: ScanResult = { logs: [], warnings: [], failedRanges: [] };
    const state = { effectiveChunkSize: this.chunkSize };

    // Probe the first chunk sequentially to learn the RPC's max range limit once
    // (eliminating repeated failing bisections across remaining chunks).
    const firstEnd = Math.min(fromBlock + state.effectiveChunkSize - 1, toBlock);
    await this.scanRange(providers, baseFilter, fromBlock, firstEnd, result, state, signal);

    let cursor = firstEnd + 1;
    if (cursor <= toBlock) {
      const worker = async (): Promise<void> => {
        while (cursor <= toBlock) {
          throwIfAborted(signal);
          const start = cursor;
          const step = state.effectiveChunkSize;
          const end = Math.min(start + step - 1, toBlock);
          cursor = end + 1;
          await this.scanRange(providers, baseFilter, start, end, result, state, signal);
        }
      };

      const remainingBlocks = toBlock - cursor + 1;
      const estimatedChunks = Math.ceil(remainingBlocks / state.effectiveChunkSize);
      const workers = Math.min(this.scanConcurrency, Math.max(1, estimatedChunks));
      await Promise.all(Array.from({ length: workers }, () => worker()));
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
    providers: readonly Provider[],
    baseFilter: Omit<Filter, "fromBlock" | "toBlock">,
    fromBlock: number,
    toBlock: number,
    result: ScanResult,
    state: { effectiveChunkSize: number },
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    let sawRangeLimit = false;
    for (const provider of providers) {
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
      const reducedSize = Math.max(this.minChunkSize, midpoint - fromBlock + 1);
      if (reducedSize < state.effectiveChunkSize) {
        state.effectiveChunkSize = reducedSize;
      }
      result.warnings.push({
        code: "RPC_RANGE_REDUCED",
        message: `Reduced rejected RPC range ${fromBlock}-${toBlock}`,
        fromBlock,
        toBlock,
      });
      await this.scanRange(providers, baseFilter, fromBlock, midpoint, result, state, signal);
      // Reuse any smaller effectiveChunkSize learned while scanning the left half.
      for (let s = midpoint + 1; s <= toBlock; ) {
        const e = Math.min(s + state.effectiveChunkSize - 1, toBlock);
        await this.scanRange(providers, baseFilter, s, e, result, state, signal);
        s = e + 1;
      }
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

  private indexedThrough(scan: ScanResult, toBlock: number): number {
    if (scan.failedRanges.length === 0) return toBlock;
    const firstFailed = Math.min(...scan.failedRanges.map((range) => range.fromBlock));
    return Math.max(0, firstFailed - 1);
  }
}
