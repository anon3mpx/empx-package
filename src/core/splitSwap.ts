// ─── High-level split-swap orchestration ─────────────────────────────────────
//
// This module decides between the SDK's existing single-route flow and atomic
// multicall execution. It is construction-agnostic so every router factory can
// expose identical behavior through one small delegation point.

import type { Provider } from "ethers";
import type {
  ChainConfig,
  SplitSwapOptions,
  SplitQuoteResult,
  SplitValidationResult,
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
  SplitSafetyError,
  validateSplitPortfolio,
} from "./splitSafety.js";
import {
  buildSplitAggregateTradeInfo,
  buildSplitMultiSwapCalldata,
  buildSplitMultiSwapWithIntegratorCalldata,
  SwapKind,
} from "./splitCalldata.js";
import { getMulticallVersion } from "./splitMulticall.js";
import { validateSplitExecution } from "./splitSimulation.js";
import {
  compareSplitEconomics,
  quoteSplitGasCosts,
  SplitEconomicsError,
} from "./splitEconomics.js";
import {
  assertSplitRoutingEnabled,
  isSplitRoutingEnabled,
  SPLIT_ROUTING_DISABLED_MESSAGE,
} from "./splitFeature.js";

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
  validateSplit?: typeof validateSplitExecution;
  quoteGasCosts?: typeof quoteSplitGasCosts;
}

export interface ValidatePreparedSplitContext {
  provider: Provider;
  chainConfig: ChainConfig;
  validateSplit?: typeof validateSplitExecution;
}

const DEFAULT_SPLIT_SEARCH_TIMEOUT_MS = 10_000;

function asSingle(result: SwapResult): SplitSwapResult {
  return { ...result, routing: "single" };
}

async function fallbackOrThrow(
  routing: "auto" | "split",
  context: PrepareSplitSwapContext,
  code: typeof ERROR_CODES.SPLIT_UNAVAILABLE
    | typeof ERROR_CODES.SPLIT_NOT_BENEFICIAL
    | typeof ERROR_CODES.SPLIT_VALIDATION_REQUIRED,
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

  if (
    options?.splitSearchTimeoutMs !== undefined
    && (
      !Number.isInteger(options.splitSearchTimeoutMs)
      || options.splitSearchTimeoutMs < 1
      || options.splitSearchTimeoutMs > 60_000
    )
  ) {
    throw new EmpxError(
      ERROR_CODES.INVALID_INPUT,
      `splitSearchTimeoutMs must be an integer between 1 and 60000, got: ${options.splitSearchTimeoutMs}`,
      false,
      { splitSearchTimeoutMs: options.splitSearchTimeoutMs },
    );
  }
}

async function withSplitSearchTimeout(
  search: Promise<SplitResult>,
  timeoutMs: number,
): Promise<SplitResult> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<SplitResult>((_resolve, reject) => {
    timeout = setTimeout(() => {
      reject(new EmpxError(
        ERROR_CODES.SPLIT_UNAVAILABLE,
        `Split route search timed out after ${timeoutMs}ms`,
        true,
        { reason: "SPLIT_SEARCH_TIMEOUT", timeoutMs },
      ));
    }, timeoutMs);
  });
  try {
    return await Promise.race([search, timedOut]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

function asQuoteOnly(
  result: SwapResult,
): SplitQuoteResult {
  return {
    routing: "single",
    tradeInfo: result.tradeInfo,
    approvalTarget: result.calldata.to,
    approvalRequired: result.swapType === "ERC20ToERC20"
      || result.swapType === "ERC20ToNative",
    quotedAt: result.tradeInfo.timestamp,
    validUntil: result.tradeInfo.validUntil,
    executable: false,
    validationStatus: "not_validated",
  };
}

export async function prepareSplitQuote(
  input: PrepareSplitSwapInput,
  context: PrepareSplitSwapContext,
): Promise<SplitQuoteResult> {
  const routing = input.options?.routing ?? "auto";
  if (routing === "single") {
    return asQuoteOnly(await context.singleFallback());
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

  const fallback = async (code: typeof ERROR_CODES.SPLIT_UNAVAILABLE
    | typeof ERROR_CODES.SPLIT_NOT_BENEFICIAL, message: string, details: Record<string, unknown>) => {
    if (routing === "auto") {
      return asQuoteOnly(await context.singleFallback());
    }
    throw new EmpxError(code, message, false, details);
  };

  if (!isSplitRoutingEnabled()) {
    return fallback(
      ERROR_CODES.SPLIT_UNAVAILABLE,
      SPLIT_ROUTING_DISABLED_MESSAGE,
      { chainId: context.chainConfig.chainId, splitRoutingEnabled: false },
    );
  }
  const multicallAddress = context.chainConfig.MULTICALL_ROUTER_ADDRESS;
  if (!multicallAddress) {
    return fallback(
      ERROR_CODES.SPLIT_UNAVAILABLE,
      `Split routing is not deployed on chain ${context.chainConfig.chainId}`,
      { chainId: context.chainConfig.chainId },
    );
  }
  if (context.chainConfig.SPLIT_EXECUTION_ENABLED !== true) {
    return fallback(
      ERROR_CODES.SPLIT_UNAVAILABLE,
      `Split execution is not production-enabled on chain ${context.chainConfig.chainId}`,
      {
        chainId: context.chainConfig.chainId,
        multicallAddress,
        splitExecutionEnabled: false,
      },
    );
  }
  const nativeAddress = context.chainConfig.NATIVE_ADDRESS.toLowerCase();
  if (input.tokenIn.toLowerCase() === nativeAddress
    || input.tokenOut.toLowerCase() === nativeAddress) {
    return fallback(
      ERROR_CODES.SPLIT_UNAVAILABLE,
      "Native-token split routing is not enabled for the current multicall deployments",
      { tokenIn: input.tokenIn, tokenOut: input.tokenOut },
    );
  }

  if (context.integratorId) {
    const resolveVersion = context.resolveVersion ?? getMulticallVersion;
    const version = await resolveVersion(context.provider, multicallAddress);
    if (version === 1) {
      return fallback(
        ERROR_CODES.SPLIT_UNAVAILABLE,
        "Integrator-aware split routing requires a V2 multicall router",
        { chainId: context.chainConfig.chainId, multicallAddress },
      );
    }
  }

  const findSplit = context.findSplit ?? findBestSplitRouting;
  let split: SplitResult;
  try {
    split = await withSplitSearchTimeout(
      findSplit(
        context.provider,
        context.chainConfig,
        BigInt(input.amountIn),
        input.tokenIn,
        input.tokenOut,
        maxSteps,
        {
          maxSplits: input.options?.maxSplits ?? 3,
          minSavingsBps: input.options?.minSavingsBps ?? 10,
          selectionPolicy: routing === "split" ? "best-effort" : "beneficial",
          slippageBps,
          feeBps: context.feeBps,
        },
      ),
      input.options?.splitSearchTimeoutMs ?? DEFAULT_SPLIT_SEARCH_TIMEOUT_MS,
    );
  } catch (error) {
    if (routing === "auto") {
      return asQuoteOnly(await context.singleFallback());
    }
    throw error;
  }
  if (split.routing === "single") {
    if (routing === "auto") {
      return asQuoteOnly(await context.singleFallback(split));
    }
    const splitUnavailable = split.selectionReason === "ECONOMICS_UNAVAILABLE"
      || split.selectionReason === "ROUTE_ENUMERATION_UNAVAILABLE"
      || split.selectionReason === "NO_DISTINCT_ROUTES";
    throw new EmpxError(
      splitUnavailable
        ? ERROR_CODES.SPLIT_UNAVAILABLE
        : ERROR_CODES.SPLIT_NOT_BENEFICIAL,
      split.selectionReason === "ECONOMICS_UNAVAILABLE"
        ? "Split gas economics could not be established safely"
        : splitUnavailable
          ? "Distinct split routes could not be established safely"
        : "No split route met the configured savings threshold",
      false,
      {
        selectionReason: split.selectionReason,
        economicReason: split.selectionReason,
        candidatesEvaluated: split.candidatesEvaluated,
        routeEnumerationError: split.routeEnumerationError,
      },
    );
  }

  try {
    validateSplitPortfolio({
      requestedAmountIn: input.amountIn,
      tokenIn: input.tokenIn,
      tokenOut: input.tokenOut,
      legs: split.legs.map((leg) => ({
        amountIn: leg.amountIn,
        expectedOut: leg.expectedOut,
        amounts: leg.path.amounts,
        path: leg.path.path,
        adapters: leg.path.adapters,
      })),
    });
  } catch (error) {
    if (!(error instanceof SplitSafetyError)) throw error;
    return fallback(
      ERROR_CODES.SPLIT_UNAVAILABLE,
      "Split candidate failed route safety validation",
      { safetyCode: error.code, safetyDetails: error.details },
    );
  }
  if (split.quoteBlock === undefined || !split.economics) {
    return fallback(
      ERROR_CODES.SPLIT_UNAVAILABLE,
      "Split quote is missing pinned-block or economics metadata",
      { quoteBlock: split.quoteBlock, hasEconomics: Boolean(split.economics) },
    );
  }

  const resultLegs = split.legs.map((leg) => ({
    shareBps: leg.shareBps,
    amountIn: leg.amountIn,
    expectedOut: leg.expectedOut,
    minAmountOut: (
      BigInt(leg.expectedOut) * BigInt(10_000 - slippageBps) / 10_000n
    ).toString(),
    path: leg.path.path,
    adapters: leg.path.adapters,
    routeId: leg.routeId,
    sourceIds: leg.sourceIds,
  }));
  const tradeInfo = buildSplitAggregateTradeInfo(
    split,
    context.feeBps,
    input.amountIn,
    context.sdkVersion,
    60_000,
    {
      slippageBps,
      affiliateFeeBps: context.affiliateFeeBps,
      integratorId: context.integratorId,
    },
  );
  return {
    routing: "split",
    tradeInfo,
    splits: resultLegs,
    splitSavingsBps: split.splitSavingsBps,
    economics: split.economics,
    approvalTarget: multicallAddress,
    approvalRequired: true,
    quoteBlock: split.quoteBlock,
    quotedAt: tradeInfo.timestamp,
    validUntil: tradeInfo.validUntil,
    executable: false,
    validationStatus: "not_validated",
  };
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

  if (!isSplitRoutingEnabled()) {
    return fallbackOrThrow(
      routing,
      context,
      ERROR_CODES.SPLIT_UNAVAILABLE,
      SPLIT_ROUTING_DISABLED_MESSAGE,
      { chainId: context.chainConfig.chainId, splitRoutingEnabled: false },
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
  if (context.chainConfig.SPLIT_EXECUTION_ENABLED !== true) {
    return fallbackOrThrow(
      routing,
      context,
      ERROR_CODES.SPLIT_UNAVAILABLE,
      `Split execution is not production-enabled on chain ${context.chainConfig.chainId}`,
      {
        chainId: context.chainConfig.chainId,
        multicallAddress,
        splitExecutionEnabled: false,
      },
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

  const sender = input.options?.sender;
  if (!sender || !isValidAddress(sender)) {
    return fallbackOrThrow(
      routing,
      context,
      ERROR_CODES.SPLIT_VALIDATION_REQUIRED,
      "Executable split routing requires a valid sender",
      { validation: "sender", sender },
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
  let split: SplitResult;
  try {
    split = await withSplitSearchTimeout(
      findSplit(
        context.provider,
        context.chainConfig,
        BigInt(input.amountIn),
        input.tokenIn,
        input.tokenOut,
        maxSteps,
        {
          maxSplits: input.options?.maxSplits ?? 3,
          minSavingsBps: input.options?.minSavingsBps ?? 10,
          selectionPolicy: "beneficial",
          slippageBps,
          feeBps: context.feeBps,
        },
      ),
      input.options?.splitSearchTimeoutMs ?? DEFAULT_SPLIT_SEARCH_TIMEOUT_MS,
    );
  } catch (error) {
    if (routing === "auto") {
      return asSingle(await context.singleFallback());
    }
    throw error;
  }

  if (split.routing === "single") {
    if (routing === "auto") {
      return asSingle(await context.singleFallback(split));
    }
    if (split.selectionReason === "ECONOMICS_UNAVAILABLE"
      || split.selectionReason === "ROUTE_ENUMERATION_UNAVAILABLE"
      || split.selectionReason === "NO_DISTINCT_ROUTES") {
      return fallbackOrThrow(
        routing,
        context,
        ERROR_CODES.SPLIT_UNAVAILABLE,
        split.selectionReason === "ECONOMICS_UNAVAILABLE"
          ? "Split gas economics could not be established safely"
          : "Distinct split routes could not be established safely",
        {
          selectionReason: split.selectionReason,
          economicReason: split.selectionReason,
          candidatesEvaluated: split.candidatesEvaluated,
          routeEnumerationError: split.routeEnumerationError,
        },
      );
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

  const validate = context.validateSplit ?? validateSplitExecution;
  const candidates: SplitResult[] = split.rankedPortfolios?.length
    ? split.rankedPortfolios.map((portfolio) => ({
        routing: "split",
        estimatedOut: portfolio.estimatedOut,
        legs: portfolio.legs,
        splitSavingsBps: portfolio.splitSavingsBps,
        gasEstimateWei: portfolio.gasEstimateWei,
        candidatesEvaluated: split.candidatesEvaluated,
        quoteBlock: split.quoteBlock,
        economics: portfolio.economics,
      }))
    : [split];
  const simulationFailures: Array<Record<string, unknown>> = [];
  const economicFailures: Array<Record<string, unknown>> = [];
  const safetyFailures: SplitSafetyError[] = [];

  for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
    const candidate = candidates[candidateIndex];
    try {
      validateSplitPortfolio({
        requestedAmountIn: input.amountIn,
        tokenIn: input.tokenIn,
        tokenOut: input.tokenOut,
        legs: candidate.legs.map((leg) => ({
          amountIn: leg.amountIn,
          expectedOut: leg.expectedOut,
          amounts: leg.path.amounts,
          path: leg.path.path,
          adapters: leg.path.adapters,
        })),
      });
    } catch (error) {
      if (!(error instanceof SplitSafetyError)) throw error;
      safetyFailures.push(error);
      continue;
    }

    if (split.quoteBlock === undefined) {
      if (routing === "auto") {
        return asSingle(await context.singleFallback(split));
      }
      throw new EmpxError(
        ERROR_CODES.SPLIT_VALIDATION_REQUIRED,
        "Executable split routing requires pinned quote-block metadata",
        false,
        { validation: "quoteBlock" },
      );
    }

    const resultLegs = candidate.legs.map((leg) => ({
      shareBps: leg.shareBps,
      amountIn: leg.amountIn,
      expectedOut: leg.expectedOut,
      minAmountOut: (
        BigInt(leg.expectedOut) * BigInt(10_000 - slippageBps) / BigInt(10_000)
      ).toString(),
      path: leg.path.path,
      adapters: leg.path.adapters,
      routeId: leg.routeId,
      sourceIds: leg.sourceIds,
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
      candidate,
      context.feeBps,
      input.amountIn,
      context.sdkVersion,
      60_000,
      {
        slippageBps,
        affiliateFeeBps: context.affiliateFeeBps,
        integratorId: context.integratorId,
      },
    );

    let validation;
    try {
      validation = await validate({
        provider: context.provider,
        chainConfig: context.chainConfig,
        sender,
        tokenIn: input.tokenIn,
        amountIn: input.amountIn,
        calldata,
        quoteBlock: split.quoteBlock,
        validUntil: tradeInfo.validUntil,
      });
    } catch (error) {
      if (error instanceof EmpxError
        && error.code === ERROR_CODES.SPLIT_SIMULATION_FAILED) {
        simulationFailures.push({
          candidateIndex,
          message: error.message,
          ...error.context,
        });
        continue;
      }
      const commonValidationFailure = error instanceof EmpxError && (
        error.code === ERROR_CODES.SPLIT_VALIDATION_REQUIRED
        || error.code === ERROR_CODES.SPLIT_STALE
      );
      if (routing === "auto" && commonValidationFailure) {
        return asSingle(await context.singleFallback(split));
      }
      throw error;
    }

    if (!candidate.economics) {
      if (routing === "auto") {
        return asSingle(await context.singleFallback(split));
      }
      throw new EmpxError(
        ERROR_CODES.SPLIT_UNAVAILABLE,
        "Validated split is missing economic comparison metadata",
        false,
        { economicReason: "ECONOMICS_UNAVAILABLE" },
      );
    }

    const quoteGasCosts = context.quoteGasCosts ?? quoteSplitGasCosts;
    let validatedEconomics;
    try {
      const gasQuote = await quoteGasCosts({
        provider: context.provider,
        chainConfig: context.chainConfig,
        tokenOut: input.tokenOut,
        singleGasUnits: BigInt(candidate.economics.single.gasUnits),
        splitGasUnits: BigInt(validation.gasEstimate),
        blockTag: split.quoteBlock,
        maxSteps,
      });
      validatedEconomics = compareSplitEconomics({
        gasQuote,
        singleGrossOutput: BigInt(candidate.economics.single.grossOutput),
        singleMinimumOutput: BigInt(candidate.economics.single.minimumOutput),
        splitGrossOutput: BigInt(candidate.estimatedOut),
        splitMinimumOutput: BigInt(tradeInfo.amountOut),
        minSavingsBps: input.options?.minSavingsBps ?? 10,
      });
    } catch (error) {
      if (!(error instanceof SplitEconomicsError)) throw error;
      if (routing === "auto") {
        return asSingle(await context.singleFallback(split));
      }
      throw new EmpxError(
        ERROR_CODES.SPLIT_UNAVAILABLE,
        "Validated split gas economics could not be established safely",
        false,
        {
          economicReason: error.code,
          economicDetails: error.details,
        },
      );
    }
    if (!validatedEconomics.beneficial) {
      economicFailures.push({
        candidateIndex,
        netSavingsBps: validatedEconomics.netSavingsBps,
        netSingleMinimum: validatedEconomics.single.netMinimumOutput,
        netSplitMinimum: validatedEconomics.split.netMinimumOutput,
      });
      continue;
    }

    return {
      tradeInfo: {
        ...tradeInfo,
        gasEstimate: validation.gasEstimate,
      },
      calldata,
      swapType: "ERC20ToERC20",
      routing: "split",
      splits: resultLegs,
      splitSavingsBps: validatedEconomics.netSavingsBps,
      economics: validatedEconomics,
      validation,
      approvalTarget: multicallAddress,
      quoteBlock: split.quoteBlock,
    };
  }

  if (economicFailures.length > 0 && simulationFailures.length === 0) {
    if (routing === "auto") {
      return asSingle(await context.singleFallback(split));
    }
    throw new EmpxError(
      ERROR_CODES.SPLIT_NOT_BENEFICIAL,
      "No jointly validated split remained beneficial after actual gas estimation",
      false,
      {
        attempts: economicFailures.length,
        failures: economicFailures,
      },
    );
  }

  if (simulationFailures.length > 0) {
    if (routing === "auto") {
      return asSingle(await context.singleFallback(split));
    }
    const lastFailure = simulationFailures.at(-1) ?? {};
    throw new EmpxError(
      ERROR_CODES.SPLIT_SIMULATION_FAILED,
      "Every ranked split portfolio failed full-batch validation",
      false,
      {
        attempts: simulationFailures.length,
        failures: simulationFailures,
        economicFailures,
        revertReason: lastFailure.revertReason,
      },
    );
  }

  const firstSafetyFailure = safetyFailures[0];
  return fallbackOrThrow(
    routing,
    context,
    ERROR_CODES.SPLIT_UNAVAILABLE,
    "Split candidate failed route safety validation",
    {
      chainId: context.chainConfig.chainId,
      safetyCode: firstSafetyFailure?.code,
      safetyDetails: firstSafetyFailure?.details,
      attempts: safetyFailures.length,
    },
  );
}

export async function validatePreparedSplitSwap(
  prepared: SplitSwapResult,
  sender: string,
  context: ValidatePreparedSplitContext,
): Promise<SplitValidationResult> {
  assertSplitRoutingEnabled("validateSplitSwap");
  if (prepared.routing !== "split"
    || !prepared.splits?.length
    || !prepared.approvalTarget
    || prepared.quoteBlock === undefined) {
    throw new EmpxError(
      ERROR_CODES.SPLIT_VALIDATION_REQUIRED,
      "Only a complete prepared split result can be validated",
      false,
      {
        validation: "preparedResult",
        routing: prepared.routing,
        hasSplits: Boolean(prepared.splits?.length),
        approvalTarget: prepared.approvalTarget,
        quoteBlock: prepared.quoteBlock,
      },
    );
  }
  const tokenIn = prepared.splits[0].path[0];
  if (!tokenIn) {
    throw new EmpxError(
      ERROR_CODES.SPLIT_VALIDATION_REQUIRED,
      "Prepared split is missing its input token",
      false,
      { validation: "tokenIn" },
    );
  }
  if (prepared.calldata.to.toLowerCase() !== prepared.approvalTarget.toLowerCase()) {
    throw new EmpxError(
      ERROR_CODES.SPLIT_VALIDATION_REQUIRED,
      "Prepared split approval target does not match its calldata target",
      false,
      {
        validation: "target",
        approvalTarget: prepared.approvalTarget,
        calldataTarget: prepared.calldata.to,
      },
    );
  }
  const validate = context.validateSplit ?? validateSplitExecution;
  return validate({
    provider: context.provider,
    chainConfig: context.chainConfig,
    sender,
    tokenIn,
    amountIn: prepared.tradeInfo.amountIn,
    calldata: prepared.calldata,
    quoteBlock: prepared.quoteBlock,
    validUntil: prepared.tradeInfo.validUntil,
  });
}
