import { ethers, type Provider } from "ethers";
import type { ChainConfig, PathResult } from "../types.js";
import { validateSplitRoute } from "./splitSafety.js";

export interface SplitAdapterQuery {
  amountIn: bigint;
  tokenIn: string;
  tokenOut: string;
  adapterIndex: number;
}

export interface SplitRouteReader {
  getBlockNumber(): Promise<number>;
  getAdaptersCount(blockTag: number): Promise<number>;
  getAdapter(index: number, blockTag: number): Promise<string>;
  getTrustedTokensCount(blockTag: number): Promise<number>;
  getTrustedToken(index: number, blockTag: number): Promise<string>;
  queryAdapter(
    amountIn: bigint,
    tokenIn: string,
    tokenOut: string,
    adapterIndex: number,
    blockTag: number,
  ): Promise<bigint>;
  /** Optional provider-level batch path. Null marks a failed individual call. */
  queryAdapters?(
    queries: SplitAdapterQuery[],
    blockTag: number,
  ): Promise<Array<bigint | null>>;
}

export interface RegistryDrift {
  configuredAdaptersMissingOnchain: string[];
  onchainAdaptersMissingConfig: string[];
  configuredTrustedTokensMissingOnchain: string[];
  onchainTrustedTokensMissingConfig: string[];
}

export interface SplitRegistrySnapshot {
  blockNumber: number;
  adapters: string[];
  trustedTokens: string[];
  /** Whether the complete registry or only configured split indexes were read. */
  validationScope?: "full" | "split-allowlist";
  drift: RegistryDrift;
}

export interface AdapterHopQuote {
  adapter: string;
  adapterIndex: number;
  tokenIn: string;
  tokenOut: string;
  amountIn: string;
  amountOut: string;
  sourceId: string;
}

export interface SplitRouteCandidate {
  routeId: string;
  path: string[];
  adapters: string[];
  amounts: string[];
  sourceIds: string[];
  expectedOut: string;
  hops: AdapterHopQuote[];
}

export interface SplitRouteDiagnostics {
  adapterQueries: number;
  adapterFailures: number;
  zeroQuotes: number;
  queryBudgetExhausted: boolean;
  routesBeforeLimit: number;
}

export interface SplitRouteEnumerationResult {
  blockNumber: number;
  registry: SplitRegistrySnapshot;
  routes: SplitRouteCandidate[];
  diagnostics: SplitRouteDiagnostics;
}

export interface SplitRouteEnumeratorOptions {
  reader?: SplitRouteReader;
  /** Reuse a caller-pinned block instead of reading another latest block. */
  blockNumber?: number;
  maxConcurrentQueries?: number;
  maxAdapterQueries?: number;
  topAdaptersPerHop?: number;
  maxRoutes?: number;
}

function normalizedAddress(address: string, field: string): string {
  const normalized = address.trim().toLowerCase();
  if (!ethers.isAddress(normalized) || normalized === ethers.ZeroAddress) {
    throw new Error(`splitRouteEnumerator: ${field} is not a non-zero address: ${address}`);
  }
  return normalized;
}

function uniqueAddresses(addresses: string[], field: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (let index = 0; index < addresses.length; index++) {
    const address = normalizedAddress(addresses[index], `${field}[${index}]`);
    if (seen.has(address)) continue;
    seen.add(address);
    result.push(address);
  }
  return result;
}

function difference(left: string[], right: string[]): string[] {
  const rightSet = new Set(right);
  return left.filter((entry) => !rightSet.has(entry));
}

const MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11";
const MULTICALL3_ABI = [
  "function aggregate3(tuple(address target,bool allowFailure,bytes callData)[] calls) payable returns (tuple(bool success,bytes returnData)[] returnData)",
];
const batchedReaders = new WeakSet<SplitRouteReader>();

class OnchainSplitRouteReader implements SplitRouteReader {
  private readonly contract: ethers.Contract;
  private readonly multicall: ethers.Contract;

  constructor(
    private readonly provider: Provider,
    chainConfig: ChainConfig,
  ) {
    if (!chainConfig.routerAbi) {
      throw new Error(`splitRouteEnumerator: ${chainConfig.name} is missing routerAbi`);
    }
    this.contract = new ethers.Contract(
      chainConfig.ROUTER_ADDRESS,
      chainConfig.routerAbi as ethers.InterfaceAbi,
      provider,
    );
    this.multicall = new ethers.Contract(MULTICALL3_ADDRESS, MULTICALL3_ABI, provider);
  }

  getBlockNumber(): Promise<number> {
    return this.provider.getBlockNumber();
  }

  async getAdaptersCount(blockTag: number): Promise<number> {
    return Number(await this.contract["adaptersCount"].staticCall({ blockTag }));
  }

  async getAdapter(index: number, blockTag: number): Promise<string> {
    return String(await this.contract["ADAPTERS"].staticCall(index, { blockTag }));
  }

  async getTrustedTokensCount(blockTag: number): Promise<number> {
    return Number(await this.contract["trustedTokensCount"].staticCall({ blockTag }));
  }

  async getTrustedToken(index: number, blockTag: number): Promise<string> {
    return String(await this.contract["TRUSTED_TOKENS"].staticCall(index, { blockTag }));
  }

  async queryAdapter(
    amountIn: bigint,
    tokenIn: string,
    tokenOut: string,
    adapterIndex: number,
    blockTag: number,
  ): Promise<bigint> {
    return BigInt(await this.contract["queryAdapter"].staticCall(
      amountIn,
      tokenIn,
      tokenOut,
      adapterIndex,
      { blockTag },
    ));
  }

  async queryAdapters(
    queries: SplitAdapterQuery[],
    blockTag: number,
  ): Promise<Array<bigint | null>> {
    if (queries.length === 0) return [];
    const calls = queries.map((query) => ({
      target: this.contract.target,
      allowFailure: true,
      callData: this.contract.interface.encodeFunctionData("queryAdapter", [
        query.amountIn,
        query.tokenIn,
        query.tokenOut,
        query.adapterIndex,
      ]),
    }));
    const results = await this.multicall["aggregate3"].staticCall(
      calls,
      { blockTag },
    ) as Array<{ success: boolean; returnData: string }>;
    if (results.length !== queries.length) {
      throw new Error("splitRouteEnumerator: multicall result length mismatch");
    }
    return results.map((result) => {
      if (!result.success) return null;
      try {
        return BigInt(
          this.contract.interface.decodeFunctionResult(
            "queryAdapter",
            result.returnData,
          )[0],
        );
      } catch {
        return null;
      }
    });
  }
}

/**
 * Coalesces concurrent adapter reads and retries rejected RPC batches in
 * progressively smaller groups. A final singleton failure falls back to the
 * reader's original direct query path.
 */
export function createBatchedSplitRouteReader(
  reader: SplitRouteReader,
  maxBatchSize = 16,
): SplitRouteReader {
  if (batchedReaders.has(reader) || reader.queryAdapters === undefined) return reader;
  if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1) {
    throw new Error("splitRouteEnumerator: maxBatchSize must be a positive integer");
  }

  const directFallback = async (
    query: SplitAdapterQuery,
    blockTag: number,
  ): Promise<bigint | null> => {
    try {
      return await reader.queryAdapter(
        query.amountIn,
        query.tokenIn,
        query.tokenOut,
        query.adapterIndex,
        blockTag,
      );
    } catch {
      return null;
    }
  };

  const executeBatch = async (
    queries: SplitAdapterQuery[],
    blockTag: number,
  ): Promise<Array<bigint | null>> => {
    if (queries.length === 0) return [];
    try {
      const results = await reader.queryAdapters!(queries, blockTag);
      if (results.length !== queries.length) {
        throw new Error("splitRouteEnumerator: batch result length mismatch");
      }
      const failedIndexes = results
        .map((result, index) => result === null ? index : -1)
        .filter((index) => index >= 0);
      if (failedIndexes.length === 0) return results;
      if (queries.length === 1) {
        return [await directFallback(queries[0], blockTag)];
      }
      const failedQueries = failedIndexes.map((index) => queries[index]);
      const retried = failedQueries.length === queries.length
        ? await retrySmaller(queries, blockTag)
        : await executeBatch(failedQueries, blockTag);
      const merged = [...results];
      failedIndexes.forEach((resultIndex, retryIndex) => {
        merged[resultIndex] = retried[retryIndex];
      });
      return merged;
    } catch {
      if (queries.length === 1) {
        return [await directFallback(queries[0], blockTag)];
      }
      return retrySmaller(queries, blockTag);
    }
  };

  const retrySmaller = async (
    queries: SplitAdapterQuery[],
    blockTag: number,
  ): Promise<Array<bigint | null>> => {
    const midpoint = Math.ceil(queries.length / 2);
    const left = await executeBatch(queries.slice(0, midpoint), blockTag);
    const right = await executeBatch(queries.slice(midpoint), blockTag);
    return [...left, ...right];
  };

  const queryAdapters = async (
    queries: SplitAdapterQuery[],
    blockTag: number,
  ): Promise<Array<bigint | null>> => {
    const results: Array<bigint | null> = [];
    for (let offset = 0; offset < queries.length; offset += maxBatchSize) {
      results.push(...await executeBatch(
        queries.slice(offset, offset + maxBatchSize),
        blockTag,
      ));
    }
    return results;
  };

  type PendingQuery = {
    query: SplitAdapterQuery;
    blockTag: number;
    resolve: (amountOut: bigint) => void;
    reject: (error: Error) => void;
  };
  const pending: PendingQuery[] = [];
  let flushScheduled = false;
  const flush = async (): Promise<void> => {
    flushScheduled = false;
    const queued = pending.splice(0);
    const byBlock = new Map<number, PendingQuery[]>();
    for (const item of queued) {
      const group = byBlock.get(item.blockTag) ?? [];
      group.push(item);
      byBlock.set(item.blockTag, group);
    }
    await Promise.all([...byBlock.entries()].map(async ([blockTag, group]) => {
      const outputs = await queryAdapters(group.map((item) => item.query), blockTag);
      outputs.forEach((output, index) => {
        if (output === null) {
          group[index].reject(new Error("splitRouteEnumerator: adapter query failed"));
        } else {
          group[index].resolve(output);
        }
      });
    }));
  };

  const wrapped: SplitRouteReader = {
    getBlockNumber: () => reader.getBlockNumber(),
    getAdaptersCount: (blockTag) => reader.getAdaptersCount(blockTag),
    getAdapter: (index, blockTag) => reader.getAdapter(index, blockTag),
    getTrustedTokensCount: (blockTag) => reader.getTrustedTokensCount(blockTag),
    getTrustedToken: (index, blockTag) => reader.getTrustedToken(index, blockTag),
    queryAdapters,
    queryAdapter: (
      amountIn,
      tokenIn,
      tokenOut,
      adapterIndex,
      blockTag,
    ) => new Promise<bigint>((resolve, reject) => {
      pending.push({
        query: { amountIn, tokenIn, tokenOut, adapterIndex },
        blockTag,
        resolve,
        reject,
      });
      if (!flushScheduled) {
        flushScheduled = true;
        queueMicrotask(() => void flush());
      }
    }),
  };
  batchedReaders.add(wrapped);
  return wrapped;
}

export function createOnchainSplitRouteReader(
  provider: Provider,
  chainConfig: ChainConfig,
): SplitRouteReader {
  return createBatchedSplitRouteReader(new OnchainSplitRouteReader(provider, chainConfig));
}

export async function quoteSplitRouteAtAmount(
  reader: SplitRouteReader,
  route: SplitRouteCandidate,
  amountIn: bigint,
  blockNumber: number,
): Promise<PathResult | null> {
  if (amountIn <= BigInt(0)) return null;
  if (
    route.path.length < 2
    || route.adapters.length !== route.path.length - 1
    || route.hops.length !== route.adapters.length
  ) {
    return null;
  }

  const amounts = [amountIn];
  let currentAmount = amountIn;
  for (let index = 0; index < route.hops.length; index++) {
    const hop = route.hops[index];
    if (
      hop.adapter.toLowerCase() !== route.adapters[index].toLowerCase()
      || hop.tokenIn.toLowerCase() !== route.path[index].toLowerCase()
      || hop.tokenOut.toLowerCase() !== route.path[index + 1].toLowerCase()
    ) {
      return null;
    }
    currentAmount = await reader.queryAdapter(
      currentAmount,
      route.path[index],
      route.path[index + 1],
      hop.adapterIndex,
      blockNumber,
    );
    if (currentAmount <= BigInt(0)) return null;
    amounts.push(currentAmount);
  }

  return {
    amounts: amounts.map((amount) => amount.toString()),
    path: [...route.path],
    adapters: [...route.adapters],
    gasEstimate: "0",
  };
}

async function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> {
  if (values.length === 0) return [];
  const results = new Array<R>(values.length);
  let cursor = 0;
  const workers = new Array(Math.min(concurrency, values.length))
    .fill(undefined)
    .map(async () => {
      while (true) {
        const index = cursor++;
        if (index >= values.length) return;
        results[index] = await mapper(values[index]);
      }
    });
  await Promise.all(workers);
  return results;
}

async function readRegistry(
  reader: SplitRouteReader,
  chainConfig: ChainConfig,
  blockNumber: number,
  maxConcurrentQueries: number,
): Promise<SplitRegistrySnapshot> {
  const configuredAdapters = uniqueAddresses(chainConfig.ADAPTERS ?? [], "configuredAdapters");
  const configuredTrustedTokens = uniqueAddresses(
    chainConfig.TRUSTED_TOKENS ?? [],
    "configuredTrustedTokens",
  );
  const configuredSplitAdapters = chainConfig.SPLIT_ADAPTERS === undefined
    ? undefined
    : uniqueAddresses(chainConfig.SPLIT_ADAPTERS, "splitAdapters");
  const configuredSplitIndexes = configuredSplitAdapters?.map((adapter) =>
    configuredAdapters.indexOf(adapter)
  );
  if (
    configuredSplitAdapters !== undefined
    && configuredSplitIndexes !== undefined
    && configuredSplitIndexes.every((index) => index >= 0)
  ) {
    const adaptersCount = await reader.getAdaptersCount(blockNumber);
    if (!Number.isInteger(adaptersCount) || adaptersCount <= 0) {
      throw new Error("splitRouteEnumerator: on-chain adapter registry is empty");
    }
    if (adaptersCount > 256) {
      throw new Error(
        `splitRouteEnumerator: adapter count ${adaptersCount} exceeds uint8 queryAdapter capacity`,
      );
    }
    if (configuredSplitIndexes.some((index) => index >= adaptersCount)) {
      throw new Error("splitRouteEnumerator: configured split adapter index is not deployed");
    }
    const deployedSplitAdapters = await mapWithConcurrency(
      configuredSplitIndexes,
      maxConcurrentQueries,
      (index) => reader.getAdapter(index, blockNumber),
    );
    for (let index = 0; index < configuredSplitAdapters.length; index++) {
      if (
        normalizedAddress(deployedSplitAdapters[index], `onchainSplitAdapters[${index}]`)
        !== configuredSplitAdapters[index]
      ) {
        throw new Error(
          `splitRouteEnumerator: configured split adapter index ${configuredSplitIndexes[index]} does not match the deployed adapter`,
        );
      }
    }
    return {
      blockNumber,
      adapters: configuredAdapters,
      trustedTokens: configuredTrustedTokens,
      validationScope: "split-allowlist",
      drift: {
        configuredAdaptersMissingOnchain: [],
        onchainAdaptersMissingConfig: [],
        configuredTrustedTokensMissingOnchain: [],
        onchainTrustedTokensMissingConfig: [],
      },
    };
  }

  const [adaptersCount, trustedTokensCount] = await Promise.all([
    reader.getAdaptersCount(blockNumber),
    reader.getTrustedTokensCount(blockNumber),
  ]);
  if (!Number.isInteger(adaptersCount) || adaptersCount <= 0) {
    throw new Error("splitRouteEnumerator: on-chain adapter registry is empty");
  }
  if (adaptersCount > 256) {
    throw new Error(
      `splitRouteEnumerator: adapter count ${adaptersCount} exceeds uint8 queryAdapter capacity`,
    );
  }
  if (!Number.isInteger(trustedTokensCount) || trustedTokensCount < 0) {
    throw new Error("splitRouteEnumerator: invalid on-chain trusted token count");
  }

  const registryReads = [
    ...new Array(adaptersCount).fill(undefined).map((_, index) => ({
      kind: "adapter" as const,
      index,
    })),
    ...new Array(trustedTokensCount).fill(undefined).map((_, index) => ({
      kind: "trustedToken" as const,
      index,
    })),
  ];
  const registryValues = await mapWithConcurrency(
    registryReads,
    maxConcurrentQueries,
    (entry) => entry.kind === "adapter"
      ? reader.getAdapter(entry.index, blockNumber)
      : reader.getTrustedToken(entry.index, blockNumber),
  );
  const rawAdapters = registryValues.slice(0, adaptersCount);
  const rawTrustedTokens = registryValues.slice(adaptersCount);
  const adapters = uniqueAddresses(rawAdapters, "onchainAdapters");
  const trustedTokens = uniqueAddresses(rawTrustedTokens, "onchainTrustedTokens");
  if (adapters.length !== rawAdapters.length) {
    throw new Error("splitRouteEnumerator: on-chain adapter registry contains duplicates");
  }

  return {
    blockNumber,
    adapters,
    trustedTokens,
    validationScope: "full",
    drift: {
      configuredAdaptersMissingOnchain: difference(configuredAdapters, adapters),
      onchainAdaptersMissingConfig: difference(adapters, configuredAdapters),
      configuredTrustedTokensMissingOnchain: difference(
        configuredTrustedTokens,
        trustedTokens,
      ),
      onchainTrustedTokensMissingConfig: difference(
        trustedTokens,
        configuredTrustedTokens,
      ),
    },
  };
}

export async function enumerateSplitRoutes(
  provider: Provider,
  chainConfig: ChainConfig,
  amountIn: bigint,
  tokenIn: string,
  tokenOut: string,
  maxSteps = 3,
  options: SplitRouteEnumeratorOptions = {},
): Promise<SplitRouteEnumerationResult> {
  if (amountIn <= BigInt(0)) {
    throw new Error("splitRouteEnumerator: amountIn must be greater than zero");
  }
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 4) {
    throw new Error(`splitRouteEnumerator: maxSteps must be between 1 and 4: ${maxSteps}`);
  }

  const maxConcurrentQueries = options.maxConcurrentQueries
    ?? chainConfig.SPLIT_MAX_CONCURRENT_QUERIES
    ?? 4;
  const maxAdapterQueries = options.maxAdapterQueries ?? 256;
  const topAdaptersPerHop = options.topAdaptersPerHop ?? 2;
  const maxRoutes = options.maxRoutes ?? 24;
  for (const [name, value] of Object.entries({
    maxConcurrentQueries,
    maxAdapterQueries,
    topAdaptersPerHop,
    maxRoutes,
  })) {
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`splitRouteEnumerator: ${name} must be a positive integer`);
    }
  }

  const normalizedTokenIn = normalizedAddress(tokenIn, "tokenIn");
  const normalizedTokenOut = normalizedAddress(tokenOut, "tokenOut");
  if (normalizedTokenIn === normalizedTokenOut) {
    throw new Error("splitRouteEnumerator: tokenIn and tokenOut must differ");
  }

  const reader = createBatchedSplitRouteReader(
    options.reader ?? createOnchainSplitRouteReader(provider, chainConfig),
  );
  const blockNumber = options.blockNumber ?? await reader.getBlockNumber();
  const registry = await readRegistry(
    reader,
    chainConfig,
    blockNumber,
    maxConcurrentQueries,
  );
  const splitAdapterAllowlist = chainConfig.SPLIT_ADAPTERS === undefined
    ? registry.adapters
    : uniqueAddresses(chainConfig.SPLIT_ADAPTERS, "splitAdapters");
  const allowedAdapters = new Set(splitAdapterAllowlist);
  const eligibleAdapterIndexes = registry.adapters
    .map((adapter, index) => ({ adapter, index }))
    .filter(({ adapter }) => allowedAdapters.has(adapter))
    .map(({ index }) => index);
  if (eligibleAdapterIndexes.length === 0) {
    throw new Error("splitRouteEnumerator: no whitelisted split adapters are deployed");
  }
  const configuredBridgeTokens = chainConfig.SPLIT_BRIDGE_TOKENS;
  const bridgeTokens = uniqueAddresses(
    configuredBridgeTokens ?? [
      chainConfig.WRAPPED_NATIVE,
      chainConfig.USD_STABLE,
      ...(chainConfig.STABLE_TOKENS ?? []),
      ...registry.trustedTokens,
    ],
    configuredBridgeTokens === undefined ? "candidateTokens" : "splitBridgeTokens",
  ).filter((token) =>
    token !== normalizedTokenIn && token !== normalizedTokenOut
  );
  if (configuredBridgeTokens === undefined) {
    bridgeTokens.splice(2);
  }

  const diagnostics: SplitRouteDiagnostics = {
    adapterQueries: 0,
    adapterFailures: 0,
    zeroQuotes: 0,
    queryBudgetExhausted: false,
    routesBeforeLimit: 0,
  };
  const discovered = new Map<string, SplitRouteCandidate>();

  const quoteHop = async (
    currentAmount: bigint,
    currentToken: string,
    nextToken: string,
    resultLimit = topAdaptersPerHop,
  ): Promise<AdapterHopQuote[]> => {
    const remainingBudget = maxAdapterQueries - diagnostics.adapterQueries;
    if (remainingBudget <= 0) {
      diagnostics.queryBudgetExhausted = true;
      return [];
    }
    const adapterIndexes = eligibleAdapterIndexes.slice(0, remainingBudget);
    diagnostics.adapterQueries += adapterIndexes.length;
    if (adapterIndexes.length < eligibleAdapterIndexes.length) {
      diagnostics.queryBudgetExhausted = true;
    }

    const batchQueries = adapterIndexes.map((adapterIndex) => ({
      amountIn: currentAmount,
      tokenIn: currentToken,
      tokenOut: nextToken,
      adapterIndex,
    }));
    const batchOutputs = reader.queryAdapters === undefined
      ? undefined
      : await reader.queryAdapters(batchQueries, blockNumber);
    const quotes = batchOutputs === undefined
      ? await mapWithConcurrency(
        adapterIndexes,
        maxConcurrentQueries,
        async (adapterIndex): Promise<AdapterHopQuote | null> => {
          try {
            return toHopQuote(adapterIndex, await reader.queryAdapter(
              currentAmount,
              currentToken,
              nextToken,
              adapterIndex,
              blockNumber,
            ));
          } catch {
            diagnostics.adapterFailures++;
            return null;
          }
        },
      )
      : batchOutputs.map((amountOut, index) => {
        if (amountOut === null) {
          diagnostics.adapterFailures++;
          return null;
        }
        return toHopQuote(adapterIndexes[index], amountOut);
      });

    function toHopQuote(
      adapterIndex: number,
      amountOut: bigint,
    ): AdapterHopQuote | null {
      if (amountOut <= BigInt(0)) {
        diagnostics.zeroQuotes++;
        return null;
      }
      const adapter = registry.adapters[adapterIndex];
      const pair = [currentToken, nextToken].sort().join(":");
      return {
        adapter,
        adapterIndex,
        tokenIn: currentToken,
        tokenOut: nextToken,
        amountIn: currentAmount.toString(),
        amountOut: amountOut.toString(),
        sourceId: `${adapter}|${pair}`,
      };
    }

    return quotes
      .filter((quote): quote is AdapterHopQuote => quote !== null)
      .sort((left, right) => {
        const outputOrder = BigInt(right.amountOut) - BigInt(left.amountOut);
        if (outputOrder !== BigInt(0)) return outputOrder > BigInt(0) ? 1 : -1;
        return left.adapterIndex - right.adapterIndex;
      })
      .slice(0, resultLimit);
  };

  const directQuotes = await quoteHop(
    amountIn,
    normalizedTokenIn,
    normalizedTokenOut,
    maxRoutes,
  );
  for (const quote of directQuotes) {
    const validated = validateSplitRoute(
      {
        amountIn,
        expectedOut: quote.amountOut,
        amounts: [amountIn, BigInt(quote.amountOut)],
        path: [normalizedTokenIn, normalizedTokenOut],
        adapters: [quote.adapter],
      },
      normalizedTokenIn,
      normalizedTokenOut,
    );
    discovered.set(validated.routeId, {
      routeId: validated.routeId,
      path: validated.normalizedPath,
      adapters: validated.normalizedAdapters,
      amounts: [amountIn.toString(), quote.amountOut],
      sourceIds: validated.sourceIds,
      expectedOut: quote.amountOut,
      hops: [quote],
    });
  }

  if (maxSteps > 1) {
    for (const bridgeToken of bridgeTokens) {
      if (diagnostics.queryBudgetExhausted) break;
      const firstHops = await quoteHop(
        amountIn,
        normalizedTokenIn,
        bridgeToken,
      );
      for (const firstHop of firstHops) {
        if (diagnostics.queryBudgetExhausted) break;
        const secondHops = await quoteHop(
          BigInt(firstHop.amountOut),
          bridgeToken,
          normalizedTokenOut,
        );
        for (const secondHop of secondHops) {
          const amounts = [
            amountIn,
            BigInt(firstHop.amountOut),
            BigInt(secondHop.amountOut),
          ];
          const validated = validateSplitRoute(
            {
              amountIn,
              expectedOut: secondHop.amountOut,
              amounts,
              path: [normalizedTokenIn, bridgeToken, normalizedTokenOut],
              adapters: [firstHop.adapter, secondHop.adapter],
            },
            normalizedTokenIn,
            normalizedTokenOut,
          );
          discovered.set(validated.routeId, {
            routeId: validated.routeId,
            path: validated.normalizedPath,
            adapters: validated.normalizedAdapters,
            amounts: amounts.map((value) => value.toString()),
            sourceIds: validated.sourceIds,
            expectedOut: secondHop.amountOut,
            hops: [firstHop, secondHop],
          });
        }
      }
    }
  }

  const routes = [...discovered.values()].sort((left, right) => {
    const outputOrder = BigInt(right.expectedOut) - BigInt(left.expectedOut);
    if (outputOrder !== BigInt(0)) return outputOrder > BigInt(0) ? 1 : -1;
    return left.routeId.localeCompare(right.routeId);
  });
  diagnostics.routesBeforeLimit = routes.length;
  diagnostics.queryBudgetExhausted = diagnostics.queryBudgetExhausted
    || diagnostics.adapterQueries >= maxAdapterQueries;
  if (
    diagnostics.adapterQueries > 0
    && diagnostics.adapterFailures === diagnostics.adapterQueries
  ) {
    throw new Error("splitRouteEnumerator: all adapter queries failed");
  }

  return {
    blockNumber,
    registry,
    routes: routes.slice(0, maxRoutes),
    diagnostics,
  };
}
