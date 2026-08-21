import assert from "node:assert/strict";
import type { ChainConfig } from "../types.js";
import { ETH_ROUTER_ABI } from "./abi.js";

type EnumeratorModule = typeof import("./splitRouteEnumerator.js");
type SplitRouteReader = import("./splitRouteEnumerator.js").SplitRouteReader;
type SplitAdapterQuery = {
  amountIn: bigint;
  tokenIn: string;
  tokenOut: string;
  adapterIndex: number;
};

const TOKEN_IN = "0x0000000000000000000000000000000000000001";
const TOKEN_OUT = "0x0000000000000000000000000000000000000002";
const MID_A = "0x0000000000000000000000000000000000000003";
const MID_B = "0x0000000000000000000000000000000000000004";
const ADAPTER_A = "0x0000000000000000000000000000000000000011";
const ADAPTER_B = "0x0000000000000000000000000000000000000012";

const CHAIN: ChainConfig = {
  chainId: 42161,
  name: "arbitrum-enumerator-test",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrl: "stub",
  ROUTER_ADDRESS: "0x00000000000000000000000000000000000000ff",
  NATIVE_ADDRESS: "0x00000000000000000000000000000000000000ee",
  WRAPPED_NATIVE: TOKEN_OUT,
  USD_STABLE: TOKEN_IN,
  USD_STABLE_DECIMALS: 6,
  STABLE_TOKENS: [TOKEN_IN],
  TRUSTED_TOKENS: [TOKEN_IN, TOKEN_OUT, MID_A],
  ADAPTERS: [ADAPTER_A],
  nativeSwapFns: {
    fromNative: "swapNoSplitFromETH",
    toNative: "swapNoSplitToETH",
  },
  routerAbi: ETH_ROUTER_ABI,
};

function quoteKey(
  amountIn: bigint,
  tokenIn: string,
  tokenOut: string,
  adapterIndex: number,
): string {
  return [
    amountIn.toString(),
    tokenIn.toLowerCase(),
    tokenOut.toLowerCase(),
    adapterIndex,
  ].join("|");
}

class FakeReader implements SplitRouteReader {
  readonly blockNumber = 123456;
  readonly adapters = [ADAPTER_A, ADAPTER_B];
  readonly trustedTokens = [MID_A, MID_B];
  readonly calls: Array<{ method: string; blockTag: number }> = [];
  readonly quoteCalls: string[] = [];
  readonly batchSizes: number[] = [];
  readonly quotes = new Map<string, bigint>();
  readonly failingAdapters = new Set<number>();
  registryConcurrencyLimit: number | undefined;
  activeRegistryQueries = 0;
  maxActiveRegistryQueries = 0;
  activeQueries = 0;
  maxActiveQueries = 0;

  constructor() {
    this.setQuote(1000n, TOKEN_IN, TOKEN_OUT, 0, 900n);
    this.setQuote(1000n, TOKEN_IN, MID_A, 0, 990n);
    this.setQuote(1000n, TOKEN_IN, MID_B, 0, 980n);
    this.setQuote(990n, MID_A, TOKEN_OUT, 0, 950n);
    this.setQuote(990n, MID_A, MID_B, 0, 970n);
    this.setQuote(980n, MID_B, TOKEN_OUT, 0, 930n);
    this.setQuote(970n, MID_B, TOKEN_OUT, 0, 960n);

    this.setQuote(1000n, TOKEN_IN, TOKEN_OUT, 1, 850n);
    this.setQuote(1000n, TOKEN_IN, MID_A, 1, 900n);
    this.setQuote(1000n, TOKEN_IN, MID_B, 1, 890n);
  }

  setQuote(
    amountIn: bigint,
    tokenIn: string,
    tokenOut: string,
    adapterIndex: number,
    amountOut: bigint,
  ): void {
    this.quotes.set(
      quoteKey(amountIn, tokenIn, tokenOut, adapterIndex),
      amountOut,
    );
  }

  async getBlockNumber(): Promise<number> {
    return this.blockNumber;
  }

  async getAdaptersCount(blockTag: number): Promise<number> {
    this.calls.push({ method: "adaptersCount", blockTag });
    return this.adapters.length;
  }

  async getAdapter(index: number, blockTag: number): Promise<string> {
    this.calls.push({ method: `adapter:${index}`, blockTag });
    this.activeRegistryQueries++;
    this.maxActiveRegistryQueries = Math.max(
      this.maxActiveRegistryQueries,
      this.activeRegistryQueries,
    );
    try {
      if (
        this.registryConcurrencyLimit !== undefined
        && this.activeRegistryQueries > this.registryConcurrencyLimit
      ) {
        throw new Error("registry RPC batch limit exceeded");
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
      return this.adapters[index];
    } finally {
      this.activeRegistryQueries--;
    }
  }

  async getTrustedTokensCount(blockTag: number): Promise<number> {
    this.calls.push({ method: "trustedTokensCount", blockTag });
    return this.trustedTokens.length;
  }

  async getTrustedToken(index: number, blockTag: number): Promise<string> {
    this.calls.push({ method: `trustedToken:${index}`, blockTag });
    this.activeRegistryQueries++;
    this.maxActiveRegistryQueries = Math.max(
      this.maxActiveRegistryQueries,
      this.activeRegistryQueries,
    );
    try {
      if (
        this.registryConcurrencyLimit !== undefined
        && this.activeRegistryQueries > this.registryConcurrencyLimit
      ) {
        throw new Error("registry RPC batch limit exceeded");
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
      return this.trustedTokens[index];
    } finally {
      this.activeRegistryQueries--;
    }
  }

  async queryAdapter(
    amountIn: bigint,
    tokenIn: string,
    tokenOut: string,
    adapterIndex: number,
    blockTag: number,
  ): Promise<bigint> {
    const key = quoteKey(amountIn, tokenIn, tokenOut, adapterIndex);
    this.calls.push({ method: `query:${key}`, blockTag });
    this.quoteCalls.push(key);
    this.activeQueries++;
    this.maxActiveQueries = Math.max(this.maxActiveQueries, this.activeQueries);
    await new Promise((resolve) => setTimeout(resolve, 1));
    this.activeQueries--;
    if (this.failingAdapters.has(adapterIndex)) {
      throw new Error(`adapter ${adapterIndex} reverted`);
    }
    return this.quotes.get(key) ?? 0n;
  }

  async queryAdapters(
    queries: SplitAdapterQuery[],
    blockTag: number,
  ): Promise<Array<bigint | null>> {
    this.batchSizes.push(queries.length);
    return Promise.all(queries.map(async (query) => {
      try {
        return await this.queryAdapter(
          query.amountIn,
          query.tokenIn,
          query.tokenOut,
          query.adapterIndex,
          blockTag,
        );
      } catch {
        return null;
      }
    }));
  }
}

async function loadEnumerator(): Promise<Partial<EnumeratorModule>> {
  try {
    return await import("./splitRouteEnumerator.js");
  } catch {
    return {};
  }
}

async function main(): Promise<void> {
  const module = await loadEnumerator();
  assert.equal(
    typeof module.enumerateSplitRoutes,
    "function",
    "enumerateSplitRoutes must be implemented",
  );
  const { enumerateSplitRoutes } = module as EnumeratorModule;

  const reader = new FakeReader();
  reader.failingAdapters.add(1);
  const result = await enumerateSplitRoutes(
    {} as never,
    CHAIN,
    1000n,
    TOKEN_IN,
    TOKEN_OUT,
    3,
    {
      reader,
      maxConcurrentQueries: 2,
      maxAdapterQueries: 40,
      topAdaptersPerHop: 1,
      maxRoutes: 10,
    },
  );

  assert.equal(result.blockNumber, reader.blockNumber);
  assert.deepEqual(result.registry.adapters, reader.adapters);
  assert.deepEqual(result.registry.trustedTokens, reader.trustedTokens);
  assert.equal(result.diagnostics.adapterFailures > 0, true);
  assert.equal(reader.batchSizes.length > 0, true, "adapter discovery uses batched quotes");
  assert.equal(reader.maxActiveQueries <= 2, true, "concurrency is bounded");
  assert.equal(
    reader.calls.every((call) => call.blockTag === reader.blockNumber),
    true,
    "every registry and adapter call uses the pinned block",
  );

  const paths = result.routes.map((route) => route.path.join(">").toLowerCase());
  assert.equal(paths.includes(`${TOKEN_IN}>${TOKEN_OUT}`), true, "direct route");
  assert.equal(
    paths.includes(`${TOKEN_IN}>${MID_A}>${TOKEN_OUT}`),
    true,
    "one-intermediate route",
  );
  assert.equal(
    paths.some((path) => path.split(">").length > 3),
    false,
    "fast discovery never explores more than one intermediate token",
  );
  for (const route of result.routes) {
    assert.equal(new Set(route.path.map((token) => token.toLowerCase())).size, route.path.length);
    assert.equal(route.path.at(-1)?.toLowerCase(), TOKEN_OUT);
    assert.equal(route.amounts.length, route.path.length);
    assert.equal(route.adapters.length, route.path.length - 1);
  }
  assert.equal(
    new Set(result.routes.map((route) => route.routeId)).size,
    result.routes.length,
    "route identities are unique",
  );
  assert.equal(result.routes[0].expectedOut, "950", "routes rank by output");

  assert.deepEqual(result.registry.drift.configuredAdaptersMissingOnchain, []);
  assert.deepEqual(result.registry.drift.onchainAdaptersMissingConfig, [ADAPTER_B]);
  assert.deepEqual(
    result.registry.drift.configuredTrustedTokensMissingOnchain.sort(),
    [TOKEN_IN, TOKEN_OUT].sort(),
  );
  assert.deepEqual(result.registry.drift.onchainTrustedTokensMissingConfig, [MID_B]);

  const cappedRegistryReader = new FakeReader();
  cappedRegistryReader.registryConcurrencyLimit = 2;
  await enumerateSplitRoutes(
    {} as never,
    CHAIN,
    1000n,
    TOKEN_IN,
    TOKEN_OUT,
    2,
    {
      reader: cappedRegistryReader,
      maxAdapterQueries: 40,
      maxConcurrentQueries: 2,
      maxRoutes: 4,
    },
  );
  assert.equal(
    cappedRegistryReader.maxActiveRegistryQueries <= 2,
    true,
    "registry reads share the configured concurrency limit",
  );

  const pinnedReader = new FakeReader();
  pinnedReader.getBlockNumber = async () => {
    throw new Error("enumerator must reuse the supplied block");
  };
  const pinned = await enumerateSplitRoutes(
    {} as never,
    CHAIN,
    1000n,
    TOKEN_IN,
    TOKEN_OUT,
    2,
    {
      reader: pinnedReader,
      blockNumber: pinnedReader.blockNumber,
      maxAdapterQueries: 40,
      maxConcurrentQueries: 2,
      maxRoutes: 4,
    } as any,
  );
  assert.equal(pinned.blockNumber, pinnedReader.blockNumber);

  const directReader = new FakeReader();
  const directFirst = await enumerateSplitRoutes(
    {} as never,
    CHAIN,
    1000n,
    TOKEN_IN,
    TOKEN_OUT,
    3,
    {
      reader: directReader,
      maxAdapterQueries: 40,
      maxConcurrentQueries: 2,
      topAdaptersPerHop: 2,
      maxRoutes: 10,
    },
  );
  assert.equal(
    directFirst.routes.filter((route) => route.path.length === 2).length,
    2,
    "both direct adapter routes are retained",
  );
  assert.equal(
    directReader.quoteCalls.some((key) => {
      const [, tokenIn, tokenOut] = key.split("|");
      return tokenIn === TOKEN_IN && tokenOut !== TOKEN_OUT;
    }),
    true,
    "bridge-token discovery still runs when two direct routes exist",
  );
  assert.equal(
    directFirst.routes.some((route) => route.path.length > 2),
    true,
    "direct and bridge routes compete in the same ranked candidate set",
  );

  const configuredHubReader = new FakeReader();
  const configuredHubs = await enumerateSplitRoutes(
    {} as never,
    {
      ...CHAIN,
      SPLIT_BRIDGE_TOKENS: [TOKEN_IN, TOKEN_OUT, MID_B],
    } as ChainConfig,
    1000n,
    TOKEN_IN,
    TOKEN_OUT,
    3,
    {
      reader: configuredHubReader,
      maxAdapterQueries: 40,
      maxConcurrentQueries: 2,
      topAdaptersPerHop: 2,
      maxRoutes: 10,
    },
  );
  assert.equal(
    configuredHubs.routes.some((route) => route.path.includes(MID_B)),
    true,
    "configured liquidity hub is explored",
  );
  assert.equal(
    configuredHubs.routes.some((route) => route.path.includes(MID_A)),
    false,
    "unconfigured trusted tokens are not explored as liquidity hubs",
  );
  assert.equal(
    configuredHubReader.quoteCalls.some((key) => key.toLowerCase().includes(MID_A)),
    false,
    "input/output hubs are excluded and the configured list controls bridge queries",
  );

  const whitelistReader = new FakeReader();
  whitelistReader.failingAdapters.add(1);
  const whitelistChain = {
    ...CHAIN,
    SPLIT_ADAPTERS: [ADAPTER_A],
  };
  const whitelisted = await enumerateSplitRoutes(
    {} as never,
    whitelistChain,
    1000n,
    TOKEN_IN,
    TOKEN_OUT,
    2,
    {
      reader: whitelistReader,
      maxAdapterQueries: 40,
      maxConcurrentQueries: 2,
      topAdaptersPerHop: 1,
      maxRoutes: 10,
    },
  );
  assert.equal(whitelistReader.quoteCalls.length > 0, true);
  assert.equal(
    whitelistReader.quoteCalls.every((key) => key.endsWith("|0")),
    true,
    "split discovery only queries configured whitelist adapters",
  );
  assert.equal(
    whitelisted.diagnostics.adapterFailures,
    0,
    "an unlisted reverting adapter is never queried",
  );
  assert.deepEqual(
    whitelistReader.calls
      .filter((call) => call.method.startsWith("adapter:"))
      .map((call) => call.method),
    ["adapter:0"],
    "allowlist validation reads only configured adapter indexes",
  );
  assert.equal(
    whitelistReader.calls.some((call) =>
      call.method === "trustedTokensCount"
      || call.method.startsWith("trustedToken:")
    ),
    false,
    "allowlist validation skips the unused on-chain trusted-token registry",
  );
  assert.equal(
    whitelisted.registry.validationScope,
    "split-allowlist",
    "registry diagnostics disclose the reduced validation scope",
  );

  const budgetReader = new FakeReader();
  const budgeted = await enumerateSplitRoutes(
    {} as never,
    { ...CHAIN, ADAPTERS: [...budgetReader.adapters], TRUSTED_TOKENS: [...budgetReader.trustedTokens] },
    1000n,
    TOKEN_IN,
    TOKEN_OUT,
    3,
    {
      reader: budgetReader,
      maxAdapterQueries: 3,
      maxConcurrentQueries: 1,
      topAdaptersPerHop: 1,
      maxRoutes: 10,
    },
  );
  assert.equal(
    budgetReader.quoteCalls.length <= 3,
    true,
    "query budget is never exceeded",
  );
  assert.equal(
    budgeted.diagnostics.queryBudgetExhausted,
    true,
    "bridge exploration respects and reports the shared query budget",
  );

  const emptyReader = new FakeReader();
  emptyReader.adapters.splice(0);
  await assert.rejects(
    () => enumerateSplitRoutes(
      {} as never,
      CHAIN,
      1000n,
      TOKEN_IN,
      TOKEN_OUT,
      2,
      { reader: emptyReader },
    ),
    /on-chain adapter registry is empty/i,
  );

  const failedReader = new FakeReader();
  failedReader.failingAdapters.add(0);
  failedReader.failingAdapters.add(1);
  await assert.rejects(
    () => enumerateSplitRoutes(
      {} as never,
      CHAIN,
      1000n,
      TOKEN_IN,
      TOKEN_OUT,
      1,
      {
        reader: failedReader,
        maxAdapterQueries: 20,
        topAdaptersPerHop: 1,
      },
    ),
    /all adapter queries failed/i,
  );

  assert.equal(
    typeof (module as Partial<EnumeratorModule> & { createBatchedSplitRouteReader?: unknown })
      .createBatchedSplitRouteReader,
    "function",
    "batched split reader must be exported",
  );
  const { createBatchedSplitRouteReader } = module as EnumeratorModule & {
    createBatchedSplitRouteReader: (
      reader: SplitRouteReader,
      maxBatchSize?: number,
    ) => SplitRouteReader;
  };

  const microbatchReader = new FakeReader();
  const microbatched = createBatchedSplitRouteReader(microbatchReader, 8);
  const microbatchOutputs = await Promise.all([
    microbatched.queryAdapter(1000n, TOKEN_IN, TOKEN_OUT, 0, 123456),
    microbatched.queryAdapter(1000n, TOKEN_IN, MID_A, 0, 123456),
    microbatched.queryAdapter(1000n, TOKEN_IN, MID_B, 0, 123456),
  ]);
  assert.deepEqual(microbatchOutputs, [900n, 990n, 980n]);
  assert.deepEqual(
    microbatchReader.batchSizes,
    [3],
    "concurrent allocation re-quotes are coalesced into one RPC batch",
  );

  class BatchLimitedReader extends FakeReader {
    activeBatches = 0;
    maxActiveBatches = 0;

    override async queryAdapters(
      queries: SplitAdapterQuery[],
      blockTag: number,
    ): Promise<Array<bigint | null>> {
      this.batchSizes.push(queries.length);
      this.activeBatches++;
      this.maxActiveBatches = Math.max(this.maxActiveBatches, this.activeBatches);
      try {
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (queries.length > 1) throw new Error("RPC batch payload too large");
        const query = queries[0];
        return [await this.queryAdapter(
          query.amountIn,
          query.tokenIn,
          query.tokenOut,
          query.adapterIndex,
          blockTag,
        )];
      } finally {
        this.activeBatches--;
      }
    }
  }

  const limitedReader = new BatchLimitedReader();
  const retried = createBatchedSplitRouteReader(limitedReader, 8);
  const retryOutputs = await Promise.all([
    retried.queryAdapter(1000n, TOKEN_IN, TOKEN_OUT, 0, 123456),
    retried.queryAdapter(1000n, TOKEN_IN, MID_A, 0, 123456),
    retried.queryAdapter(1000n, TOKEN_IN, MID_B, 0, 123456),
  ]);
  assert.deepEqual(retryOutputs, [900n, 990n, 980n]);
  assert.equal(limitedReader.batchSizes[0], 3, "retry begins with the full batch");
  assert.equal(
    limitedReader.batchSizes.some((size) => size > 1 && size < 3),
    true,
    "failed batch is retried at a smaller size",
  );
  assert.equal(
    limitedReader.maxActiveBatches,
    1,
    "smaller-batch retries do not fan out concurrent RPC requests",
  );

  console.log("splitRouteEnumerator: registry, routing, and budget tests passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
