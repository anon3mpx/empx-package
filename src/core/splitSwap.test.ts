// ─── splitSwap orchestrator — unit tests ─────────────────────────────────────
//
// Self-contained. Run with:
//   npx tsx src/core/splitSwap.test.ts


import { ethers, type Provider } from "ethers";
import type { ChainConfig, SwapResult } from "../types.js";
import { ERROR_CODES } from "../types.js";
import { EmpxError } from "./errors.js";
import { SplitCalldataError } from "./splitCalldata.js";
import type { SplitResult } from "./splitSolver.js";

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
  },
) => Promise<SwapResult & {
  routing: "single" | "split";
  splits?: Array<{ minAmountOut: string }>;
  splitSavingsBps?: number;
  approvalTarget?: string;
}>;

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

async function loadPrepare(): Promise<Prepare> {
  try {
    const module = await import("./splitSwap.js");
    return module.prepareSplitSwap as Prepare;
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
    sdkVersion: "2.2.0",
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
    },
  ],
  splitSavingsBps: 125,
  gasEstimateWei: "250000",
  candidatesEvaluated: 4,
};

const LOSING_SPLIT: SplitResult = {
  ...WINNING_SPLIT,
  routing: "single",
  legs: [WINNING_SPLIT.legs[0]],
  splitSavingsBps: 0,
};

function makeContext(overrides: Partial<{
  chainConfig: ChainConfig;
  integratorId: string;
  version: 1 | 2;
  solverResult: SplitResult;
  versionError: Error;
}> = {}) {
  let fallbackCalls = 0;
  let fallbackSolverResult: SplitResult | undefined;
  const context = {
    provider: {} as Provider,
    chainConfig: overrides.chainConfig ?? CHAIN,
    feeBps: BigInt(28),
    affiliateFeeBps: "0",
    sdkVersion: "2.2.0",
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
  };
  return {
    context,
    fallbackCalls: () => fallbackCalls,
    fallbackSolverResult: () => fallbackSolverResult,
  };
}

async function main(): Promise<void> {
  const prepare = await loadPrepare();
  const request = {
    amountIn: "1000",
    tokenIn: TOKEN_IN,
    tokenOut: TOKEN_OUT,
    recipient: RECIPIENT,
  };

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
      { ...request, options: { routing: "auto" } },
      fixture.context,
    );
    assertEqual(result.routing, "single", "routing");
  });

  await test("V2 affiliate router builds an integrator-aware split", async () => {
    const fixture = makeContext({ integratorId: INTEGRATOR_ID, version: 2 });
    const result = await prepare(
      {
        ...request,
        options: { routing: "auto", slippageBps: 100 },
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
    assertEqual(result.splitSavingsBps, 125, "split savings");
    assertEqual(fixture.fallbackCalls(), 0, "fallback calls");
  });

  await test("auto falls back when the solver selects single", async () => {
    const fixture = makeContext({ solverResult: LOSING_SPLIT });
    const result = await prepare(
      { ...request, options: { routing: "auto" } },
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
        { ...request, options: { routing: "split" } },
        fixture.context,
      ),
      (error) => error instanceof EmpxError
        && error.code === ERROR_CODES.SPLIT_NOT_BENEFICIAL,
      "benefit gate",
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
        { ...request, options: { routing: "auto" } },
        fixture.context,
      ),
      (error) => error === offline,
      "RPC error propagation",
    );
    assertEqual(fixture.fallbackCalls(), 0, "fallback calls");
  });

  await test("unexpected calldata encoding failures propagate", async () => {
    const malformed: SplitResult = {
      ...WINNING_SPLIT,
      legs: [
        {
          ...WINNING_SPLIT.legs[0],
          path: {
            ...WINNING_SPLIT.legs[0].path,
            path: [TOKEN_IN],
            adapters: [],
          },
        },
        WINNING_SPLIT.legs[1],
      ],
    };
    const fixture = makeContext({ solverResult: malformed });
    await assertRejects(
      () => prepare(
        { ...request, options: { routing: "auto" } },
        fixture.context,
      ),
      (error) => error instanceof SplitCalldataError
        && error.code === "INVALID_LEGS",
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
