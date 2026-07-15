// ─── High-level split-swap orchestration ─────────────────────────────────────
//
// This module decides between the SDK's existing single-route flow and atomic
// multicall execution. It is construction-agnostic so every router factory can
// expose identical behavior through one small delegation point.

import type { Provider } from "ethers";
import type {
  ChainConfig,
  SplitSwapOptions,
  SplitSwapResult,
  SwapResult,
} from "../types.js";
import { ERROR_CODES } from "../types.js";
import { EmpxError } from "./errors.js";
import { isValidAddress, validateTradeParams } from "./validators.js";
import {
  findBestSplitRouting,
  type SplitResult,
} from "./splitSolver.js";
import {
  buildSplitAggregateTradeInfo,
  buildSplitMultiSwapCalldata,
  buildSplitMultiSwapWithIntegratorCalldata,
  SwapKind,
} from "./splitCalldata.js";
import { getMulticallVersion } from "./splitMulticall.js";

export interface PrepareSplitSwapInput {
  amountIn: string | bigint;
  tokenIn: string;
  tokenOut: string;
  recipient: string;
  options?: SplitSwapOptions;
}

export interface PrepareSplitSwapContext {
  provider: Provider;
  chainConfig: ChainConfig;
  feeBps: bigint;
  /** Absolute affiliate fee metadata, in basis points of amountIn. */
  affiliateFeeBps: string;
  sdkVersion: string;
  integratorId?: string;
  singleFallback: (solverResult?: SplitResult) => Promise<SwapResult>;
  findSplit?: typeof findBestSplitRouting;
  resolveVersion?: typeof getMulticallVersion;
}

function asSingle(result: SwapResult): SplitSwapResult {
  return { ...result, routing: "single" };
}

async function fallbackOrThrow(
  routing: "auto" | "split",
  context: PrepareSplitSwapContext,
  code: typeof ERROR_CODES.SPLIT_UNAVAILABLE
    | typeof ERROR_CODES.SPLIT_NOT_BENEFICIAL,
  message: string,
  details: Record<string, unknown>,
): Promise<SplitSwapResult> {
  if (routing === "auto") return asSingle(await context.singleFallback());
  throw new EmpxError(code, message, false, details);
}

function validateSplitOptions(options: SplitSwapOptions | undefined): void {
  const routing = options?.routing ?? "auto";
  if (routing !== "auto" && routing !== "split" && routing !== "single") {
    throw new EmpxError(
      ERROR_CODES.INVALID_INPUT,
      `routing must be "auto", "split", or "single", got: ${String(routing)}`,
      false,
      { routing },
    );
  }

  if (
    options?.maxSplits !== undefined
    && (
      !Number.isInteger(options.maxSplits)
      || options.maxSplits < 2
      || options.maxSplits > 4
    )
  ) {
    throw new EmpxError(
      ERROR_CODES.INVALID_INPUT,
      `maxSplits must be an integer between 2 and 4, got: ${options.maxSplits}`,
      false,
      { maxSplits: options.maxSplits },
    );
  }

  if (
    options?.minSavingsBps !== undefined
    && (
      !Number.isInteger(options.minSavingsBps)
      || options.minSavingsBps < 0
      || options.minSavingsBps > 10_000
    )
  ) {
    throw new EmpxError(
      ERROR_CODES.INVALID_INPUT,
      `minSavingsBps must be an integer between 0 and 10000, got: ${options.minSavingsBps}`,
      false,
      { minSavingsBps: options.minSavingsBps },
    );
  }
}

/**
 * Prepares either the existing single-route transaction or an atomic split.
 * In `auto` mode, only known capability/benefit conditions fall back; RPC,
 * solver, and encoding failures are intentionally surfaced to the caller.
 */
export async function prepareSplitSwap(
  input: PrepareSplitSwapInput,
  context: PrepareSplitSwapContext,
): Promise<SplitSwapResult> {
  const routing = input.options?.routing ?? "auto";

  // An explicit single request is a transparent pass-through to the current
  // SDK behavior, including its validation, wrap/unwrap, and affiliate ABI.
  if (routing === "single") {
    return asSingle(await context.singleFallback());
  }

  validateSplitOptions(input.options);
  const maxSteps = input.options?.maxSteps ?? 3;
  const slippageBps = input.options?.slippageBps ?? 200;
  validateTradeParams({
    amountIn: input.amountIn,
    tokenIn: input.tokenIn,
    tokenOut: input.tokenOut,
    maxSteps,
    slippageBps,
    nativeAddress: context.chainConfig.NATIVE_ADDRESS,
  });
  if (!isValidAddress(input.recipient)) {
    throw new EmpxError(
      ERROR_CODES.INVALID_ADDRESS,
      `recipient is not a valid EVM address: ${input.recipient}`,
      false,
      { recipient: input.recipient },
    );
  }

  const multicallAddress = context.chainConfig.MULTICALL_ROUTER_ADDRESS;
  if (!multicallAddress) {
    return fallbackOrThrow(
      routing,
      context,
      ERROR_CODES.SPLIT_UNAVAILABLE,
      `Split routing is not deployed on chain ${context.chainConfig.chainId}`,
      { chainId: context.chainConfig.chainId },
    );
  }

  const nativeAddress = context.chainConfig.NATIVE_ADDRESS.toLowerCase();
  const isNative = input.tokenIn.toLowerCase() === nativeAddress
    || input.tokenOut.toLowerCase() === nativeAddress;
  if (isNative) {
    return fallbackOrThrow(
      routing,
      context,
      ERROR_CODES.SPLIT_UNAVAILABLE,
      "Native-token split routing is not enabled for the current multicall deployments",
      { tokenIn: input.tokenIn, tokenOut: input.tokenOut },
    );
  }

  let version: 1 | 2 = 1;
  if (context.integratorId) {
    const resolveVersion = context.resolveVersion ?? getMulticallVersion;
    version = await resolveVersion(context.provider, multicallAddress);
    if (version === 1) {
      return fallbackOrThrow(
        routing,
        context,
        ERROR_CODES.SPLIT_UNAVAILABLE,
        "Integrator-aware split routing requires a V2 multicall router",
        { chainId: context.chainConfig.chainId, multicallAddress },
      );
    }
  }

  const findSplit = context.findSplit ?? findBestSplitRouting;
  const split: SplitResult = await findSplit(
    context.provider,
    context.chainConfig,
    BigInt(input.amountIn),
    input.tokenIn,
    input.tokenOut,
    maxSteps,
    {
      maxSplits: input.options?.maxSplits ?? 3,
      minSavingsBps: input.options?.minSavingsBps ?? 10,
      feeBps: context.feeBps,
    },
  );

  if (split.routing === "single") {
    if (routing === "auto") {
      return asSingle(await context.singleFallback(split));
    }
    return fallbackOrThrow(
      routing,
      context,
      ERROR_CODES.SPLIT_NOT_BENEFICIAL,
      "No split route met the configured savings threshold",
      {
        minSavingsBps: input.options?.minSavingsBps ?? 10,
        candidatesEvaluated: split.candidatesEvaluated,
      },
    );
  }

  const resultLegs = split.legs.map((leg) => ({
    shareBps: leg.shareBps,
    amountIn: leg.amountIn,
    expectedOut: leg.expectedOut,
    minAmountOut: (
      BigInt(leg.expectedOut) * BigInt(10_000 - slippageBps) / BigInt(10_000)
    ).toString(),
    path: leg.path.path,
    adapters: leg.path.adapters,
  }));

  const calldataInput = {
    chainConfig: context.chainConfig,
    recipient: input.recipient,
    feeBps: context.feeBps,
    legs: resultLegs.map((leg) => ({
      amountIn: leg.amountIn,
      minAmountOut: leg.minAmountOut,
      path: leg.path,
      adapters: leg.adapters,
      kind: SwapKind.ERC20_TO_ERC20,
    })),
  };

  const calldata = context.integratorId && version === 2
    ? buildSplitMultiSwapWithIntegratorCalldata(
        calldataInput,
        context.integratorId,
      )
    : buildSplitMultiSwapCalldata(calldataInput);

  const tradeInfo = buildSplitAggregateTradeInfo(
    split,
    context.feeBps,
    input.amountIn,
    context.sdkVersion,
    30_000,
    {
      slippageBps,
      affiliateFeeBps: context.affiliateFeeBps,
      integratorId: context.integratorId,
    },
  );

  return {
    tradeInfo,
    calldata,
    swapType: "ERC20ToERC20",
    routing: "split",
    splits: resultLegs,
    splitSavingsBps: split.splitSavingsBps,
    approvalTarget: multicallAddress,
  };
}
