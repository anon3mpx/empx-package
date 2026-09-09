// ─── Multicall3 helper ──────────────────────────────────────────────────────────
// Batches many read-only calls into one RPC round trip via Multicall3
// (https://github.com/mds1/multicall), deployed at the same deterministic
// address on 100+ EVM chains. Pure read-only utility contract — no funds,
// no state changes; a wrong/missing address just fails the batch, which we
// catch and fall back to per-call `staticCall`s (slower, still correct).
//
// If a target chain doesn't have Multicall3 deployed (e.g. a very new chain),
// pass `multicallAddress: null` to force the per-call fallback path directly.

import { Contract, Interface } from "ethers";
import type { Provider } from "ethers";

/** Canonical Multicall3 address — identical across most EVM chains. */
export const DEFAULT_MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11";

const MULTICALL3_ABI = [
  "function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) returns (tuple(bool success, bytes returnData)[] returnData)",
];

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
}

/**
 * Executes a batch of read-only calls. Tries Multicall3 first (one RPC call);
 * on any failure (wrong/undeployed address, RPC quirk), falls back to
 * per-call `provider.call()` (N RPC calls, same correctness).
 */
export async function batchStaticCall(
  provider: Provider,
  calls: Call3[],
  multicallAddress: string | null = DEFAULT_MULTICALL3_ADDRESS,
  options: BatchStaticCallOptions = {},
): Promise<Call3Result[]> {
  const concurrency = options.directCallConcurrency ?? 6;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError("directCallConcurrency must be a positive integer");
  }

  if (multicallAddress) {
    try {
      const multicall = new Contract(multicallAddress, MULTICALL3_ABI, provider);
      const results = await multicall.aggregate3.staticCall(calls);
      return results.map((r: { success: boolean; returnData: string }) => ({
        success: r.success,
        returnData: r.returnData,
      }));
    } catch {
      // Fall through to per-call path below.
    }
  }

  const results = new Array<Call3Result>(calls.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < calls.length) {
      const index = nextIndex++;
      const call = calls[index];
      try {
        const returnData = await provider.call({ to: call.target, data: call.callData });
        results[index] = { success: true, returnData };
      } catch {
        results[index] = { success: false, returnData: "0x" };
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, calls.length) }, () => worker()),
  );
  return results;
}

/** Encodes a zero-arg call (e.g. `asset()`, `token0()`, `getReserves()`). */
export function encodeCall(iface: Interface, fn: string, args: unknown[] = []): string {
  return iface.encodeFunctionData(fn, args);
}

/** Decodes a single-value return; returns `null` on any decode failure
 *  (used to mean "this contract doesn't implement this function"). */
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
