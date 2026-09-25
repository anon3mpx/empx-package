import type { Provider } from "ethers";
import type { ChainConfig, PathResult } from "../types.js";
import { applyProtocolFee } from "./fees.js";
import { findBestPath } from "./pathfinder.js";
import {
  compareSplitEconomics,
  quoteSplitGasCosts,
  SplitEconomicsError,
  type SplitEconomicsMetadata,
} from "./splitEconomics.js";
import {
  createBatchedSplitRouteReader,
  createOnchainSplitRouteReader,
  enumerateSplitRoutes,
  quoteSplitRouteAtAmount,
  type SplitRouteCandidate,
  type SplitRouteDiagnostics,
  type SplitRouteEnumerationResult,
  type SplitRouteEnumeratorOptions,
  type SplitRouteReader,
} from "./splitRouteEnumerator.js";
import {
  SplitSafetyError,
  validateSplitPortfolio,
  validateSplitRoute,
} from "./splitSafety.js";
import { assertSplitRoutingEnabled } from "./splitFeature.js";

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
  /** Estimated native gas cost in wei. Prefer economics for full unit metadata. */
  gasEstimateWei: string;
  /** Gas-correct gross/minimum/net comparison. */
  economics: SplitEconomicsMetadata;
  legs: SplitLeg[];
  routeIds: string[];
}

export interface SplitResult {
  routing: "single" | "split";
  estimatedOut: string;
  legs: SplitLeg[];
  splitSavingsBps: number;
  /** Estimated native gas cost in wei. Zero when safe conversion is unavailable. */
  gasEstimateWei: string;
  candidatesEvaluated: number;
  /** Ranked independently quoted portfolios for later full-batch simulation. */
  rankedPortfolios?: SplitPortfolio[];
  quoteBlock?: number;
  /** Diagnostics from route discovery at quoteBlock. */
  routeDiagnostics?: SplitRouteDiagnostics;
  /** Which full-size quote established the single-route comparison baseline. */
  singleBaselineSource?: "findBestPath" | "enumerated-route";
  /** Human-readable discovery failure retained when safe single fallback succeeds. */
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
  /** "best-effort" may return a valid preview even when it is not beneficial. */
  selectionPolicy?: "beneficial" | "best-effort";
  /** @deprecated Unsafe fixed-wei heuristics are ignored; use perLegGasUnits. */
  perLegGasWei?: bigint;
  /** @deprecated Unsafe fixed-wei heuristics are ignored; use multicallOverheadGasUnits. */
  multicallOverheadWei?: bigint;
  /** Conservative gas units for one underlying swap leg. Default: 150000. */
  perLegGasUnits?: bigint;
  /** Conservative gas units added by the multicall wrapper. Default: 50000. */
  multicallOverheadGasUnits?: bigint;
  /** Used to compare executable minimums after gas. Default: 200 bps. */
  slippageBps?: number;
  /** @deprecated Use maxAdapterQueries and maxAllocationQueries. */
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

export interface SplitSolverDependencies {
  reader?: SplitRouteReader;
  enumerateRoutes?: typeof enumerateSplitRoutes;
  quoteRoute?: typeof quoteSplitRouteAtAmount;
  quoteGasCosts?: typeof quoteSplitGasCosts;
}

const DEFAULT_PER_LEG_GAS_UNITS = 150_000n;
const DEFAULT_MULTICALL_GAS_UNITS = 50_000n;

// Retained as stable low-level exports for backwards compatibility. The new
// solver generates a broader deterministic grid and refines top portfolios.
const ALLOCATIONS_2: number[][] = [
  [5000, 5000],
  [6000, 4000],
  [7000, 3000],
  [4000, 6000],
  [8000, 2000],
];
const ALLOCATIONS_3: number[][] = [
  [4000, 3500, 2500],
  [5000, 3000, 2000],
  [3334, 3333, 3333],
];
const ALLOCATIONS_4: number[][] = [
  [3000, 3000, 2000, 2000],
  [4000, 2500, 2000, 1500],
];
const EQUAL_THIRDS: number[] = [3334, 3333, 3333];

function candidatesUpTo(maxSplits: number): number[][] {
  const out: number[][] = [];
  if (maxSplits >= 2) out.push(...ALLOCATIONS_2);
  if (maxSplits >= 3) out.push(...ALLOCATIONS_3);
  if (maxSplits >= 4) out.push(...ALLOCATIONS_4);
  return out;
}

function divideByBps(amount: bigint, sharesBps: number[]): bigint[] {
  let remaining = amount;
  return sharesBps.map((share, index) => {
    if (index === sharesBps.length - 1) return remaining;
    const leg = amount * BigInt(share) / BigInt(10_000);
    remaining -= leg;
    return leg;
  });
}

function bpsImprovement(splitOut: bigint, singleOut: bigint): number {
  if (singleOut === BigInt(0)) return 0;
  return Number((splitOut - singleOut) * BigInt(10_000) / singleOut);
}

function combinations<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  const walk = (start: number, selected: T[]) => {
    if (selected.length === size) {
      result.push([...selected]);
      return;
    }
    for (let index = start; index <= values.length - (size - selected.length); index++) {
      selected.push(values[index]);
      walk(index + 1, selected);
      selected.pop();
    }
  };
  walk(0, []);
  return result;
}

function allocationGrid(
  parts: number,
  stepBps: number,
  minShareBps: number,
): number[][] {
  const result: number[][] = [];
  const firstGridShare = Math.ceil(minShareBps / stepBps) * stepBps;
  const walk = (remaining: number, selected: number[]) => {
    const slots = parts - selected.length;
    if (slots === 1) {
      if (remaining >= minShareBps && remaining % stepBps === 0) {
        result.push([...selected, remaining]);
      }
      return;
    }
    const maximum = remaining - minShareBps * (slots - 1);
    for (let share = firstGridShare; share <= maximum; share += stepBps) {
      selected.push(share);
      walk(remaining - share, selected);
      selected.pop();
    }
  };
  walk(10_000, []);
  return result;
}

function refinementGrid(shares: number[], minShareBps: number): number[][] {
  const result = new Map<string, number[]>();
  result.set(shares.join("/"), shares);
  for (let from = 0; from < shares.length; from++) {
    for (let to = 0; to < shares.length; to++) {
      if (from === to || shares[from] - 100 < minShareBps) continue;
      const next = [...shares];
      next[from] -= 100;
      next[to] += 100;
      result.set(next.join("/"), next);
    }
  }
  return [...result.values()];
}

function portfolioId(routes: SplitRouteCandidate[], shares: number[]): string {
  return routes.map((route, index) => `${route.routeId}@${shares[index]}`).join("+");
}

function sortPortfolios(left: SplitPortfolio, right: SplitPortfolio): number {
  const outputOrder = BigInt(right.economics.split.netMinimumOutput)
    - BigInt(left.economics.split.netMinimumOutput);
  if (outputOrder !== BigInt(0)) return outputOrder > BigInt(0) ? 1 : -1;
  return left.portfolioId.localeCompare(right.portfolioId);
}

function safeRouteCandidates(
  enumeration: SplitRouteEnumerationResult,
  tokenIn: string,
  tokenOut: string,
  amountIn: bigint,
  limit: number,
): SplitRouteCandidate[] {
  const unique = new Map<string, SplitRouteCandidate>();
  for (const route of enumeration.routes) {
    try {
      const validated = validateSplitRoute(
        {
          amountIn,
          expectedOut: route.expectedOut,
          amounts: route.amounts,
          path: route.path,
          adapters: route.adapters,
        },
        tokenIn,
        tokenOut,
      );
      if (validated.routeId !== route.routeId) continue;
      unique.set(route.routeId, route);
    } catch (error) {
      if (!(error instanceof SplitSafetyError)) throw error;
    }
  }
  return [...unique.values()].slice(0, limit);
}

/** Throws `SPLIT_UNAVAILABLE`. @deprecated Split routing is disabled in this SDK release and will be replaced by a new split design. */
export async function findBestSplitRouting(
  provider: Provider,
  chainConfig: ChainConfig,
  amountIn: bigint,
  tokenIn: string,
  tokenOut: string,
  maxSteps = 3,
  options: SplitSolverOptions = {},
  dependencies: SplitSolverDependencies = {},
): Promise<SplitResult> {
  assertSplitRoutingEnabled("findBestSplitRouting");
  const maxSplits = Math.max(2, Math.min(4, options.maxSplits ?? 3));
  const minSavingsBps = options.minSavingsBps ?? 10;
  const bestEffort = options.selectionPolicy === "best-effort";
  const minLegShareBps = options.minLegShareBps ?? 1000;
  const maxRouteCandidates = options.maxRouteCandidates ?? 4;
  const maxRankedPortfolios = options.maxRankedPortfolios ?? 8;
  const maxAllocationQueries = options.maxAllocationQueries ?? 40;
  const perLegGasUnits = options.perLegGasUnits ?? DEFAULT_PER_LEG_GAS_UNITS;
  const multicallOverheadGasUnits = options.multicallOverheadGasUnits
    ?? DEFAULT_MULTICALL_GAS_UNITS;
  const slippageBps = options.slippageBps ?? 200;
  const feeBps = BigInt(options.feeBps ?? 0);
  if (feeBps < BigInt(0) || feeBps >= BigInt(10_000)) {
    throw new Error(`splitSolver: feeBps must be between 0 and 9999, got ${feeBps}`);
  }
  if (amountIn <= BigInt(0)) {
    throw new Error("splitSolver: amountIn must be greater than zero");
  }
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) {
    throw new Error(`splitSolver: slippageBps must be between 0 and 10000, got ${slippageBps}`);
  }
  if (perLegGasUnits <= 0n || multicallOverheadGasUnits <= 0n) {
    throw new Error("splitSolver: split gas-unit estimates must be greater than zero");
  }

  const toQuoteAmount = (grossAmount: bigint): bigint =>
    feeBps === BigInt(0) ? grossAmount : applyProtocolFee(grossAmount, feeBps);
  const singleQuoteAmount = toQuoteAmount(amountIn);
  if (singleQuoteAmount <= BigInt(0)) {
    throw new Error("splitSolver: amountIn is too small after protocol fee deduction");
  }

  const customPipeline = dependencies.enumerateRoutes && dependencies.quoteRoute;
  const reader = createBatchedSplitRouteReader(dependencies.reader
    ?? (customPipeline
      ? ({} as SplitRouteReader)
      : createOnchainSplitRouteReader(provider, chainConfig)));
  const enumerateRoutes = dependencies.enumerateRoutes ?? enumerateSplitRoutes;
  const quoteRoute = dependencies.quoteRoute ?? quoteSplitRouteAtAmount;
  const defaultAdapterQueries = chainConfig.SPLIT_ADAPTERS === undefined
    ? 256
    : chainConfig.SPLIT_BRIDGE_TOKENS === undefined
      ? Math.min(48, chainConfig.SPLIT_ADAPTERS.length * 8)
      : Math.min(64, chainConfig.SPLIT_ADAPTERS.length * 10);
  const maxConcurrentQueries = options.maxConcurrentQueries
    ?? chainConfig.SPLIT_MAX_CONCURRENT_QUERIES
    ?? 4;
  let pinnedBlock: number | undefined;
  if (typeof reader.getBlockNumber === "function") {
    try {
      pinnedBlock = await reader.getBlockNumber();
    } catch {
      pinnedBlock = undefined;
    }
  }
  let singlePath: PathResult | undefined;
  let singlePathError: unknown;
  let singleBaselineSource: SplitResult["singleBaselineSource"];
  let singleBaselineRoute: SplitRouteCandidate | undefined;
  let baselineAttempted = false;
  const quoteSinglePath = async (blockTag?: number): Promise<void> => {
    baselineAttempted = true;
    try {
      singlePath = await findBestPath(
        provider,
        chainConfig,
        singleQuoteAmount,
        tokenIn,
        tokenOut,
        maxSteps,
        blockTag,
      );
      singleBaselineSource = "findBestPath";
    } catch (error) {
      singlePathError = error;
    }
  };
  if (pinnedBlock !== undefined) {
    await quoteSinglePath(pinnedBlock);
  }
  const enumeratorOptions: SplitRouteEnumeratorOptions = {
    reader,
    blockNumber: pinnedBlock,
    maxConcurrentQueries,
    maxAdapterQueries: options.maxAdapterQueries
      ?? options.maxQueryBudget
      ?? defaultAdapterQueries,
    topAdaptersPerHop: options.topAdaptersPerHop,
    maxRoutes: maxRouteCandidates,
  };

  let enumeration: SplitRouteEnumerationResult | undefined;
  let routeEnumerationError: string | undefined;
  try {
    enumeration = await enumerateRoutes(
      provider,
      chainConfig,
      singleQuoteAmount,
      tokenIn,
      tokenOut,
      maxSteps,
      enumeratorOptions,
    );
  } catch (error) {
    // Registry discovery is optional for the existing single-route baseline.
    enumeration = undefined;
    routeEnumerationError = error instanceof Error ? error.message : String(error);
  }

  if (!singlePath && !baselineAttempted) {
    await quoteSinglePath(enumeration?.blockNumber);
  }
  const routes = enumeration
    ? safeRouteCandidates(
      enumeration,
      tokenIn,
      tokenOut,
      singleQuoteAmount,
      maxRouteCandidates,
    )
    : [];
  if (!singlePath && routes.length > 0) {
    singleBaselineRoute = routes[0];
    singlePath = {
      amounts: [...singleBaselineRoute.amounts],
      path: [...singleBaselineRoute.path],
      adapters: [...singleBaselineRoute.adapters],
      gasEstimate: "0",
    };
    singleBaselineSource = "enumerated-route";
  }
  if (!singlePath) {
    if (singlePathError !== undefined) throw singlePathError;
    throw new Error("splitSolver: no safe full-size route baseline is available");
  }
  const resolvedSinglePath = singlePath;
  const singleOut = BigInt(resolvedSinglePath.amounts.at(-1) ?? "0");
  const singleMinimumOut = singleOut * BigInt(10_000 - slippageBps) / 10_000n;
  const singleResult: SplitResult = {
    routing: "single",
    estimatedOut: singleOut.toString(),
    legs: [{
      shareBps: 10_000,
      amountIn: amountIn.toString(),
      expectedOut: singleOut.toString(),
      path: resolvedSinglePath,
      routeId: singleBaselineRoute?.routeId,
      sourceIds: singleBaselineRoute?.sourceIds,
    }],
    splitSavingsBps: 0,
    gasEstimateWei: "0",
    candidatesEvaluated: 1,
    quoteBlock: enumeration?.blockNumber ?? pinnedBlock,
    routeDiagnostics: enumeration?.diagnostics,
    singleBaselineSource,
    routeEnumerationError,
  };
  if (!enumeration) {
    singleResult.selectionReason = "ROUTE_ENUMERATION_UNAVAILABLE";
    return singleResult;
  }

  if (routes.length < 2) {
    singleResult.selectionReason = "NO_DISTINCT_ROUTES";
    return singleResult;
  }

  let allocationQueries = 0;
  let candidatesEvaluated = 1;
  const maxAllocationConcurrency = Math.max(1, maxConcurrentQueries);
  let activeAllocationQueries = 0;
  const allocationQueue: Array<() => void> = [];
  const scheduleAllocationQuery = <T>(task: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const run = () => {
        activeAllocationQueries++;
        task().then(resolve, reject).finally(() => {
          activeAllocationQueries--;
          allocationQueue.shift()?.();
        });
      };
      if (activeAllocationQueries < maxAllocationConcurrency) run();
      else allocationQueue.push(run);
    });
  const quoteCache = new Map<string, Promise<PathResult | null>>();
  const quote = (route: SplitRouteCandidate, quoteAmount: bigint) => {
    const key = `${route.routeId}|${quoteAmount}`;
    const cached = quoteCache.get(key);
    if (cached) return cached;
    if (allocationQueries >= maxAllocationQueries) return Promise.resolve(null);
    allocationQueries++;
    const pending = scheduleAllocationQuery(() => quoteRoute(
        reader,
        route,
        quoteAmount,
        enumeration!.blockNumber,
      ))
      .catch(() => null);
    quoteCache.set(key, pending);
    return pending;
  };

  const portfolios = new Map<string, SplitPortfolio>();
  const quoteGasCosts = dependencies.quoteGasCosts ?? quoteSplitGasCosts;
  const gasQuoteCache = new Map<number, ReturnType<typeof quoteGasCosts>>();
  let economicsUnavailable = false;
  let netLosingPortfolio = false;
  const gasQuoteFor = (splitCount: number) => {
    const cached = gasQuoteCache.get(splitCount);
    if (cached) return cached;
    const splitGasUnits = multicallOverheadGasUnits
      + perLegGasUnits * BigInt(splitCount);
    const pending = quoteGasCosts({
      provider,
      chainConfig,
      tokenOut,
      singleGasUnits: BigInt(resolvedSinglePath.gasEstimate || "0"),
      splitGasUnits,
      blockTag: enumeration!.blockNumber,
      maxSteps,
    });
    gasQuoteCache.set(splitCount, pending);
    return pending;
  };
  const evaluate = async (
    selectedRoutes: SplitRouteCandidate[],
    sharesBps: number[],
  ): Promise<SplitPortfolio | null> => {
    candidatesEvaluated++;
    const grossAmounts = divideByBps(amountIn, sharesBps);
    const quoteAmounts = grossAmounts.map(toQuoteAmount);
    if (quoteAmounts.some((amount) => amount <= BigInt(0))) return null;
    const paths = await Promise.all(selectedRoutes.map((route, index) =>
      quote(route, quoteAmounts[index])));
    if (paths.some((path) => path === null)) return null;

    const legs: SplitLeg[] = selectedRoutes.map((route, index) => {
      const path = paths[index] as PathResult;
      return {
        shareBps: sharesBps[index],
        amountIn: grossAmounts[index].toString(),
        expectedOut: path.amounts.at(-1) ?? "0",
        path,
        routeId: route.routeId,
        sourceIds: route.sourceIds,
      };
    });
    try {
      validateSplitPortfolio({
        requestedAmountIn: amountIn,
        tokenIn,
        tokenOut,
        legs: legs.map((leg) => ({
          amountIn: leg.amountIn,
          expectedOut: leg.expectedOut,
          amounts: leg.path.amounts,
          path: leg.path.path,
          adapters: leg.path.adapters,
        })),
      });
    } catch (error) {
      if (error instanceof SplitSafetyError) return null;
      throw error;
    }

    const estimatedOut = legs.reduce(
      (sum, leg) => sum + BigInt(leg.expectedOut),
      BigInt(0),
    );
    if (!bestEffort && estimatedOut <= singleOut) return null;
    const grossSavingsBps = bpsImprovement(estimatedOut, singleOut);
    if (!bestEffort && grossSavingsBps < minSavingsBps) return null;
    const splitMinimumOut = legs.reduce(
      (sum, leg) => sum
        + BigInt(leg.expectedOut) * BigInt(10_000 - slippageBps) / 10_000n,
      0n,
    );
    let economics: SplitEconomicsMetadata;
    try {
      economics = compareSplitEconomics({
        gasQuote: await gasQuoteFor(legs.length),
        singleGrossOutput: singleOut,
        singleMinimumOutput: singleMinimumOut,
        splitGrossOutput: estimatedOut,
        splitMinimumOutput: splitMinimumOut,
        minSavingsBps,
      });
    } catch (error) {
      if (!(error instanceof SplitEconomicsError)) throw error;
      economicsUnavailable = true;
      return null;
    }
    if (!economics.beneficial) {
      netLosingPortfolio = true;
      if (!bestEffort) return null;
    }
    const id = portfolioId(selectedRoutes, sharesBps);
    const portfolio: SplitPortfolio = {
      portfolioId: id,
      estimatedOut: estimatedOut.toString(),
      splitSavingsBps: economics.netSavingsBps,
      gasEstimateWei: economics.split.gasCostWei,
      economics,
      legs,
      routeIds: selectedRoutes.map((route) => route.routeId),
    };
    portfolios.set(id, portfolio);
    return portfolio;
  };

  // A three-way search is deliberately limited to the three strongest safe
  // routes. This keeps the shared 10% quote curves and both refinement passes
  // within the default allocation-query ceiling.
  const optimizationRoutes = maxSplits >= 3 ? routes.slice(0, 3) : routes;
  const coarseEvaluations: Array<Promise<SplitPortfolio | null>> = [];
  for (const routeSet of combinations(optimizationRoutes, 2)) {
    for (const shares of allocationGrid(2, 1_000, minLegShareBps)) {
      coarseEvaluations.push(evaluate(routeSet, shares));
    }
  }
  if (maxSplits >= 3 && optimizationRoutes.length >= 3) {
    const threeLegAllocations = allocationGrid(3, 1_000, minLegShareBps);
    if (EQUAL_THIRDS.every((share) => share >= minLegShareBps)) {
      threeLegAllocations.push(EQUAL_THIRDS);
    }
    for (const routeSet of combinations(optimizationRoutes, 3)) {
      for (const shares of threeLegAllocations) {
        coarseEvaluations.push(evaluate(routeSet, shares));
      }
    }
  }
  await Promise.all(coarseEvaluations);

  const coarsePortfolios = [...portfolios.values()];
  const routeMap = new Map(optimizationRoutes.map((route) => [route.routeId, route]));
  const refinementEvaluations: Array<Promise<SplitPortfolio | null>> = [];
  for (const splitCount of [2, 3]) {
    if (splitCount > maxSplits) continue;
    const coarseBest = coarsePortfolios
      .filter((portfolio) => portfolio.legs.length === splitCount)
      .sort(sortPortfolios)[0];
    if (!coarseBest) continue;
    const selectedRoutes = coarseBest.routeIds.map((routeId) => routeMap.get(routeId));
    if (selectedRoutes.some((route) => route === undefined)) continue;
    const coarseShares = coarseBest.legs.map((leg) => leg.shareBps);
    for (const shares of refinementGrid(coarseShares, minLegShareBps)) {
      if (shares.every((share, index) => share === coarseShares[index])) continue;
      refinementEvaluations.push(evaluate(
        selectedRoutes as SplitRouteCandidate[],
        shares,
      ));
    }
  }
  await Promise.all(refinementEvaluations);

  const ranked = [...portfolios.values()]
    .sort(sortPortfolios)
    .slice(0, maxRankedPortfolios);
  if (ranked.length === 0) {
    singleResult.candidatesEvaluated = candidatesEvaluated;
    singleResult.selectionReason = economicsUnavailable
      ? "ECONOMICS_UNAVAILABLE"
      : netLosingPortfolio
        ? "SPLIT_NOT_BENEFICIAL_AFTER_GAS"
        : "SPLIT_NOT_BENEFICIAL";
    return singleResult;
  }
  const best = ranked[0];
  return {
    routing: "split",
    estimatedOut: best.estimatedOut,
    legs: best.legs,
    splitSavingsBps: best.splitSavingsBps,
    gasEstimateWei: best.gasEstimateWei,
    candidatesEvaluated,
    rankedPortfolios: ranked,
    quoteBlock: enumeration.blockNumber,
    routeDiagnostics: enumeration.diagnostics,
    singleBaselineSource,
    routeEnumerationError,
    economics: best.economics,
  };
}

export const _internals = {
  divideByBps,
  bpsImprovement,
  candidatesUpTo,
  allocationGrid,
  refinementGrid,
  ALLOCATIONS_2,
  ALLOCATIONS_3,
  ALLOCATIONS_4,
};
