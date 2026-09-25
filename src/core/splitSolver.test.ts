// ─── splitSolver — unit tests ─────────────────────────────────────────────────
//
// Self-contained: stubs findBestPath so no RPC is needed.  Run with:
//   npx tsx src/core/splitSolver.test.ts
//
// Exits non-zero on any failure.  Keeps assertions explicit (no test
// framework dependency) so this file works in any CI/local setup.

import type { ChainConfig, PathResult } from "../types.js";
import {
  ARBITRUM_SPLIT_SWAP_FAILURE,
  ARBITRUM_SPLIT_SWAP_FAILURE_PATH,
} from "../tests/fixtures/arbitrumSplitSwapFailure.js";
import type {
  SplitRouteCandidate,
  SplitRouteEnumerationResult,
  SplitRouteEnumeratorOptions,
  SplitRouteReader,
} from "./splitRouteEnumerator.js";
import {
  findBestSplitRouting,
  _internals,
  type SplitSolverDependencies,
} from "./splitSolver.js";

// ─── Test harness ─────────────────────────────────────────────────────────────

let testsRun = 0;
let testsPassed = 0;
const failures: string[] = [];
const pendingTests: Promise<void>[] = [];

function test(name: string, fn: () => void | Promise<void>): void {
  testsRun++;
  const onErr = (err: unknown) => {
    failures.push(`  ✗ ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
  };
  try {
    const result = fn();
    if (result instanceof Promise) {
      pendingTests.push(result.then(() => { testsPassed++; }).catch(onErr));
    } else {
      testsPassed++;
    }
  } catch (err) { onErr(err); }
}

function asyncTest(name: string, fn: () => Promise<void>): void {
  testsRun++;
  pendingTests.push(fn().then(
    () => { testsPassed++; },
    (err) => { failures.push(`  ✗ ${name}\n      ${err instanceof Error ? err.message : String(err)}`); },
  ));
}

function assertEqual<T>(actual: T, expected: T, msg: string): void {
  if (actual !== expected) {
    throw new Error(`${msg}\n      expected: ${String(expected)}\n      actual:   ${String(actual)}`);
  }
}

function assertBigIntEqual(actual: bigint, expected: bigint, msg: string): void {
  if (actual !== expected) {
    throw new Error(`${msg}\n      expected: ${expected.toString()}\n      actual:   ${actual.toString()}`);
  }
}

// ─── Tests on pure helpers ────────────────────────────────────────────────────

test("divideByBps: 50/50 of 1000 → [500, 500]", () => {
  const out = _internals.divideByBps(BigInt(1000), [5000, 5000]);
  assertBigIntEqual(out[0], BigInt(500), "first leg");
  assertBigIntEqual(out[1], BigInt(500), "second leg");
});

test("divideByBps: 60/40 of 1000 → [600, 400]", () => {
  const out = _internals.divideByBps(BigInt(1000), [6000, 4000]);
  assertBigIntEqual(out[0], BigInt(600), "first leg");
  assertBigIntEqual(out[1], BigInt(400), "second leg");
});

test("divideByBps: 33.34/33.33/33.33 of 100 → dust goes to LAST leg", () => {
  const out = _internals.divideByBps(BigInt(100), [3334, 3333, 3333]);
  // 100 × 3334/10000 = 33; 100 × 3333/10000 = 33; remaining = 100-33-33 = 34
  assertBigIntEqual(out[0], BigInt(33), "first leg");
  assertBigIntEqual(out[1], BigInt(33), "second leg");
  assertBigIntEqual(out[2], BigInt(34), "last leg gets dust");
});

test("divideByBps: 7/3 of 1 → [0, 1] (smallest amount, dust to last)", () => {
  const out = _internals.divideByBps(BigInt(1), [7000, 3000]);
  // 1 × 7000/10000 = 0 (truncated); remaining = 1
  assertBigIntEqual(out[0], BigInt(0), "first leg truncates to 0");
  assertBigIntEqual(out[1], BigInt(1), "last leg gets the rest");
});

test("divideByBps: sum invariant — sum(legs) === amount always", () => {
  const cases: Array<{ amount: bigint; bps: number[] }> = [
    { amount: BigInt(1_000_000_000),     bps: [5000, 5000] },
    { amount: BigInt("999999999999"),     bps: [6000, 4000] },
    { amount: BigInt(7),                  bps: [3334, 3333, 3333] },
    { amount: BigInt("12345678987654321"), bps: [2500, 2500, 2500, 2500] },
  ];
  for (const c of cases) {
    const out = _internals.divideByBps(c.amount, c.bps);
    const sum = out.reduce((a, b) => a + b, BigInt(0));
    assertBigIntEqual(sum, c.amount, `sum=${sum} != amount=${c.amount} for ${c.bps.join("/")}`);
  }
});

test("bpsImprovement: 1.01x → 100 bps (1%)", () => {
  const bps = _internals.bpsImprovement(BigInt(101), BigInt(100));
  assertEqual(bps, 100, "1% improvement → 100 bps");
});

test("bpsImprovement: identical → 0 bps", () => {
  const bps = _internals.bpsImprovement(BigInt(100), BigInt(100));
  assertEqual(bps, 0, "no change → 0 bps");
});

test("bpsImprovement: zero single → 0 bps (safety)", () => {
  const bps = _internals.bpsImprovement(BigInt(100), BigInt(0));
  assertEqual(bps, 0, "zero baseline → 0 bps (no div-by-zero)");
});

test("candidatesUpTo(2) returns only 2-leg allocations", () => {
  const cands = _internals.candidatesUpTo(2);
  if (cands.length === 0) throw new Error("expected at least one candidate");
  for (const c of cands) {
    if (c.length !== 2) throw new Error(`candidate had ${c.length} legs, expected 2`);
    const sum = c.reduce((a, b) => a + b, 0);
    if (sum !== 10_000) throw new Error(`bps don't sum to 10000: ${c.join("+")}=${sum}`);
  }
});

test("candidatesUpTo(3) includes 2- and 3-leg allocations", () => {
  const cands = _internals.candidatesUpTo(3);
  const has2 = cands.some((c) => c.length === 2);
  const has3 = cands.some((c) => c.length === 3);
  if (!has2 || !has3) throw new Error("expected both 2- and 3-leg candidates");
});

test("all bundled allocations sum to exactly 10000 bps", () => {
  for (const c of [..._internals.ALLOCATIONS_2, ..._internals.ALLOCATIONS_3, ..._internals.ALLOCATIONS_4]) {
    const sum = c.reduce((a, b) => a + b, 0);
    if (sum !== 10_000) throw new Error(`bad allocation ${c.join("/")}=${sum}`);
  }
});

test("allocationGrid rounds a non-aligned minimum up to the next grid point", () => {
  const allocations = _internals.allocationGrid(2, 1_000, 1_500);
  assertEqual(
    allocations.map((shares) => shares.join("/")).join(","),
    "2000/8000,3000/7000,4000/6000,5000/5000,6000/4000,7000/3000,8000/2000",
    "non-aligned minimum allocation grid",
  );
});

// ─── Tests on findBestSplitRouting via a stubbed findBestPath ─────────────────
//
// We can't stub findBestPath through normal imports cleanly without DI.  The
// solver IS pluggable via the chainConfig.routerAbi mechanism, but the
// pathfinder hits ethers.Contract.  For these tests we use a minimal
// "provider stub" that returns deterministic responses to the eth_call
// shape findBestPath sends.

import { ethers } from "ethers";
import { setSplitRoutingEnabledForTesting } from "./splitFeature.js";

// Split routing is disabled in releases; these tests cover the dormant
// implementation so it stays correct until it is re-enabled or replaced.
setSplitRoutingEnabledForTesting(true);

interface StubResponse {
  amountOut: bigint;
  path: string[];
  adapters?: string[];
  gasEstimate: bigint;
}

/** Stub Provider that returns pre-canned findBestPath results based on the
 *  decoded amountIn argument.  Lets us simulate "smaller amount → different
 *  path" behaviour for split-quality testing. */
class StubProvider {
  findBestCalls = 0;

  constructor(
    private readonly responses: Map<string, StubResponse>,
    private readonly resolveResponse?: (amountIn: bigint) => StubResponse,
  ) {}

  // ethers.Provider surface — only the methods findBestPath actually calls.
  async call(tx: { to: string; data: string }): Promise<string> {
    this.findBestCalls++;
    // Decode the amountIn from the call data.  findBestPath function selector
    // is the first 4 bytes; we skip and extract uint256 amountIn at offset 4.
    const amountIn = "0x" + tx.data.slice(10, 74);
    const key = BigInt(amountIn).toString();
    const r = this.responses.get(key) ?? this.resolveResponse?.(BigInt(key));
    if (!r) throw new Error(`StubProvider has no response for amountIn=${key}`);
    const defaultAdapter = `0x${BigInt(key).toString(16).padStart(40, "0")}`;
    const amounts = r.path.map((_, index) =>
      index === 0 ? BigInt(amountIn) : r.amountOut);
    // Encode as the on-chain findBestPath return shape:
    //   (uint256[] amounts, address[] path, address[] adapters, uint256 gasEstimate)
    const coder = ethers.AbiCoder.defaultAbiCoder();
    return coder.encode(
      ["uint256[]", "address[]", "address[]", "uint256"],
      [
        amounts,
        r.path,
        r.adapters ?? new Array(r.path.length - 1).fill(defaultAdapter),
        r.gasEstimate,
      ],
    );
  }
  // Stubs for unused Provider surface — ethers.Contract needs these to construct.
  async getNetwork() { return { chainId: BigInt(1), name: "test" }; }
  async resolveName(name: string) { return name; }
  destroy() { /* no-op */ }
  async getBlockNumber() { return 1; }

  responseFor(amountIn: bigint): StubResponse {
    const response = this.responses.get(amountIn.toString())
      ?? this.resolveResponse?.(amountIn);
    if (!response) {
      throw new Error(`StubProvider has no response for amountIn=${amountIn}`);
    }
    return response;
  }
}

const STUB_CHAIN_CONFIG: ChainConfig = {
  chainId: 1,
  name: "test",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrl: "stub",
  ROUTER_ADDRESS: "0x" + "ff".repeat(20),
  NATIVE_ADDRESS: "0x" + "ee".repeat(20),
  WRAPPED_NATIVE: "0x" + "cc".repeat(20),
  USD_STABLE: "0x" + "aa".repeat(20),
  USD_STABLE_DECIMALS: 6,
  STABLE_TOKENS: [],
  TRUSTED_TOKENS: [],
  ADAPTERS: [],
  nativeSwapFns: { fromNative: "swapNoSplitFromETH", toNative: "swapNoSplitToETH" },
  routerAbi: [{
    type: "function", name: "findBestPath", stateMutability: "view",
    inputs: [
      { name: "amountIn", type: "uint256" }, { name: "tokenIn", type: "address" },
      { name: "tokenOut", type: "address" }, { name: "maxSteps", type: "uint256" },
    ],
    outputs: [
      { name: "amounts",     type: "uint256[]" }, { name: "path",        type: "address[]" },
      { name: "adapters",    type: "address[]" }, { name: "gasEstimate", type: "uint256" },
    ],
  }],
};

const TOKEN_IN  = "0x" + "01".repeat(20);
const TOKEN_OUT = "0x" + "02".repeat(20);
const ROUTE_ADAPTERS = [
  "0x" + "21".repeat(20),
  "0x" + "22".repeat(20),
  "0x" + "23".repeat(20),
  "0x" + "24".repeat(20),
];

function directRoute(index: number): SplitRouteCandidate {
  const adapter = ROUTE_ADAPTERS[index];
  return {
    routeId: `${TOKEN_IN}>${TOKEN_OUT}|${adapter}`,
    path: [TOKEN_IN, TOKEN_OUT],
    adapters: [adapter],
    amounts: ["1000", "900"],
    sourceIds: [`${adapter}|${TOKEN_IN}:${TOKEN_OUT}`],
    expectedOut: "900",
    hops: [{
      adapter,
      adapterIndex: index,
      tokenIn: TOKEN_IN,
      tokenOut: TOKEN_OUT,
      amountIn: "1000",
      amountOut: "900",
      sourceId: `${adapter}|${TOKEN_IN}:${TOKEN_OUT}`,
    }],
  };
}

function makeDependencies(
  provider: StubProvider,
  routes: SplitRouteCandidate[] = [directRoute(0), directRoute(1), directRoute(2)],
): SplitSolverDependencies {
  const enumeration: SplitRouteEnumerationResult = {
    blockNumber: 1,
    registry: {
      blockNumber: 1,
      adapters: ROUTE_ADAPTERS,
      trustedTokens: [],
      drift: {
        configuredAdaptersMissingOnchain: [],
        onchainAdaptersMissingConfig: [],
        configuredTrustedTokensMissingOnchain: [],
        onchainTrustedTokensMissingConfig: [],
      },
    },
    routes,
    diagnostics: {
      adapterQueries: 0,
      adapterFailures: 0,
      zeroQuotes: 0,
      queryBudgetExhausted: false,
      routesBeforeLimit: routes.length,
    },
  };
  return {
    enumerateRoutes: async () => enumeration,
    quoteRoute: async (
      _reader: SplitRouteReader,
      route: SplitRouteCandidate,
      amountIn: bigint,
    ) => {
      const response = provider.responseFor(amountIn);
      return {
        amounts: [amountIn.toString(), response.amountOut.toString()],
        path: route.path,
        adapters: route.adapters,
        gasEstimate: response.gasEstimate.toString(),
      };
    },
    quoteGasCosts: async (input: { singleGasUnits: bigint; splitGasUnits: bigint }) => ({
      gasPriceWei: "1",
      singleGasUnits: input.singleGasUnits.toString(),
      splitGasUnits: input.splitGasUnits.toString(),
      singleGasCostWei: "0",
      splitGasCostWei: "0",
      singleGasCostTokenOut: "0",
      splitGasCostTokenOut: "0",
    }),
  } as unknown as SplitSolverDependencies;
}

function withGasCosts(
  dependencies: SplitSolverDependencies,
  singleGasCostTokenOut: bigint,
  splitGasCostTokenOut: bigint,
): SplitSolverDependencies {
  return {
    ...dependencies,
    quoteGasCosts: async (input: { singleGasUnits: bigint; splitGasUnits: bigint }) => ({
      gasPriceWei: "1",
      singleGasUnits: input.singleGasUnits.toString(),
      splitGasUnits: input.splitGasUnits.toString(),
      singleGasCostWei: singleGasCostTokenOut.toString(),
      splitGasCostWei: splitGasCostTokenOut.toString(),
      singleGasCostTokenOut: singleGasCostTokenOut.toString(),
      splitGasCostTokenOut: splitGasCostTokenOut.toString(),
    }),
  } as unknown as SplitSolverDependencies;
}

asyncTest("captured cyclic duplicate route cannot be returned as a split", async () => {
  const provider = new StubProvider(new Map(), (amountIn) => ({
    amountOut: amountIn === BigInt(ARBITRUM_SPLIT_SWAP_FAILURE.amountIn)
      ? BigInt(500_000)
      : amountIn * BigInt(2),
    path: [...ARBITRUM_SPLIT_SWAP_FAILURE_PATH],
    adapters: [...ARBITRUM_SPLIT_SWAP_FAILURE.adapterSequence],
    gasEstimate: BigInt(120_000),
  }));
  const cyclicRoute: SplitRouteCandidate = {
    routeId: "captured-cyclic-route",
    path: [...ARBITRUM_SPLIT_SWAP_FAILURE_PATH],
    adapters: [...ARBITRUM_SPLIT_SWAP_FAILURE.adapterSequence],
    amounts: ["1", "1", "1", "1"],
    sourceIds: [],
    expectedOut: "1",
    hops: ARBITRUM_SPLIT_SWAP_FAILURE.adapterSequence.map((adapter, index) => ({
      adapter,
      adapterIndex: index,
      tokenIn: ARBITRUM_SPLIT_SWAP_FAILURE_PATH[index],
      tokenOut: ARBITRUM_SPLIT_SWAP_FAILURE_PATH[index + 1],
      amountIn: "1",
      amountOut: "1",
      sourceId: `captured-${index}`,
    })),
  };

  const result = await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    BigInt(ARBITRUM_SPLIT_SWAP_FAILURE.amountIn),
    ARBITRUM_SPLIT_SWAP_FAILURE.tokenIn,
    ARBITRUM_SPLIT_SWAP_FAILURE.tokenOut,
    3,
    { maxSplits: 3, minSavingsBps: 0 },
    makeDependencies(provider, [cyclicRoute, { ...cyclicRoute }]),
  );

  if (result.routing !== "single") {
    throw new Error(`unsafe captured route returned ${result.routing}`);
  }
});

asyncTest("split picked when 60/40 beats single by > minSavingsBps", async () => {
  // Single quote for 1000 → 900 (10% slippage).
  // 60/40 split: leg 1 (600 → 555), leg 2 (400 → 365) → total 920 (8% slippage)
  // Improvement vs single: (920-900)/900 = 222 bps — comfortably above default 10
  const responses = new Map<string, { amountOut: bigint; path: string[]; gasEstimate: bigint }>([
    [BigInt(1000).toString(), { amountOut: BigInt(900), path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(600).toString(),  { amountOut: BigInt(555), path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(400).toString(),  { amountOut: BigInt(365), path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    // Other candidates — provide weaker numbers to ensure 60/40 wins
    [BigInt(500).toString(),  { amountOut: BigInt(458), path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(700).toString(),  { amountOut: BigInt(630), path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(300).toString(),  { amountOut: BigInt(275), path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(800).toString(),  { amountOut: BigInt(720), path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(200).toString(),  { amountOut: BigInt(184), path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
  ]);
  const provider = new StubProvider(responses);
  const result = await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    BigInt(1000),
    TOKEN_IN,
    TOKEN_OUT,
    1,
    { maxSplits: 2 },
    makeDependencies(provider),
  );

  if (result.routing !== "split") throw new Error(`expected split, got ${result.routing}`);
  if (BigInt(result.estimatedOut) < BigInt(901)) {
    throw new Error(`split out=${result.estimatedOut} should beat single 900`);
  }
  if (result.splitSavingsBps < 10) {
    throw new Error(`savingsBps=${result.splitSavingsBps} below floor`);
  }
  if (result.legs.length !== 2) throw new Error(`expected 2 legs, got ${result.legs.length}`);
  if (!result.rankedPortfolios || result.rankedPortfolios.length === 0) {
    throw new Error("expected ranked portfolios for joint validation");
  }
  const economics = (result as typeof result & {
    economics?: { beneficial: boolean; split: { gasUnits: string } };
  }).economics;
  if (!economics?.beneficial) {
    throw new Error("expected selected split to expose beneficial net economics");
  }
  assertEqual(economics.split.gasUnits, "350000", "two-leg split gas units");
  assertEqual(provider.findBestCalls, 1, "findBestPath full-size baseline calls");
});

asyncTest("gross-output winner falls back to single when it loses after gas", async () => {
  const responses = new Map<string, StubResponse>([
    ["1000", { amountOut: 1000n, path: [TOKEN_IN, TOKEN_OUT], gasEstimate: 100n }],
    ["500", { amountOut: 525n, path: [TOKEN_IN, TOKEN_OUT], gasEstimate: 100n }],
    ["600", { amountOut: 630n, path: [TOKEN_IN, TOKEN_OUT], gasEstimate: 100n }],
    ["400", { amountOut: 420n, path: [TOKEN_IN, TOKEN_OUT], gasEstimate: 100n }],
    ["700", { amountOut: 735n, path: [TOKEN_IN, TOKEN_OUT], gasEstimate: 100n }],
    ["300", { amountOut: 315n, path: [TOKEN_IN, TOKEN_OUT], gasEstimate: 100n }],
    ["800", { amountOut: 840n, path: [TOKEN_IN, TOKEN_OUT], gasEstimate: 100n }],
    ["200", { amountOut: 210n, path: [TOKEN_IN, TOKEN_OUT], gasEstimate: 100n }],
  ]);
  const provider = new StubProvider(responses);
  const result = await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    1000n,
    TOKEN_IN,
    TOKEN_OUT,
    1,
    { maxSplits: 2, minSavingsBps: 0, slippageBps: 0 },
    withGasCosts(makeDependencies(provider), 0n, 100n),
  );

  assertEqual(result.routing, "single", "net-losing split must not be selected");
  const reason = (result as typeof result & { selectionReason?: string }).selectionReason;
  assertEqual(reason, "SPLIT_NOT_BENEFICIAL_AFTER_GAS", "economic fallback reason");
});

asyncTest("single picked when splits provide negligible gain", async () => {
  // All splits return roughly same total — gain below minSavingsBps floor.
  const responses = new Map<string, { amountOut: bigint; path: string[]; gasEstimate: bigint }>([
    [BigInt(1000).toString(), { amountOut: BigInt(1000), path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    // 50/50: 500 + 500 = 1000 → gain 0
    [BigInt(500).toString(),  { amountOut: BigInt(500),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(600).toString(),  { amountOut: BigInt(600),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(400).toString(),  { amountOut: BigInt(400),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(700).toString(),  { amountOut: BigInt(700),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(300).toString(),  { amountOut: BigInt(300),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(800).toString(),  { amountOut: BigInt(800),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(200).toString(),  { amountOut: BigInt(200),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
  ]);
  const provider = new StubProvider(responses);
  const result = await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    BigInt(1000),
    TOKEN_IN,
    TOKEN_OUT,
    1,
    { maxSplits: 2 },
    makeDependencies(provider),
  );

  if (result.routing !== "single") throw new Error(`expected single (no gain), got ${result.routing}`);
  if (result.legs.length !== 1) throw new Error(`expected 1 leg, got ${result.legs.length}`);
  if (result.splitSavingsBps !== 0) throw new Error("splitSavingsBps should be 0 for single result");
});

asyncTest("single also picked when split would lose (negative gain)", async () => {
  // Splits all produce LESS than single (price impact better at full size).
  const responses = new Map<string, { amountOut: bigint; path: string[]; gasEstimate: bigint }>([
    [BigInt(1000).toString(), { amountOut: BigInt(1000), path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(500).toString(),  { amountOut: BigInt(450),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(600).toString(),  { amountOut: BigInt(540),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(400).toString(),  { amountOut: BigInt(360),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(700).toString(),  { amountOut: BigInt(630),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(300).toString(),  { amountOut: BigInt(270),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(800).toString(),  { amountOut: BigInt(720),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(200).toString(),  { amountOut: BigInt(180),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
  ]);
  const provider = new StubProvider(responses);
  const result = await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    BigInt(1000),
    TOKEN_IN,
    TOKEN_OUT,
    1,
    { maxSplits: 2 },
    makeDependencies(provider),
  );

  if (result.routing !== "single") throw new Error(`expected single (split worse), got ${result.routing}`);
});

asyncTest("solver picks BEST among multiple winning splits", async () => {
  // 50/50 gives total 1010 (+10 bps via slim margin).
  // 60/40 gives total 1050 (+555 bps — much better, should win).
  const responses = new Map<string, { amountOut: bigint; path: string[]; gasEstimate: bigint }>([
    [BigInt(1000).toString(), { amountOut: BigInt(1000), path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(500).toString(),  { amountOut: BigInt(505),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(600).toString(),  { amountOut: BigInt(620),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(400).toString(),  { amountOut: BigInt(430),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(700).toString(),  { amountOut: BigInt(700),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(300).toString(),  { amountOut: BigInt(300),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(800).toString(),  { amountOut: BigInt(800),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(200).toString(),  { amountOut: BigInt(200),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
  ]);
  const provider = new StubProvider(responses);
  const result = await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    BigInt(1000),
    TOKEN_IN,
    TOKEN_OUT,
    1,
    { maxSplits: 2 },
    makeDependencies(provider),
  );

  if (result.routing !== "split") throw new Error(`expected split, got ${result.routing}`);
  if (result.gasEstimateWei !== result.economics?.split.gasCostWei) {
    throw new Error(
      `gasEstimateWei must contain wei cost, got ${result.gasEstimateWei}`,
    );
  }
  if (BigInt(result.estimatedOut) !== BigInt(1050)) {
    throw new Error(`expected 60/40 split with total=1050, got ${result.estimatedOut}`);
  }
  // Validate the legs reflect 60/40
  const sortedLegs = [...result.legs].sort((a, b) => Number(BigInt(b.amountIn) - BigInt(a.amountIn)));
  if (BigInt(sortedLegs[0].amountIn) !== BigInt(600)) {
    throw new Error(`expected biggest leg=600, got ${sortedLegs[0].amountIn}`);
  }
});

asyncTest("solver respects maxSplits cap (3 not picked when maxSplits=2)", async () => {
  // Provide responses such that 3-way would win if allowed; we cap to 2.
  const responses = new Map<string, { amountOut: bigint; path: string[]; gasEstimate: bigint }>([
    [BigInt(1000).toString(), { amountOut: BigInt(900),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(500).toString(),  { amountOut: BigInt(460),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(600).toString(),  { amountOut: BigInt(555),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(400).toString(),  { amountOut: BigInt(365),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(700).toString(),  { amountOut: BigInt(640),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(300).toString(),  { amountOut: BigInt(285),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(800).toString(),  { amountOut: BigInt(720),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
    [BigInt(200).toString(),  { amountOut: BigInt(190),  path: [TOKEN_IN, TOKEN_OUT], gasEstimate: BigInt(120_000) }],
  ]);
  const provider = new StubProvider(responses);
  const result = await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    BigInt(1000),
    TOKEN_IN,
    TOKEN_OUT,
    1,
    { maxSplits: 2 },
    makeDependencies(provider),
  );

  if (result.legs.length > 2) {
    throw new Error(`expected ≤2 legs (maxSplits=2), got ${result.legs.length}`);
  }
});

asyncTest("fee-aware solver quotes net amounts and returns gross split inputs", async () => {
  const queried: string[] = [];
  const provider = new StubProvider(new Map(), (amountIn) => {
    queried.push(amountIn.toString());
    return {
      amountOut: amountIn === BigInt(9_900) ? amountIn : amountIn + BigInt(100),
      path: [TOKEN_IN, TOKEN_OUT],
      gasEstimate: BigInt(120_000),
    };
  });

  const result = await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    BigInt(10_000),
    TOKEN_IN,
    TOKEN_OUT,
    1,
    { maxSplits: 2, feeBps: 100 },
    makeDependencies(provider),
  );

  if (!queried.includes("9900")) {
    throw new Error(`expected net baseline query 9900, got ${queried.join(",")}`);
  }
  if (result.routing !== "split") {
    throw new Error(`expected fee-aware fixture to select split, got ${result.routing}`);
  }
  const grossTotal = result.legs.reduce(
    (sum, leg) => sum + BigInt(leg.amountIn),
    BigInt(0),
  );
  if (grossTotal !== BigInt(10_000)) {
    throw new Error(`gross legs sum to ${grossTotal}, expected 10000`);
  }
});

asyncTest("verified split whitelist bounds the default adapter query budget", async () => {
  const provider = new StubProvider(new Map(), (amountIn) => ({
    amountOut: amountIn,
    path: [TOKEN_IN, TOKEN_OUT],
    gasEstimate: 120_000n,
  }));
  const dependencies = makeDependencies(provider);
  const enumerateRoutes = dependencies.enumerateRoutes!;
  let maxAdapterQueries: number | undefined;
  dependencies.enumerateRoutes = async (...args) => {
    maxAdapterQueries = args[6]?.maxAdapterQueries;
    return enumerateRoutes(...args);
  };

  await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    {
      ...STUB_CHAIN_CONFIG,
      SPLIT_ADAPTERS: [
        ...ROUTE_ADAPTERS,
        "0x" + "25".repeat(20),
      ],
    },
    1_000n,
    TOKEN_IN,
    TOKEN_OUT,
    1,
    { maxSplits: 2 },
    dependencies,
  );

  assertEqual(maxAdapterQueries, 40, "five adapters receive an eight-hop query budget each");
});

asyncTest("explicit liquidity hubs receive a bounded budget for three complete bridge probes", async () => {
  const provider = new StubProvider(new Map(), (amountIn) => ({
    amountOut: amountIn,
    path: [TOKEN_IN, TOKEN_OUT],
    gasEstimate: 120_000n,
  }));
  const dependencies = makeDependencies(provider);
  const enumerateRoutes = dependencies.enumerateRoutes!;
  let maxAdapterQueries: number | undefined;
  dependencies.enumerateRoutes = async (...args) => {
    maxAdapterQueries = args[6]?.maxAdapterQueries;
    return enumerateRoutes(...args);
  };

  await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    {
      ...STUB_CHAIN_CONFIG,
      SPLIT_ADAPTERS: [...ROUTE_ADAPTERS, "0x" + "25".repeat(20)],
      SPLIT_BRIDGE_TOKENS: [
        STUB_CHAIN_CONFIG.WRAPPED_NATIVE,
        STUB_CHAIN_CONFIG.USD_STABLE,
        "0x" + "26".repeat(20),
      ],
    },
    1_000n,
    TOKEN_IN,
    TOKEN_OUT,
    1,
    { maxSplits: 2 },
    dependencies,
  );

  assertEqual(maxAdapterQueries, 50, "five adapters receive a bounded ten-query budget each");
});

asyncTest("single baseline is quoted before split enumeration at the same block", async () => {
  const provider = new StubProvider(new Map(), (amountIn) => ({
    amountOut: amountIn,
    path: [TOKEN_IN, TOKEN_OUT],
    gasEstimate: 120_000n,
  }));
  const dependencies = makeDependencies(provider);
  dependencies.reader = {
    getBlockNumber: async () => 77,
  } as SplitRouteReader;
  const enumerateRoutes = dependencies.enumerateRoutes!;
  dependencies.enumerateRoutes = async (...args) => {
    assertEqual(provider.findBestCalls, 1, "baseline call precedes enumeration");
    assertEqual(
      (args[6] as SplitRouteEnumeratorOptions & { blockNumber?: number }).blockNumber,
      77,
      "enumeration block",
    );
    return enumerateRoutes(...args);
  };

  await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    1_000n,
    TOKEN_IN,
    TOKEN_OUT,
    1,
    { maxSplits: 2 },
    dependencies,
  );
});

asyncTest("solver results preserve pinned route-enumeration diagnostics", async () => {
  const provider = new StubProvider(new Map(), (amountIn) => ({
    amountOut: amountIn,
    path: [TOKEN_IN, TOKEN_OUT],
    gasEstimate: 120_000n,
  }));
  const dependencies = makeDependencies(provider, [directRoute(0)]);
  const enumerateRoutes = dependencies.enumerateRoutes!;
  dependencies.enumerateRoutes = async (...args) => ({
    ...(await enumerateRoutes(...args)),
    diagnostics: {
      adapterQueries: 9,
      adapterFailures: 2,
      zeroQuotes: 3,
      queryBudgetExhausted: true,
      routesBeforeLimit: 1,
    },
  });

  const result = await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    1_000n,
    TOKEN_IN,
    TOKEN_OUT,
    1,
    { maxSplits: 3 },
    dependencies,
  ) as Awaited<ReturnType<typeof findBestSplitRouting>> & {
    routeDiagnostics?: {
      adapterQueries: number;
      adapterFailures: number;
      zeroQuotes: number;
      queryBudgetExhausted: boolean;
      routesBeforeLimit: number;
    };
  };

  assertEqual(result.routing, "single", "one route cannot produce a split");
  assertEqual(result.quoteBlock, 1, "diagnostics use the pinned quote block");
  assertEqual(result.routeDiagnostics?.adapterQueries, 9, "adapter query count");
  assertEqual(result.routeDiagnostics?.adapterFailures, 2, "adapter failure count");
  assertEqual(result.routeDiagnostics?.zeroQuotes, 3, "zero quote count");
  assertEqual(result.routeDiagnostics?.queryBudgetExhausted, true, "budget exhaustion");
});

asyncTest("solver recovers a safe baseline from enumeration when full-size findBestPath reverts", async () => {
  const provider = new StubProvider(new Map());
  const dependencies = makeDependencies(provider, [directRoute(0), directRoute(1)]);
  dependencies.quoteRoute = async (
    _reader,
    route,
    amountIn,
  ) => ({
    amounts: [amountIn.toString(), amountIn.toString()],
    path: route.path,
    adapters: route.adapters,
    gasEstimate: "120000",
  });

  const result = await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    1_000n,
    TOKEN_IN,
    TOKEN_OUT,
    1,
    { maxSplits: 2, minSavingsBps: 0, selectionPolicy: "best-effort" },
    dependencies,
  ) as Awaited<ReturnType<typeof findBestSplitRouting>> & {
    singleBaselineSource?: string;
  };

  assertEqual(result.routing, "split", "enumerated routes remain available to the solver");
  assertEqual(result.singleBaselineSource, "enumerated-route", "recovered baseline provenance");
  assertEqual(result.economics?.single.grossOutput, "900", "best full-size enumerated route is the baseline");
  assertEqual(result.quoteBlock, 1, "recovered baseline and split use the enumeration block");
  assertEqual(provider.findBestCalls, 1, "failed full-size baseline is not retried");
});

asyncTest("solver surfaces route-enumeration errors on its safe single fallback", async () => {
  const provider = new StubProvider(new Map(), (amountIn) => ({
    amountOut: amountIn,
    path: [TOKEN_IN, TOKEN_OUT],
    gasEstimate: 120_000n,
  }));
  const dependencies = makeDependencies(provider);
  dependencies.enumerateRoutes = async () => {
    throw new Error("configured split adapter index 16 reverted");
  };

  const result = await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    1_000n,
    TOKEN_IN,
    TOKEN_OUT,
    1,
    { maxSplits: 2 },
    dependencies,
  ) as Awaited<ReturnType<typeof findBestSplitRouting>> & {
    routeEnumerationError?: string;
    singleBaselineSource?: string;
  };

  assertEqual(result.routing, "single", "existing single fallback is preserved");
  assertEqual(result.selectionReason, "ROUTE_ENUMERATION_UNAVAILABLE", "fallback reason");
  assertEqual(
    result.routeEnumerationError,
    "configured split adapter index 16 reverted",
    "enumeration failure is visible to callers",
  );
  assertEqual(result.singleBaselineSource, "findBestPath", "normal baseline provenance");
});

asyncTest("maxSplits=3 jointly ranks a 40/30/30 portfolio above a valid two-leg split", async () => {
  const provider = new StubProvider(new Map(), (amountIn) => ({
    amountOut: amountIn === 1_000n ? 900n : amountIn,
    path: [TOKEN_IN, TOKEN_OUT],
    gasEstimate: 120_000n,
  }));
  const dependencies = makeDependencies(provider);
  dependencies.quoteRoute = async (
    _reader,
    route,
    amountIn,
  ) => {
    const routeIndex = ROUTE_ADAPTERS.indexOf(route.adapters[0]);
    const capacity = [400n, 300n, 300n][routeIndex];
    if (capacity === undefined) throw new Error(`unexpected route ${route.routeId}`);
    const amountOut = amountIn <= capacity
      ? amountIn * 11n / 10n
      : amountIn * 8n / 10n;
    return {
      amounts: [amountIn.toString(), amountOut.toString()],
      path: route.path,
      adapters: route.adapters,
      gasEstimate: "120000",
    };
  };

  const result = await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    1_000n,
    TOKEN_IN,
    TOKEN_OUT,
    1,
    { maxSplits: 3, minSavingsBps: 0, slippageBps: 0 },
    dependencies,
  );

  assertEqual(result.routing, "split", "joint search routing");
  assertEqual(result.estimatedOut, "1100", "three-leg capacity-aware output");
  assertEqual(result.legs.length, 3, "three-leg winner");
  assertEqual(
    result.legs.map((leg) => leg.shareBps).join("/"),
    "4000/3000/3000",
    "winning three-leg allocation",
  );
});

asyncTest("joint search reuses 10-percent route curves within the default quote budget", async () => {
  const provider = new StubProvider(new Map(), (amountIn) => ({
    amountOut: amountIn === 1_000n ? 1_000n : amountIn + 10n,
    path: [TOKEN_IN, TOKEN_OUT],
    gasEstimate: 120_000n,
  }));
  const dependencies = makeDependencies(provider);
  const quoteRoute = dependencies.quoteRoute!;
  const quoteKeys: string[] = [];
  dependencies.quoteRoute = async (...args) => {
    quoteKeys.push(`${args[1].routeId}|${args[2]}`);
    return quoteRoute(...args);
  };

  const result = await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    1_000n,
    TOKEN_IN,
    TOKEN_OUT,
    1,
    { maxSplits: 3, minSavingsBps: 0 },
    dependencies,
  );

  const uniqueKeys = new Set(quoteKeys);
  assertEqual(uniqueKeys.size, quoteKeys.length, "route/amount quotes are cached");
  for (const route of [directRoute(0), directRoute(1), directRoute(2)]) {
    for (let amount = 100; amount <= 900; amount += 100) {
      if (!uniqueKeys.has(`${route.routeId}|${amount}`)) {
        throw new Error(`missing reusable curve quote ${route.routeId}|${amount}`);
      }
    }
  }
  if (quoteKeys.length > 40) {
    throw new Error(`default joint search used ${quoteKeys.length} quotes, expected at most 40`);
  }
  if (result.candidatesEvaluated <= quoteKeys.length) {
    throw new Error(
      `expected local portfolio evaluation reuse; candidates=${result.candidatesEvaluated}, quotes=${quoteKeys.length}`,
    );
  }
});

asyncTest("best-effort preview returns a valid split even when it is not beneficial", async () => {
  const responses = new Map<string, StubResponse>([
    ["1000", { amountOut: 1_000n, path: [TOKEN_IN, TOKEN_OUT], gasEstimate: 100n }],
    ["500", { amountOut: 450n, path: [TOKEN_IN, TOKEN_OUT], gasEstimate: 100n }],
    ["600", { amountOut: 540n, path: [TOKEN_IN, TOKEN_OUT], gasEstimate: 100n }],
    ["400", { amountOut: 360n, path: [TOKEN_IN, TOKEN_OUT], gasEstimate: 100n }],
  ]);
  const provider = new StubProvider(responses);

  const result = await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    1_000n,
    TOKEN_IN,
    TOKEN_OUT,
    1,
    {
      maxSplits: 2,
      minSavingsBps: 10,
      slippageBps: 0,
      selectionPolicy: "best-effort",
    },
    makeDependencies(provider),
  );

  assertEqual(result.routing, "split", "best-effort preview routing");
  assertEqual(result.estimatedOut, "900", "highest structurally valid split output");
  assertEqual(result.splitSavingsBps, -1_000, "negative gross savings is explicit");
  assertEqual(result.economics?.beneficial, false, "non-beneficial metadata");
});

asyncTest("fast allocations preserve the configured minimum leg share", async () => {
  const provider = new StubProvider(new Map(), (amountIn) => ({
    amountOut: amountIn === 1_000n ? 1_000n : amountIn + 10n,
    path: [TOKEN_IN, TOKEN_OUT],
    gasEstimate: 120_000n,
  }));
  const dependencies = makeDependencies(provider);
  const quoteRoute = dependencies.quoteRoute!;
  const allocationAmounts = new Set<string>();
  dependencies.quoteRoute = async (...args) => {
    allocationAmounts.add(args[2].toString());
    return quoteRoute(...args);
  };

  await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    1_000n,
    TOKEN_IN,
    TOKEN_OUT,
    1,
    { maxSplits: 2, minSavingsBps: 0, minLegShareBps: 5_000 },
    dependencies,
  );

  assertEqual(
    [...allocationAmounts].sort().join(","),
    "500",
    "only the 50/50 allocation satisfies a 5000-bps leg minimum",
  );
});

asyncTest("allocation requotes use the configured bounded concurrency", async () => {
  const provider = new StubProvider(new Map(), (amountIn) => ({
    amountOut: amountIn === 1_000n ? 1_000n : amountIn + 10n,
    path: [TOKEN_IN, TOKEN_OUT],
    gasEstimate: 120_000n,
  }));
  const dependencies = makeDependencies(
    provider,
    [directRoute(0), directRoute(1), directRoute(2), directRoute(3)],
  );
  let active = 0;
  let maxActive = 0;
  dependencies.quoteRoute = async (
    _reader,
    route,
    amountIn,
  ) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active--;
    return {
      amounts: [amountIn.toString(), (amountIn + 10n).toString()],
      path: route.path,
      adapters: route.adapters,
      gasEstimate: "120000",
    };
  };

  await findBestSplitRouting(
    provider as unknown as ethers.Provider,
    STUB_CHAIN_CONFIG,
    1_000n,
    TOKEN_IN,
    TOKEN_OUT,
    1,
    {
      maxSplits: 2,
      minSavingsBps: 0,
      maxConcurrentQueries: 3,
    },
    dependencies,
  );

  assertEqual(maxActive, 3, "allocation quote concurrency");
});

// ─── Wait for async tests then summarise ──────────────────────────────────────

Promise.all(pendingTests).then(() => {
  console.log(`\n─── splitSolver tests ──────────────────────────────────────────`);
  console.log(`Run:    ${testsRun}`);
  console.log(`Passed: ${testsPassed}`);
  console.log(`Failed: ${testsRun - testsPassed}`);
  if (failures.length > 0) {
    console.log("\nFailures:");
    for (const f of failures) console.log(f);
    process.exit(1);
  }
  console.log("\nAll splitSolver tests passed.");
}).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
