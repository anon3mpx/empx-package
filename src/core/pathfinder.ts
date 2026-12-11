// ─── Pathfinder ───────────────────────────────────────────────────────────────
// Queries the on-chain router for optimal swap paths using a single cached
// minimal Interface instead of instantiating an ethers Contract per call.

import { Interface, type Provider } from "ethers";
import type { ChainConfig, PathResult } from "../types.js";
import { EmpxError } from "./errors.js";
import { assertNativeSwapsSupported } from "./validators.js";

const FIND_BEST_PATH_IFACE = new Interface([
  "function findBestPath(uint256 _amountIn, address _tokenIn, address _tokenOut, uint256 _maxSteps) view returns (tuple(uint256[] amounts, address[] adapters, address[] path, uint256 gasEstimate))",
]);

function resolveToken(address: string, chainConfig: ChainConfig): string {
  return address.toLowerCase() === chainConfig.NATIVE_ADDRESS.toLowerCase()
    ? chainConfig.WRAPPED_NATIVE
    : address;
}

function validateMaxSteps(maxSteps: number): void {
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 4) {
    throw new Error(`maxSteps must be an integer between 1 and 4. Received: ${maxSteps}`);
  }
}

export async function findBestPath(
  provider: Provider,
  chainConfig: ChainConfig,
  amountIn: string | bigint,
  tokenIn: string,
  tokenOut: string,
  maxSteps = 3,
  blockTag?: number,
): Promise<PathResult> {
  validateMaxSteps(maxSteps);
  assertNativeSwapsSupported(chainConfig, tokenIn, tokenOut);

  if (!chainConfig.routerAbi) {
    throw new Error(`chainConfig for ${chainConfig.name} is missing routerAbi`);
  }

  const resolvedIn = resolveToken(tokenIn, chainConfig);
  const resolvedOut = resolveToken(tokenOut, chainConfig);
  const amount = BigInt(amountIn);
  const data = FIND_BEST_PATH_IFACE.encodeFunctionData("findBestPath", [
    amount,
    resolvedIn,
    resolvedOut,
    maxSteps,
  ]);

  try {
    const raw = await provider.call({
      to: chainConfig.ROUTER_ADDRESS,
      data,
      ...(blockTag !== undefined ? { blockTag } : {}),
    });
    const [result] = FIND_BEST_PATH_IFACE.decodeFunctionResult("findBestPath", raw);

    return {
      amounts: (result.amounts as bigint[]).map((a) => a.toString()),
      path: [...(result.path as string[])],
      adapters: [...(result.adapters as string[])],
      gasEstimate: (result.gasEstimate as bigint).toString(),
    };
  } catch (err: unknown) {
    // Transport errors with their own code (e.g. X402_PAYMENT_FAILED) must
    // not be disguised as a retryable NO_ROUTE_FOUND.
    if (err instanceof EmpxError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`findBestPath failed on ${chainConfig.name}: ${msg}`);
  }
}
