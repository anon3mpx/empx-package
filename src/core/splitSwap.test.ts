// ─── splitSwap orchestrator — unit tests ─────────────────────────────────────
//
// Self-contained. Run with:
//   npx tsx src/core/splitSwap.test.ts


import { ethers, type Provider } from "ethers";
import type { ChainConfig, SwapResult } from "../types.js";
import {
  ARBITRUM_SPLIT_SWAP_FAILURE,
  ARBITRUM_SPLIT_SWAP_FAILURE_PATH,
} from "../tests/fixtures/arbitrumSplitSwapFailure.js";
import { ERROR_CODES } from "../types.js";
import { EmpxError } from "./errors.js";
import { SplitCalldataError } from "./splitCalldata.js";
import type { SplitPortfolio, SplitResult } from "./splitSolver.js";
import { setSplitRoutingEnabledForTesting } from "./splitFeature.js";

// Split routing is disabled in releases; these tests cover the dormant
// implementation so it stays correct until it is re-enabled or replaced.
setSplitRoutingEnabledForTesting(true);

type Routing = "single" | "auto" | "split";
type Prepare = (
  input: {
    amountIn: string | bigint;
    tokenIn: string;
    tokenOut: string;
    recipient: string;
    options?: {
      routing?: Routing;
      maxSteps?: number;
      slippageBps?: number;
      maxSplits?: number;
      minSavingsBps?: number;
      sender?: string;
    };
  },
  context: {
    provider: Provider;
    chainConfig: ChainConfig;
    feeBps: bigint;
    affiliateFeeBps: string;
    sdkVersion: string;
    integratorId?: string;
    singleFallback: (solverResult?: SplitResult) => Promise<SwapResult>;
    findSplit: (...args: any[]) => Promise<SplitResult>;
    resolveVersion: (...args: any[]) => Promise<1 | 2>;
    validateSplit: (...args: any[]) => Promise<{
      valid: true;
      sender: string;
      target: string;
      gasEstimate: string;
      quoteBlock: number;
      validUntil: number;
      validatedAtBlock: number;
      validatedAt: number;
    }>;
    quoteGasCosts: (input: {
      singleGasUnits: bigint;
      splitGasUnits: bigint;
    }) => Promise<{
      gasPriceWei: string;
      singleGasUnits: string;
      splitGasUnits: string;
      singleGasCostWei: string;
      splitGasCostWei: string;
      singleGasCostTokenOut: string;
      splitGasCostTokenOut: string;
    }>;
  },
) => Promise<SwapResult & {
  routing: "single" | "split";
  splits?: Array<{ minAmountOut: string }>;
  splitSavingsBps?: number;
  approvalTarget?: string;
  economics?: {
    netSavingsBps: number;
    split: { gasUnits: string; netMinimumOutput: string };
  };
  validation?: {
    valid: true;
    sender: string;
    gasEstimate: string;
  };
}>;

type PrepareQuote = (
  input: Parameters<Prepare>[0],
  context: Parameters<Prepare>[1],
) => Promise<{
  routing: "single" | "split";
  tradeInfo: SwapResult["tradeInfo"];
  splits?: Array<{
    routeId?: string;
    sourceIds?: string[];
    minAmountOut: string;
  }>;
  splitSavingsBps?: number;
  approvalTarget: string;
  approvalRequired: boolean;
  quoteBlock?: number;
  quotedAt: number;
  validUntil: number;
  executable: false;
  validationStatus: "not_validated";
  calldata?: never;
}>;

type ValidatePrepared = (
  prepared: Awaited<ReturnType<Prepare>>,
  sender: string,
  context: {
    provider: Provider;
    chainConfig: ChainConfig;
    validateSplit?: (...args: any[]) => Promise<{
      valid: true;
      sender: string;
      target: string;
      gasEstimate: string;
      quoteBlock: number;
      validUntil: number;
      validatedAtBlock: number;
      validatedAt: number;
    }>;
  },
) => Promise<{ valid: true; sender: string; gasEstimate: string }>;

let testsRun = 0;
let testsPassed = 0;
const failures: string[] = [];

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  testsRun++;
  try {
    await fn();
    testsPassed++;
  } catch (err) {
    failures.push(
      `  ✗ ${name}\n      ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message}\n      expected: ${String(expected)}\n      actual:   ${String(actual)}`,
    );
  }
}

async function assertRejects(
  fn: () => Promise<unknown>,
  predicate: (error: unknown) => boolean,
  message: string,
): Promise<void> {
  try {
    await fn();
    throw new Error(`${message}: expected rejection`);
  } catch (error) {
    if (!predicate(error)) {
      throw error;
    }
  }
}

async function loadPrepare(): Promise<{
  prepare: Prepare;
  quote: PrepareQuote;
  validatePrepared: ValidatePrepared;
}> {
  try {
    const module = await import("./splitSwap.js");
    return {
      prepare: module.prepareSplitSwap as Prepare,
      quote: (module as unknown as { prepareSplitQuote: PrepareQuote }).prepareSplitQuote,
      validatePrepared: (module as unknown as {
        validatePreparedSplitSwap: ValidatePrepared;
      }).validatePreparedSplitSwap,
    };
  } catch (err) {
    throw new Error(
      `splitSwap module missing: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

const TOKEN_IN = ethers.getAddress(`0x${"01".repeat(20)}`);
const TOKEN_OUT = ethers.getAddress(`0x${"02".repeat(20)}`);
const ADAPTER_A = ethers.getAddress(`0x${"11".repeat(20)}`);
const ADAPTER_B = ethers.getAddress(`0x${"22".repeat(20)}`);
const RECIPIENT = ethers.getAddress(`0x${"ab".repeat(20)}`);
const MULTICALL = ethers.getAddress(`0x${"1c".repeat(20)}`);
const INTEGRATOR_ID = `0x${"cd".repeat(32)}`;

const CHAIN: ChainConfig = {
  chainId: 8453,
  name: "base-test",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrl: "stub",
  ROUTER_ADDRESS: ethers.getAddress(`0x${"33".repeat(20)}`),
  NATIVE_ADDRESS: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
  WRAPPED_NATIVE: ethers.getAddress(`0x${"42".repeat(20)}`),
  USD_STABLE: ethers.getAddress(`0x${"44".repeat(20)}`),
  USD_STABLE_DECIMALS: 6,
  STABLE_TOKENS: [],
  TRUSTED_TOKENS: [],
  ADAPTERS: [],
  nativeSwapFns: {
    fromNative: "swapNoSplitFromETH",
    toNative: "swapNoSplitToETH",
  },
  MULTICALL_ROUTER_ADDRESS: MULTICALL,
  SPLIT_EXECUTION_ENABLED: true,
  routerAbi: [],
};

const SINGLE_RESULT: SwapResult = {
  tradeInfo: {
    amountIn: "1000",
    amountOut: "900",
    fee: "28",
    affiliateFee: "0",
    totalFeeBps: "28",
    amounts: ["972", "900"],
    path: [TOKEN_IN, TOKEN_OUT],
    adapters: [ADAPTER_A],
    gasEstimate: "100000",
    quoteId: "single",
    timestamp: 1,
    validUntil: 2,
    sdkVersion: "2.4.0",
  },
  calldata: { to: CHAIN.ROUTER_ADDRESS, data: "0x12345678", value: "0" },
  swapType: "ERC20ToERC20",
};

const WINNING_SPLIT: SplitResult = {
  routing: "split",
  estimatedOut: "1050",
  legs: [
    {
      shareBps: 6000,
      amountIn: "600",
      expectedOut: "600",
      path: {
        amounts: ["583", "600"],
        path: [TOKEN_IN, TOKEN_OUT],
        adapters: [ADAPTER_A],
        gasEstimate: "100000",
      },
      routeId: "route-a",
      sourceIds: [`${ADAPTER_A.toLowerCase()}|${TOKEN_IN.toLowerCase()}:${TOKEN_OUT.toLowerCase()}`],
    },
    {
      shareBps: 4000,
      amountIn: "400",
      expectedOut: "450",
      path: {
        amounts: ["388", "450"],
        path: [TOKEN_IN, TOKEN_OUT],
        adapters: [ADAPTER_B],
        gasEstimate: "100000",
      },
      routeId: "route-b",
      sourceIds: [`${ADAPTER_B.toLowerCase()}|${TOKEN_IN.toLowerCase()}:${TOKEN_OUT.toLowerCase()}`],
    },
  ],
  splitSavingsBps: 1662,
  gasEstimateWei: "250000",
  candidatesEvaluated: 4,
  quoteBlock: 100,
  economics: {
    gasPriceWei: "1",
    single: {
      grossOutput: "900",
      minimumOutput: "891",
      gasUnits: "100000",
      gasCostWei: "1",
      gasCostTokenOut: "1",
      netMinimumOutput: "890",
    },
    split: {
      grossOutput: "1050",
      minimumOutput: "1039",
      gasUnits: "250000",
      gasCostWei: "1",
      gasCostTokenOut: "1",
      netMinimumOutput: "1038",
    },
    netSavingsBps: 1662,
    beneficial: true,
  },
};

const LOSING_SPLIT: SplitResult = {
  ...WINNING_SPLIT,
  routing: "single",
  legs: [WINNING_SPLIT.legs[0]],
  splitSavingsBps: 0,
};

const ECONOMICS_UNAVAILABLE_SPLIT: SplitResult = {
  ...LOSING_SPLIT,
  selectionReason: "ECONOMICS_UNAVAILABLE",
};

const ENUMERATION_UNAVAILABLE_SPLIT: SplitResult = {
  ...LOSING_SPLIT,
  selectionReason: "ROUTE_ENUMERATION_UNAVAILABLE",
  routeEnumerationError: "configured split adapter index 16 reverted",
};

const FIRST_PORTFOLIO: SplitPortfolio = {
  portfolioId: "first",
  estimatedOut: WINNING_SPLIT.estimatedOut,
  splitSavingsBps: WINNING_SPLIT.splitSavingsBps,
  gasEstimateWei: WINNING_SPLIT.gasEstimateWei,
  economics: WINNING_SPLIT.economics!,
  legs: WINNING_SPLIT.legs,
  routeIds: ["route-a", "route-b"],
};

const SECOND_PORTFOLIO: SplitPortfolio = {
  portfolioId: "second",
  estimatedOut: "1030",
  splitSavingsBps: 1400,
  gasEstimateWei: "250000",
  economics: {
    ...WINNING_SPLIT.economics!,
    split: {
      ...WINNING_SPLIT.economics!.split,
      grossOutput: "1030",
      minimumOutput: "1030",
      netMinimumOutput: "1029",
    },
    netSavingsBps: 1400,
  },
  legs: [
    {
      ...WINNING_SPLIT.legs[0],
      shareBps: 5000,
      amountIn: "500",
      expectedOut: "570",
      path: {
        ...WINNING_SPLIT.legs[0].path,
        amounts: ["486", "570"],
      },
    },
    {
      ...WINNING_SPLIT.legs[1],
      shareBps: 5000,
      amountIn: "500",
      expectedOut: "460",
      path: {
        ...WINNING_SPLIT.legs[1].path,
        amounts: ["486", "460"],
      },
    },
  ],
  routeIds: ["route-a", "route-b"],
};

const RANKED_SPLIT: SplitResult = {
  ...WINNING_SPLIT,
  rankedPortfolios: [FIRST_PORTFOLIO, SECOND_PORTFOLIO],
};

const capturedGrossInputs = ["379022", "331644", "236889"];
const capturedLegOutputs = [
  "203880770382994",
  "178395674085120",
  "127425481489372",
];
const CAPTURED_UNSAFE_SPLIT: SplitResult = {
  routing: "split",
  estimatedOut: ARBITRUM_SPLIT_SWAP_FAILURE.aggregateMinimumOut,
  legs: ARBITRUM_SPLIT_SWAP_FAILURE.sharesBps.map((shareBps, index) => ({
    shareBps,
    amountIn: capturedGrossInputs[index],
    expectedOut: capturedLegOutputs[index],
    path: {
      amounts: [
        capturedGrossInputs[index],
        capturedGrossInputs[index],
        capturedLegOutputs[index],
        capturedLegOutputs[index],
      ],
      path: [...ARBITRUM_SPLIT_SWAP_FAILURE_PATH],
      adapters: [...ARBITRUM_SPLIT_SWAP_FAILURE.adapterSequence],
      gasEstimate: "100000",
    },
  })),
  splitSavingsBps: 100,
  gasEstimateWei: "350000",
  candidatesEvaluated: 9,
};

function makeContext(overrides: Partial<{
  chainConfig: ChainConfig;
  integratorId: string;
  version: 1 | 2;
  solverResult: SplitResult;
  versionError: Error;
  validationError: EmpxError;
  validationSequence: Array<EmpxError | undefined>;
  validatedSingleGasCostTokenOut: bigint;
  validatedSplitGasCostTokenOut: bigint;
}> = {}) {
  let fallbackCalls = 0;
  let fallbackSolverResult: SplitResult | undefined;
  const validationInputs: unknown[] = [];
  const context = {
    provider: {} as Provider,
    chainConfig: overrides.chainConfig ?? CHAIN,
    feeBps: BigInt(28),
    affiliateFeeBps: "0",
    sdkVersion: "2.4.0",
    integratorId: overrides.integratorId,
    singleFallback: async (solverResult?: SplitResult) => {
      fallbackCalls++;
      fallbackSolverResult = solverResult;
      return SINGLE_RESULT;
    },
    findSplit: async () => overrides.solverResult ?? WINNING_SPLIT,
    resolveVersion: async () => {
      if (overrides.versionError) throw overrides.versionError;
      return overrides.version ?? 1;
    },
    validateSplit: async (input: {
      sender: string;
      calldata: { to: string };
      quoteBlock: number;
      validUntil: number;
    }) => {
      const validationIndex = validationInputs.length;
      validationInputs.push(input);
      const sequencedError = overrides.validationSequence?.[validationIndex];
      if (sequencedError) throw sequencedError;
      if (overrides.validationError) throw overrides.validationError;
      return {
        valid: true as const,
        sender: input.sender,
        target: input.calldata.to,
        gasEstimate: "240000",
        quoteBlock: input.quoteBlock,
        validUntil: input.validUntil,
        validatedAtBlock: input.quoteBlock + 1,
        validatedAt: 1_700_000_000_001,
      };
    },
    quoteGasCosts: async (input: {
      singleGasUnits: bigint;
      splitGasUnits: bigint;
    }) => {
      const singleCost = overrides.validatedSingleGasCostTokenOut ?? 1n;
      const splitCost = overrides.validatedSplitGasCostTokenOut ?? 1n;
      return {
        gasPriceWei: "1",
        singleGasUnits: input.singleGasUnits.toString(),
        splitGasUnits: input.splitGasUnits.toString(),
        singleGasCostWei: singleCost.toString(),
        splitGasCostWei: splitCost.toString(),
        singleGasCostTokenOut: singleCost.toString(),
        splitGasCostTokenOut: splitCost.toString(),
      };
    },
  };
  return {
    context,
    fallbackCalls: () => fallbackCalls,
    fallbackSolverResult: () => fallbackSolverResult,
    validationInputs: () => validationInputs,
  };
}

async function main(): Promise<void> {
  const { prepare, quote, validatePrepared } = await loadPrepare();
  const request = {
    amountIn: "1000",
    tokenIn: TOKEN_IN,
    tokenOut: TOKEN_OUT,
    recipient: RECIPIENT,
  };

  await test("quote-only split discovery exposes metadata without calldata", async () => {
    const fixture = makeContext();
    const result = await quote(
      {
        ...request,
        options: { routing: "auto", slippageBps: 100 },
      },
      fixture.context,
    );

    assertEqual(result.routing, "split", "routing");
    assertEqual(result.executable, false, "executable marker");
    assertEqual(result.validationStatus, "not_validated", "validation status");
    assertEqual(result.approvalTarget, MULTICALL, "approval target");
    assertEqual(result.approvalRequired, true, "approval required");
    assertEqual(result.quoteBlock, 100, "quote block");
    assertEqual(result.validUntil, result.tradeInfo.validUntil, "validity window");
    assertEqual(result.quotedAt, result.tradeInfo.timestamp, "quote timestamp");
    assertEqual(result.splits?.[0].routeId, "route-a", "route identity");
    assertEqual(result.splits?.[0].sourceIds?.length, 1, "source identities");
    assertEqual("calldata" in result, false, "quote result omits calldata");
    assertEqual(fixture.validationInputs().length, 0, "quote is not jointly validated");
  });

  await test("forced split preview requests best-effort solver selection", async () => {
    const fixture = makeContext();
    let selectionPolicy: string | undefined;
    (fixture.context as typeof fixture.context & {
      findSplit: (...args: any[]) => Promise<SplitResult>;
    }).findSplit = async (...args: any[]) => {
      selectionPolicy = args[6]?.selectionPolicy;
      return WINNING_SPLIT;
    };

    const result = await quote(
      { ...request, options: { routing: "split" } },
      fixture.context,
    );

    assertEqual(result.routing, "split", "forced preview routing");
    assertEqual(selectionPolicy, "best-effort", "solver selection policy");
  });

  await test("auto quote falls back when split discovery rejects", async () => {
    const fixture = makeContext();
    (fixture.context as typeof fixture.context & {
      findSplit: () => Promise<SplitResult>;
    }).findSplit = async () => {
      throw new Error("split RPC failed");
    };

    const result = await quote(
      { ...request, options: { routing: "auto" } },
      fixture.context,
    );

    assertEqual(result.routing, "single", "auto rejection fallback");
    assertEqual(fixture.fallbackCalls(), 1, "fallback calls");
  });

  await test("auto executable preparation falls back when split discovery rejects", async () => {
    const fixture = makeContext();
    (fixture.context as typeof fixture.context & {
      findSplit: () => Promise<SplitResult>;
    }).findSplit = async () => {
      throw new Error("split RPC failed");
    };

    const result = await prepare(
      {
        ...request,
        options: { routing: "auto", sender: RECIPIENT },
      },
      fixture.context,
    );

    assertEqual(result.routing, "single", "auto executable rejection fallback");
    assertEqual(fixture.fallbackCalls(), 1, "fallback calls");
  });

  await test("auto quote falls back when split discovery exceeds its search budget", async () => {
    const fixture = makeContext();
    (fixture.context as typeof fixture.context & {
      findSplit: () => Promise<SplitResult>;
    }).findSplit = async () => new Promise<SplitResult>((_resolve, reject) => {
      setTimeout(() => reject(new Error("late split failure")), 50);
    });

    const result = await quote(
      {
        ...request,
        options: { routing: "auto", splitSearchTimeoutMs: 5 } as any,
      },
      fixture.context,
    );

    assertEqual(result.routing, "single", "auto timeout fallback");
    assertEqual(fixture.fallbackCalls(), 1, "fallback calls");
  });

  await test("forced split preview reports an explicit search timeout", async () => {
    const fixture = makeContext();
    (fixture.context as typeof fixture.context & {
      findSplit: () => Promise<SplitResult>;
    }).findSplit = async () => new Promise<SplitResult>((_resolve, reject) => {
      setTimeout(() => reject(new Error("late split failure")), 50);
    });

    await assertRejects(
      () => quote(
        {
          ...request,
          options: { routing: "split", splitSearchTimeoutMs: 5 } as any,
        },
        fixture.context,
      ),
      (error) => error instanceof EmpxError
        && error.code === ERROR_CODES.SPLIT_UNAVAILABLE
        && error.context.reason === "SPLIT_SEARCH_TIMEOUT",
      "forced preview timeout",
    );
  });

  await test("prepared split can be revalidated immediately before submission", async () => {
    const fixture = makeContext();
    const prepared = await prepare(
      {
        ...request,
        options: { routing: "split", slippageBps: 0, sender: RECIPIENT },
      },
      fixture.context,
    );
    let validationInput: Record<string, unknown> | undefined;
    const result = await validatePrepared(prepared, RECIPIENT, {
      provider: {} as Provider,
      chainConfig: CHAIN,
      validateSplit: async (input: Record<string, unknown>) => {
        validationInput = input;
        return {
          valid: true,
          sender: RECIPIENT,
          target: MULTICALL,
          gasEstimate: "245000",
          quoteBlock: 100,
          validUntil: prepared.tradeInfo.validUntil,
          validatedAtBlock: 101,
          validatedAt: 1_700_000_000_002,
        };
      },
    });

    assertEqual(result.valid, true, "revalidation result");
    assertEqual(result.gasEstimate, "245000", "revalidated gas");
    assertEqual(validationInput?.sender, RECIPIENT, "revalidation sender");
    assertEqual(
      (validationInput?.calldata as { data: string }).data,
      prepared.calldata.data,
      "revalidation calldata",
    );
  });

  await test("auto falls back when deployment is absent", async () => {
    const chainConfig = { ...CHAIN, MULTICALL_ROUTER_ADDRESS: undefined };
    const fixture = makeContext({ chainConfig });
    const result = await prepare(
      { ...request, options: { routing: "auto" } },
      fixture.context,
    );
    assertEqual(result.routing, "single", "routing");
    assertEqual(fixture.fallbackCalls(), 1, "fallback calls");
  });

  await test("forced split rejects when deployment is absent", async () => {
    const chainConfig = { ...CHAIN, MULTICALL_ROUTER_ADDRESS: undefined };
    const fixture = makeContext({ chainConfig });
    await assertRejects(
      () => prepare(
        { ...request, options: { routing: "split" } },
        fixture.context,
      ),
      (error) => error instanceof EmpxError
        && error.code === ERROR_CODES.SPLIT_UNAVAILABLE,
      "split availability",
    );
  });

  await test("configured but unproven deployment cannot emit executable split calldata", async () => {
    const chainConfig = { ...CHAIN, SPLIT_EXECUTION_ENABLED: false };
    const fixture = makeContext({ chainConfig });
    const automatic = await prepare(
      {
        ...request,
        options: { routing: "auto", sender: RECIPIENT },
      },
      fixture.context,
    );
    assertEqual(automatic.routing, "single", "auto capability fallback");
    await assertRejects(
      () => prepare(
        {
          ...request,
          options: { routing: "split", sender: RECIPIENT },
        },
        fixture.context,
      ),
      (error) => error instanceof EmpxError
        && error.code === ERROR_CODES.SPLIT_UNAVAILABLE
        && error.context.splitExecutionEnabled === false,
      "executable capability gate",
    );
    await assertRejects(
      () => quote(
        { ...request, options: { routing: "split" } },
        fixture.context,
      ),
      (error) => error instanceof EmpxError
        && error.code === ERROR_CODES.SPLIT_UNAVAILABLE
        && error.context.splitExecutionEnabled === false,
      "quote capability gate",
    );
  });

  await test("auto native route falls back", async () => {
    const fixture = makeContext();
    const result = await prepare(
      {
        ...request,
        tokenIn: CHAIN.NATIVE_ADDRESS,
        options: { routing: "auto" },
      },
      fixture.context,
    );
    assertEqual(result.routing, "single", "routing");
  });

  await test("V1 affiliate router falls back", async () => {
    const fixture = makeContext({ integratorId: INTEGRATOR_ID, version: 1 });
    const result = await prepare(
      { ...request, options: { routing: "auto", sender: RECIPIENT } },
      fixture.context,
    );
    assertEqual(result.routing, "single", "routing");
  });

  await test("V2 affiliate router builds an integrator-aware split", async () => {
    const fixture = makeContext({ integratorId: INTEGRATOR_ID, version: 2 });
    const result = await prepare(
      {
        ...request,
        options: { routing: "auto", slippageBps: 100, sender: RECIPIENT },
      },
      fixture.context,
    );

    const selector = ethers.id(
      "multiSwapWithIntegrator((uint8,(uint256,uint256,address[],address[]),address,uint256,uint256)[],bytes32)",
    ).slice(0, 10);
    assertEqual(result.routing, "split", "routing");
    assertEqual(result.calldata.data.slice(0, 10), selector, "selector");
    assertEqual(result.splits?.[0].minAmountOut, "594", "leg 0 minimum");
    assertEqual(result.splits?.[1].minAmountOut, "445", "leg 1 minimum");
    assertEqual(result.tradeInfo.amountOut, "1039", "aggregate minimum");
    assertEqual(result.tradeInfo.affiliateFee, "0", "affiliate metadata");
    assertEqual(result.tradeInfo.integratorId, INTEGRATOR_ID, "integrator metadata");
    assertEqual(result.approvalTarget, MULTICALL, "approval target");
    assertEqual(result.splitSavingsBps, 1662, "net split savings");
    assertEqual(result.economics?.netSavingsBps, 1662, "economics metadata");
    assertEqual(result.economics?.split.gasUnits, "240000", "validated split gas units");
    assertEqual(result.tradeInfo.gasEstimate, "240000", "trade gas estimate uses gas units");
    assertEqual(result.economics?.split.netMinimumOutput, "1038", "split net minimum");
    assertEqual(result.validation?.valid, true, "joint validation");
    assertEqual(result.validation?.sender, RECIPIENT, "validated sender");
    assertEqual(result.validation?.gasEstimate, "240000", "validated gas estimate");
    assertEqual(fixture.validationInputs().length, 1, "validation calls");
    assertEqual(fixture.fallbackCalls(), 0, "fallback calls");
  });

  await test("V1 ordinary split validates the complete multiSwap calldata", async () => {
    const fixture = makeContext();
    const result = await prepare(
      {
        ...request,
        options: { routing: "split", slippageBps: 0, sender: RECIPIENT },
      },
      fixture.context,
    );
    const selector = ethers.id(
      "multiSwap((uint8,(uint256,uint256,address[],address[]),address,uint256,uint256)[])",
    ).slice(0, 10);
    const validationInput = fixture.validationInputs()[0] as {
      calldata: { data: string };
    };
    assertEqual(result.routing, "split", "routing");
    assertEqual(result.calldata.data.slice(0, 10), selector, "result selector");
    assertEqual(validationInput.calldata.data.slice(0, 10), selector, "validated selector");
  });

  await test("auto without sender cannot return executable split calldata", async () => {
    const fixture = makeContext();
    const result = await prepare(
      { ...request, options: { routing: "auto" } },
      fixture.context,
    );
    assertEqual(result.routing, "single", "routing");
    assertEqual(fixture.fallbackCalls(), 1, "fallback calls");
    assertEqual(fixture.validationInputs().length, 0, "validation calls");
  });

  await test("forced split without sender requires validation", async () => {
    const fixture = makeContext();
    await assertRejects(
      () => prepare(
        { ...request, options: { routing: "split" } },
        fixture.context,
      ),
      (error) => error instanceof EmpxError
        && error.code === ERROR_CODES.SPLIT_VALIDATION_REQUIRED
        && error.context.validation === "sender",
      "sender validation gate",
    );
  });

  await test("validated gas can disqualify an independently profitable split", async () => {
    const fixture = makeContext({
      validatedSingleGasCostTokenOut: 1n,
      validatedSplitGasCostTokenOut: 200n,
    });
    const result = await prepare(
      {
        ...request,
        options: { routing: "auto", slippageBps: 100, sender: RECIPIENT },
      },
      fixture.context,
    );

    assertEqual(result.routing, "single", "validated net-losing split fallback");
    assertEqual(fixture.validationInputs().length, 1, "joint validation calls");
    assertEqual(fixture.fallbackCalls(), 1, "fallback calls");
  });

  await test("allowance validation failure is common to all portfolios and does not retry", async () => {
    const allowanceError = new EmpxError(
      ERROR_CODES.SPLIT_VALIDATION_REQUIRED,
      "allowance insufficient",
      false,
      { validation: "allowance", requiredAmount: "1000", allowance: "999" },
    );
    const fixture = makeContext({
      solverResult: RANKED_SPLIT,
      validationError: allowanceError,
    });
    const result = await prepare(
      {
        ...request,
        options: { routing: "auto", slippageBps: 0, sender: RECIPIENT },
      },
      fixture.context,
    );

    assertEqual(result.routing, "single", "routing");
    assertEqual(fixture.validationInputs().length, 1, "validation attempts");
    assertEqual(fixture.fallbackCalls(), 1, "fallback calls");
  });

  await test("candidate-specific simulation failure retries the next ranked portfolio", async () => {
    const firstFailure = new EmpxError(
      ERROR_CODES.SPLIT_SIMULATION_FAILED,
      "first portfolio reverted",
      false,
      { phase: "call", revertReason: "Insufficient amountOut" },
    );
    const fixture = makeContext({
      solverResult: RANKED_SPLIT,
      validationSequence: [firstFailure, undefined],
    });
    const result = await prepare(
      {
        ...request,
        options: { routing: "split", slippageBps: 0, sender: RECIPIENT },
      },
      fixture.context,
    );

    assertEqual(result.routing, "split", "routing");
    assertEqual(result.tradeInfo.amountOut, "1030", "second portfolio minimum");
    assertEqual(fixture.validationInputs().length, 2, "ranked validation attempts");
    const inputs = fixture.validationInputs() as Array<{ calldata: { data: string } }>;
    if (inputs[0].calldata.data === inputs[1].calldata.data) {
      throw new Error("ranked portfolios produced identical calldata");
    }
  });

  await test("auto falls back after every ranked portfolio fails joint simulation", async () => {
    const failure = new EmpxError(
      ERROR_CODES.SPLIT_SIMULATION_FAILED,
      "portfolio reverted",
      false,
      { phase: "estimateGas", revertReason: "Insufficient amountOut" },
    );
    const fixture = makeContext({
      solverResult: RANKED_SPLIT,
      validationSequence: [failure, failure],
    });
    const result = await prepare(
      {
        ...request,
        options: { routing: "auto", slippageBps: 0, sender: RECIPIENT },
      },
      fixture.context,
    );

    assertEqual(result.routing, "single", "routing");
    assertEqual(fixture.validationInputs().length, 2, "all candidates attempted");
    assertEqual(fixture.fallbackCalls(), 1, "fallback calls");
  });

  await test("forced split reports ranked simulation exhaustion", async () => {
    const failure = new EmpxError(
      ERROR_CODES.SPLIT_SIMULATION_FAILED,
      "portfolio reverted",
      false,
      { phase: "call", revertReason: "Insufficient amountOut" },
    );
    const fixture = makeContext({
      solverResult: RANKED_SPLIT,
      validationSequence: [failure, failure],
    });
    await assertRejects(
      () => prepare(
        {
          ...request,
          options: { routing: "split", slippageBps: 0, sender: RECIPIENT },
        },
        fixture.context,
      ),
      (error) => error instanceof EmpxError
        && error.code === ERROR_CODES.SPLIT_SIMULATION_FAILED
        && error.context.attempts === 2,
      "ranked simulation exhaustion",
    );
  });

  await test("auto falls back when the solver selects single", async () => {
    const fixture = makeContext({ solverResult: LOSING_SPLIT });
    const result = await prepare(
      { ...request, options: { routing: "auto", sender: RECIPIENT } },
      fixture.context,
    );
    assertEqual(result.routing, "single", "routing");
    assertEqual(fixture.fallbackCalls(), 1, "fallback calls");
    assertEqual(
      fixture.fallbackSolverResult(),
      LOSING_SPLIT,
      "fallback receives the already-quoted solver result",
    );
  });

  await test("forced split rejects when it is not beneficial", async () => {
    const fixture = makeContext({ solverResult: LOSING_SPLIT });
    await assertRejects(
      () => prepare(
        { ...request, options: { routing: "split", sender: RECIPIENT } },
        fixture.context,
      ),
      (error) => error instanceof EmpxError
        && error.code === ERROR_CODES.SPLIT_NOT_BENEFICIAL,
      "benefit gate",
    );
  });

  await test("forced split exposes unavailable gas economics structurally", async () => {
    const fixture = makeContext({ solverResult: ECONOMICS_UNAVAILABLE_SPLIT });
    await assertRejects(
      () => prepare(
        { ...request, options: { routing: "split", sender: RECIPIENT } },
        fixture.context,
      ),
      (error) => error instanceof EmpxError
        && error.code === ERROR_CODES.SPLIT_UNAVAILABLE
        && error.context.economicReason === "ECONOMICS_UNAVAILABLE",
      "economic validation gate",
    );
  });

  await test("forced split exposes unavailable route enumeration structurally", async () => {
    const fixture = makeContext({ solverResult: ENUMERATION_UNAVAILABLE_SPLIT });
    await assertRejects(
      () => prepare(
        { ...request, options: { routing: "split", sender: RECIPIENT } },
        fixture.context,
      ),
      (error) => error instanceof EmpxError
        && error.code === ERROR_CODES.SPLIT_UNAVAILABLE
        && error.context.selectionReason === "ROUTE_ENUMERATION_UNAVAILABLE"
        && error.context.routeEnumerationError === "configured split adapter index 16 reverted",
      "executable enumeration gate",
    );
    await assertRejects(
      () => quote(
        { ...request, options: { routing: "split" } },
        fixture.context,
      ),
      (error) => error instanceof EmpxError
        && error.code === ERROR_CODES.SPLIT_UNAVAILABLE
        && error.context.selectionReason === "ROUTE_ENUMERATION_UNAVAILABLE"
        && error.context.routeEnumerationError === "configured split adapter index 16 reverted",
      "quote enumeration gate",
    );
  });

  await test("captured cyclic duplicate split falls back without multicall calldata", async () => {
    const chainConfig: ChainConfig = {
      ...CHAIN,
      chainId: ARBITRUM_SPLIT_SWAP_FAILURE.chainId,
      name: "arbitrum-regression",
      MULTICALL_ROUTER_ADDRESS: ARBITRUM_SPLIT_SWAP_FAILURE.multicall,
    };
    const fixture = makeContext({
      chainConfig,
      solverResult: CAPTURED_UNSAFE_SPLIT,
    });
    const result = await prepare(
      {
        amountIn: ARBITRUM_SPLIT_SWAP_FAILURE.amountIn,
        tokenIn: ARBITRUM_SPLIT_SWAP_FAILURE.tokenIn,
        tokenOut: ARBITRUM_SPLIT_SWAP_FAILURE.tokenOut,
        recipient: RECIPIENT,
        options: { routing: "auto", slippageBps: 0, sender: RECIPIENT },
      },
      fixture.context,
    );

    assertEqual(result.routing, "single", "routing");
    assertEqual(fixture.fallbackCalls(), 1, "fallback calls");
    if (result.calldata.to.toLowerCase()
      === ARBITRUM_SPLIT_SWAP_FAILURE.multicall.toLowerCase()) {
      throw new Error("unsafe captured candidate emitted multicall calldata");
    }
  });

  await test("forced captured cyclic duplicate split returns a structured failure", async () => {
    const chainConfig: ChainConfig = {
      ...CHAIN,
      chainId: ARBITRUM_SPLIT_SWAP_FAILURE.chainId,
      name: "arbitrum-regression",
      MULTICALL_ROUTER_ADDRESS: ARBITRUM_SPLIT_SWAP_FAILURE.multicall,
    };
    const fixture = makeContext({
      chainConfig,
      solverResult: CAPTURED_UNSAFE_SPLIT,
    });
    await assertRejects(
      () => prepare(
        {
          amountIn: ARBITRUM_SPLIT_SWAP_FAILURE.amountIn,
          tokenIn: ARBITRUM_SPLIT_SWAP_FAILURE.tokenIn,
          tokenOut: ARBITRUM_SPLIT_SWAP_FAILURE.tokenOut,
          recipient: RECIPIENT,
          options: { routing: "split", slippageBps: 0, sender: RECIPIENT },
        },
        fixture.context,
      ),
      (error) => error instanceof EmpxError
        && error.code === ERROR_CODES.SPLIT_UNAVAILABLE
        && error.context.safetyCode === "TOKEN_CYCLE",
      "captured safety failure",
    );
  });

  await test("unexpected version/RPC failures propagate", async () => {
    const offline = new Error("rpc offline");
    const fixture = makeContext({
      integratorId: INTEGRATOR_ID,
      versionError: offline,
    });
    await assertRejects(
      () => prepare(
        { ...request, options: { routing: "auto", sender: RECIPIENT } },
        fixture.context,
      ),
      (error) => error === offline,
      "RPC error propagation",
    );
    assertEqual(fixture.fallbackCalls(), 0, "fallback calls");
  });

  await test("unexpected calldata encoding failures propagate", async () => {
    const fixture = makeContext({
      integratorId: "0x1234",
      version: 2,
      solverResult: WINNING_SPLIT,
    });
    await assertRejects(
      () => prepare(
        { ...request, options: { routing: "auto", sender: RECIPIENT } },
        fixture.context,
      ),
      (error) => error instanceof SplitCalldataError
        && error.code === "INVALID_INTEGRATOR_ID",
      "calldata error propagation",
    );
    assertEqual(fixture.fallbackCalls(), 0, "fallback calls");
  });

  console.log("\n─── splitSwap tests ────────────────────────────────────────────");
  console.log(`Run:    ${testsRun}`);
  console.log(`Passed: ${testsPassed}`);
  console.log(`Failed: ${testsRun - testsPassed}`);
  if (failures.length > 0) {
    console.log("\nFailures:");
    for (const failure of failures) console.log(failure);
    process.exit(1);
  }
  console.log("\nAll splitSwap tests passed.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
