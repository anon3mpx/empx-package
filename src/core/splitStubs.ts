// ─── Split Routing (Disabled, Deprecated Compatibility Stubs) ─────────────────
// Split routing is disabled SDK-wide. These thin stubs preserve public API and
// TypeScript type compatibility: "auto"/"single" degrade to the single router,
// while explicit split discovery, calldata, economics, and validation entry
// points throw or reject with ERROR_CODES.SPLIT_UNAVAILABLE.

import type { Provider } from "ethers";
import {
  ERROR_CODES,
  type CalldataResult,
  type ChainConfig,
  type PathResult,
  type RouteEconomicsMetadata,
  type SplitEconomicsMetadata,
  type SplitQuoteResult,
  type SplitRoutingMode,
  type SplitSwapOptions,
  type SplitSwapResult,
  type SplitValidationResult,
  type SwapResult,
  type TradeInfo,
} from "../types.js";
import { EmpxError } from "./errors.js";

export const SPLIT_ROUTING_DISABLED_MESSAGE =
  "Split routing is disabled in this SDK release";

export function splitDisabledError(entryPoint: string): EmpxError {
  return new EmpxError(
    ERROR_CODES.SPLIT_UNAVAILABLE,
    `${SPLIT_ROUTING_DISABLED_MESSAGE} (${entryPoint})`,
    false,
    { splitRoutingEnabled: false, entryPoint },
  );
}

export function assertSplitRoutingMode(routing: SplitRoutingMode | undefined, entryPoint: string): void {
  const mode = routing ?? "auto";
  if (mode === "split") throw splitDisabledError(entryPoint);
  if (mode !== "auto" && mode !== "single") {
    throw new EmpxError(
      ERROR_CODES.INVALID_INPUT,
      `routing must be "auto", "single", or "split", got: ${String(mode)}`,
      false,
      { routing: mode },
    );
  }
}

export function toSingleSplitQuote(result: SwapResult): SplitQuoteResult {
  return {
    routing: "single",
    tradeInfo: result.tradeInfo,
    approvalTarget: result.calldata.to,
    approvalRequired: result.swapType === "ERC20ToERC20" || result.swapType === "ERC20ToNative",
    quotedAt: result.tradeInfo.timestamp,
    validUntil: result.tradeInfo.validUntil,
    executable: false,
    validationStatus: "not_validated",
  };
}

// ─── Solver Types & Stub ──────────────────────────────────────────────────────

export interface SplitLeg {
  shareBps: number;
  amountIn: string;
  expectedOut: string;
  path: PathResult;
  routeId?: string;
  sourceIds?: string[];
}

export interface SplitPortfolio {
  portfolioId: string;
  estimatedOut: string;
  splitSavingsBps: number;
  gasEstimateWei: string;
  economics: SplitEconomicsMetadata;
  legs: SplitLeg[];
  routeIds: string[];
}

export interface SplitResult {
  routing: "single" | "split";
  estimatedOut: string;
  legs: SplitLeg[];
  splitSavingsBps: number;
  gasEstimateWei: string;
  candidatesEvaluated: number;
  rankedPortfolios?: SplitPortfolio[];
  quoteBlock?: number;
  singleBaselineSource?: "findBestPath" | "enumerated-route";
  routeEnumerationError?: string;
  economics?: SplitEconomicsMetadata;
  selectionReason?:
    | "ROUTE_ENUMERATION_UNAVAILABLE"
    | "NO_DISTINCT_ROUTES"
    | "SPLIT_NOT_BENEFICIAL"
    | "SPLIT_NOT_BENEFICIAL_AFTER_GAS"
    | "ECONOMICS_UNAVAILABLE";
}

export interface SplitSolverOptions {
  maxSplits?: number;
  minSavingsBps?: number;
  selectionPolicy?: "beneficial" | "best-effort";
  perLegGasWei?: bigint;
  multicallOverheadWei?: bigint;
  perLegGasUnits?: bigint;
  multicallOverheadGasUnits?: bigint;
  slippageBps?: number;
  maxQueryBudget?: number;
  maxAdapterQueries?: number;
  maxAllocationQueries?: number;
  maxRouteCandidates?: number;
  maxRankedPortfolios?: number;
  minLegShareBps?: number;
  topAdaptersPerHop?: number;
  maxConcurrentQueries?: number;
  feeBps?: string | number | bigint;
}

/** @deprecated Split routing is disabled in this SDK release. */
export async function findBestSplitRouting(
  _provider: Provider,
  _chainConfig: ChainConfig,
  _amountIn: string | bigint,
  _tokenIn: string,
  _tokenOut: string,
  _maxSteps = 3,
  _options: SplitSolverOptions = {},
): Promise<SplitResult> {
  throw splitDisabledError("findBestSplitRouting");
}

// ─── Economics Types & Stubs ──────────────────────────────────────────────────

export type { RouteEconomicsMetadata, SplitEconomicsMetadata };

export const SPLIT_ECONOMICS_ERROR_CODES = {
  INVALID_INPUT: "INVALID_ECONOMICS_INPUT",
  GAS_PRICE_UNAVAILABLE: "GAS_PRICE_UNAVAILABLE",
  GAS_CONVERSION_UNAVAILABLE: "GAS_CONVERSION_UNAVAILABLE",
} as const;

export type SplitEconomicsErrorCode =
  (typeof SPLIT_ECONOMICS_ERROR_CODES)[keyof typeof SPLIT_ECONOMICS_ERROR_CODES];

export class SplitEconomicsError extends Error {
  constructor(
    public readonly code: SplitEconomicsErrorCode,
    message: string,
    public readonly details: Record<string, unknown> = {},
    public readonly originalError?: unknown,
  ) {
    super(message);
    this.name = "SplitEconomicsError";
  }
}

export interface SplitGasCostQuoteInput {
  provider: Provider;
  chainConfig: ChainConfig;
  tokenOut: string;
  singleGasUnits: bigint;
  splitGasUnits: bigint;
  blockTag?: number;
  maxSteps?: number;
}

export interface SplitGasCostQuote {
  gasPriceWei: string;
  singleGasUnits: string;
  splitGasUnits: string;
  singleGasCostWei: string;
  splitGasCostWei: string;
  singleGasCostTokenOut: string;
  splitGasCostTokenOut: string;
}

export type QuoteNativeCostInTokenOut = (
  amountWei: bigint,
  tokenOut: string,
  blockTag?: number,
) => Promise<bigint>;

export interface SplitEconomicsDependencies {
  quoteNativeCostInTokenOut?: QuoteNativeCostInTokenOut;
}

export interface CompareSplitEconomicsInput {
  gasQuote: SplitGasCostQuote;
  singleGrossOutput: bigint;
  singleMinimumOutput: bigint;
  splitGrossOutput: bigint;
  splitMinimumOutput: bigint;
  minSavingsBps: number;
}

/** @deprecated Split routing is disabled in this SDK release. */
export async function quoteSplitGasCosts(
  _input: SplitGasCostQuoteInput,
  _dependencies: SplitEconomicsDependencies = {},
): Promise<SplitGasCostQuote> {
  throw splitDisabledError("quoteSplitGasCosts");
}

/** @deprecated Split routing is disabled in this SDK release. */
export function compareSplitEconomics(
  _input: CompareSplitEconomicsInput,
): SplitEconomicsMetadata {
  throw splitDisabledError("compareSplitEconomics");
}

// ─── Simulation Types & Stubs ─────────────────────────────────────────────────

export interface SplitSimulationInput {
  provider: Provider;
  chainConfig: ChainConfig;
  sender: string;
  tokenIn: string;
  amountIn: string | bigint;
  calldata: CalldataResult;
  quoteBlock: number;
  validUntil: number;
  maxBlockDrift?: number;
}

export interface SplitSimulationDependencies {
  now?: () => number;
  readBalance?: (provider: Provider, token: string, owner: string) => Promise<bigint>;
  readAllowance?: (provider: Provider, token: string, owner: string, spender: string) => Promise<bigint>;
}

export function extractSplitRevertReason(error: unknown): string {
  const rec = error && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
  const info = rec?.info && typeof rec.info === "object" ? (rec.info as Record<string, unknown>) : undefined;
  const infoErr = info?.error && typeof info.error === "object" ? (info.error as Record<string, unknown>) : undefined;
  const revert = rec?.revert && typeof rec.revert === "object" ? (rec.revert as Record<string, unknown>) : undefined;
  const candidates = [
    rec?.reason, rec?.shortMessage, revert?.reason, revert?.name,
    infoErr?.message, rec?.message,
    error instanceof Error ? error.message : undefined,
    typeof error === "string" ? error : undefined,
  ];
  return candidates.find((c): c is string => typeof c === "string" && c.length > 0)
    ?? "Unknown split simulation failure";
}

/** @deprecated Split routing is disabled in this SDK release. */
export async function validateSplitExecution(
  _input: SplitSimulationInput,
  _dependencies: SplitSimulationDependencies = {},
): Promise<SplitValidationResult> {
  throw splitDisabledError("validateSplitExecution");
}

// ─── Calldata Types & Stubs ───────────────────────────────────────────────────

export const SwapKind = {
  ERC20_TO_ERC20: 0,
  NATIVE_TO_ERC20: 1,
  ERC20_TO_NATIVE: 2,
} as const;
export type SwapKindValue = (typeof SwapKind)[keyof typeof SwapKind];

export interface SplitLegTrade {
  minAmountOut: string;
  path: string[];
  adapters: string[];
}

export interface BuildSplitCalldataInput {
  chainConfig: ChainConfig;
  recipient: string;
  feeBps: number | bigint | string;
  legs: Array<{
    amountIn: string | bigint;
    minAmountOut: string | bigint;
    path: string[];
    adapters: string[];
    kind: SwapKindValue;
  }>;
}

export interface SplitTradeInfoOptions {
  slippageBps?: number;
  affiliateFeeBps?: string | number | bigint;
  integratorId?: string;
}

export class SplitCalldataError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = "SplitCalldataError";
  }
}

export function pickSwapKind(isNativeIn: boolean, isNativeOut: boolean): SwapKindValue {
  if (isNativeIn && !isNativeOut) return SwapKind.NATIVE_TO_ERC20;
  if (!isNativeIn && isNativeOut) return SwapKind.ERC20_TO_NATIVE;
  return SwapKind.ERC20_TO_ERC20;
}

/** @deprecated Split routing is disabled in this SDK release. */
export function buildSplitMultiSwapCalldata(_input: BuildSplitCalldataInput): CalldataResult {
  throw splitDisabledError("buildSplitMultiSwapCalldata");
}

/** @deprecated Split routing is disabled in this SDK release. */
export function buildSplitMultiSwapWithIntegratorCalldata(
  _input: BuildSplitCalldataInput,
  _integratorId: string,
): CalldataResult {
  throw splitDisabledError("buildSplitMultiSwapWithIntegratorCalldata");
}

/** @deprecated Split routing is disabled in this SDK release. */
export function buildSplitAggregateTradeInfo(
  _split: SplitResult,
  _feeBps: string | number | bigint,
  _totalAmountIn: string | bigint,
  _sdkVersion: string,
  _quoteTtlMs = 60_000,
  _options: SplitTradeInfoOptions = {},
): TradeInfo {
  throw splitDisabledError("buildSplitAggregateTradeInfo");
}
