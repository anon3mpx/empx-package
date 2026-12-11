// ─── Multicall3 helper ──────────────────────────────────────────────────────────
// Batches read-only calls into chunked Multicall3 `aggregate3` RPC round-trips
// using a single module-level Interface (no per-call Contract instantiation),
// built-in chunking, optional microtask coalescing across concurrent adapters,
// and automatic fallback to direct `provider.call()` when Multicall3 is absent.

import { Interface, type Provider } from "ethers";

/** Canonical Multicall3 address — identical across most EVM chains. */
export const DEFAULT_MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11";

const MULTICALL3_IFACE = new Interface([
  "function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) returns (tuple(bool success, bytes returnData)[] returnData)",
]);

const DEFAULT_CHUNK_SIZE = 150;
const DEFAULT_CHUNK_CONCURRENCY = 3;
const DEFAULT_DIRECT_CONCURRENCY = 6;

/** Tracks (provider, multicallAddress) pairs confirmed to lack Multicall3. */
const unsupportedMulticallCache = new WeakMap<Provider, Set<string>>();

export interface Call3 {
  target: string;
  allowFailure: boolean;
  callData: string;
}

export interface Call3Result {
  success: boolean;
  returnData: string;
}

export interface BatchStaticCallOptions {
  directCallConcurrency?: number;
  chunkSize?: number;
  chunkConcurrency?: number;
  blockTag?: number | string;
  signal?: AbortSignal;
}

/** Properly distinguishes explicit `null` (disable Multicall3) from `undefined` (use default). */
export function resolveMulticallAddress(multicallAddress?: string | null): string | null {
  return multicallAddress === undefined ? DEFAULT_MULTICALL3_ADDRESS : multicallAddress;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new Error("Operation aborted");
}

function isDefinitelyMissingMulticall(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as { code?: unknown; message?: unknown };
  if (rec.code === "CALL_EXCEPTION" || rec.code === "BAD_DATA") return true;
  if (typeof rec.message === "string") {
    return /CALL_EXCEPTION|execution reverted|missing revert data|invalid opcode|not a contract/i.test(rec.message);
  }
  return false;
}

function isMulticallMarkedUnsupported(provider: Provider, address: string): boolean {
  return unsupportedMulticallCache.get(provider)?.has(address.toLowerCase()) ?? false;
}

function markMulticallUnsupported(provider: Provider, address: string): void {
  let set = unsupportedMulticallCache.get(provider);
  if (!set) {
    set = new Set<string>();
    unsupportedMulticallCache.set(provider, set);
  }
  set.add(address.toLowerCase());
}

// ─── Transparent microtask coalescer ──────────────────────────────────────────

interface QueuedBatch {
  calls: Call3[];
  resolve: (results: Call3Result[]) => void;
  reject: (error: unknown) => void;
}

interface CoalescerContext {
  underlying: Provider;
  multicallAddress: string;
  options: BatchStaticCallOptions;
  queue: QueuedBatch[];
  scheduled: boolean;
}

const coalescerRegistry = new WeakMap<Provider, CoalescerContext>();

/** Returns the underlying Provider if wrapped by createCoalescedMulticallProvider. */
export function unwrapProvider(provider: Provider): Provider {
  return coalescerRegistry.get(provider)?.underlying ?? provider;
}

/**
 * Wraps a Provider so concurrent `batchStaticCall()` calls submitted in the
 * same microtask turn coalesce into shared chunked `aggregate3` RPCs.
 * Passes through all other Provider properties/methods unchanged.
 */
export function createCoalescedMulticallProvider(
  provider: Provider,
  multicallAddress: string | null,
  options: BatchStaticCallOptions = {},
): Provider {
  if (!multicallAddress) return provider;
  const proxy = Object.create(provider) as Provider;
  const ctx: CoalescerContext = {
    underlying: provider,
    multicallAddress,
    options,
    queue: [],
    scheduled: false,
  };
  coalescerRegistry.set(proxy, ctx);
  return proxy;
}

async function flushCoalescer(ctx: CoalescerContext): Promise<void> {
  const pending = ctx.queue;
  ctx.queue = [];
  ctx.scheduled = false;
  if (pending.length === 0) return;

  const mergedCalls: Call3[] = [];
  for (const item of pending) {
    for (const c of item.calls) mergedCalls.push(c);
  }

  try {
    const mergedResults = await executeBatchStaticCall(
      ctx.underlying,
      mergedCalls,
      ctx.multicallAddress,
      ctx.options,
    );
    let offset = 0;
    for (const item of pending) {
      item.resolve(mergedResults.slice(offset, offset + item.calls.length));
      offset += item.calls.length;
    }
  } catch (error) {
    for (const item of pending) item.reject(error);
  }
}

async function runDirectCalls(
  provider: Provider,
  calls: Call3[],
  concurrency: number,
  blockTag?: number | string,
  signal?: AbortSignal,
): Promise<Call3Result[]> {
  const results = new Array<Call3Result>(calls.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < calls.length) {
      throwIfAborted(signal);
      const index = nextIndex++;
      const call = calls[index];
      try {
        const returnData = await provider.call({
          to: call.target,
          data: call.callData,
          ...(blockTag !== undefined ? { blockTag } : {}),
        });
        results[index] = { success: true, returnData };
      } catch (err) {
        throwIfAborted(signal);
        results[index] = { success: false, returnData: "0x" };
        void err;
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, calls.length) }, () => worker()),
  );
  return results;
}

async function executeSingleChunk(
  provider: Provider,
  chunk: Call3[],
  multicallAddress: string,
  blockTag?: number | string,
): Promise<Call3Result[]> {
  const data = MULTICALL3_IFACE.encodeFunctionData("aggregate3", [chunk]);
  const raw = await provider.call({
    to: multicallAddress,
    data,
    ...(blockTag !== undefined ? { blockTag } : {}),
  });
  if (!raw || raw === "0x") {
    throw new Error("CALL_EXCEPTION: empty Multicall3 response");
  }
  const [decoded] = MULTICALL3_IFACE.decodeFunctionResult("aggregate3", raw);
  const rows = decoded as Array<{ success: boolean; returnData: string }>;
  const out = new Array<Call3Result>(rows.length);
  for (let i = 0; i < rows.length; i++) {
    out[i] = { success: rows[i].success, returnData: rows[i].returnData };
  }
  return out;
}

async function executeBatchStaticCall(
  provider: Provider,
  calls: Call3[],
  multicallAddress: string | null,
  options: BatchStaticCallOptions,
): Promise<Call3Result[]> {
  const directConcurrency = options.directCallConcurrency ?? DEFAULT_DIRECT_CONCURRENCY;
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const chunkConcurrency = options.chunkConcurrency ?? DEFAULT_CHUNK_CONCURRENCY;
  if (!Number.isSafeInteger(directConcurrency) || directConcurrency < 1) {
    throw new RangeError("directCallConcurrency must be a positive integer");
  }
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
    throw new RangeError("chunkSize must be a positive integer");
  }
  if (calls.length === 0) return [];
  throwIfAborted(options.signal);

  if (multicallAddress && !isMulticallMarkedUnsupported(provider, multicallAddress)) {
    const chunks: Call3[][] = [];
    for (let i = 0; i < calls.length; i += chunkSize) {
      chunks.push(calls.slice(i, i + chunkSize));
    }

    const chunkResults = new Array<Call3Result[]>(chunks.length);
    let nextChunk = 0;
    let multicallFailed = false;

    const worker = async (): Promise<void> => {
      while (nextChunk < chunks.length && !multicallFailed) {
        throwIfAborted(options.signal);
        const idx = nextChunk++;
        try {
          chunkResults[idx] = await executeSingleChunk(
            provider,
            chunks[idx],
            multicallAddress,
            options.blockTag,
          );
        } catch (err) {
          throwIfAborted(options.signal);
          if (isDefinitelyMissingMulticall(err)) {
            markMulticallUnsupported(provider, multicallAddress);
          }
          multicallFailed = true;
          return;
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(chunkConcurrency, chunks.length) }, () => worker()),
    );

    if (!multicallFailed) {
      if (chunks.length === 1) return chunkResults[0];
      const merged = new Array<Call3Result>(calls.length);
      let pos = 0;
      for (const part of chunkResults) {
        for (let i = 0; i < part.length; i++) merged[pos++] = part[i];
      }
      return merged;
    }
  }

  return runDirectCalls(provider, calls, directConcurrency, options.blockTag, options.signal);
}

/**
 * Executes a batch of read-only calls. Tries chunked Multicall3 first; on
 * failure (wrong/undeployed address, RPC quirk), falls back to per-call
 * `provider.call()` with bounded concurrency.
 */
export async function batchStaticCall(
  provider: Provider,
  calls: Call3[],
  multicallAddress: string | null = DEFAULT_MULTICALL3_ADDRESS,
  options: BatchStaticCallOptions = {},
): Promise<Call3Result[]> {
  if (calls.length === 0) return [];
  throwIfAborted(options.signal);

  const coalescer = coalescerRegistry.get(provider);
  if (
    coalescer
    && multicallAddress !== null
    && multicallAddress.toLowerCase() === coalescer.multicallAddress.toLowerCase()
    && options.blockTag === coalescer.options.blockTag
  ) {
    return new Promise<Call3Result[]>((resolve, reject) => {
      coalescer.queue.push({ calls, resolve, reject });
      if (!coalescer.scheduled) {
        coalescer.scheduled = true;
        queueMicrotask(() => {
          void flushCoalescer(coalescer);
        });
      }
    });
  }

  const targetProvider = coalescer ? coalescer.underlying : provider;
  return executeBatchStaticCall(targetProvider, calls, multicallAddress, options);
}

/** Encodes a call (e.g. `asset()`, `token0()`, `getReserves()`). */
export function encodeCall(iface: Interface, fn: string, args: unknown[] = []): string {
  return iface.encodeFunctionData(fn, args);
}

/** Decodes a return value; returns `null` on any decode failure. */
export function tryDecode<T>(
  iface: Interface,
  fn: string,
  returnData: string,
  success: boolean,
): T | null {
  if (!success || returnData === "0x") return null;
  try {
    const decoded = iface.decodeFunctionResult(fn, returnData);
    return (decoded.length === 1 ? decoded[0] : decoded) as T;
  } catch {
    return null;
  }
}
