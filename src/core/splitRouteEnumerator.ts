import { ethers, type Provider } from "ethers";
import type { ChainConfig, PathResult } from "../types.js";
import { validateSplitRoute } from "./splitSafety.js";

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

class OnchainSplitRouteReader implements SplitRouteReader {
  private readonly contract: ethers.Contract;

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
}

export function createOnchainSplitRouteReader(
  provider: Provider,
  chainConfig: ChainConfig,
): SplitRouteReader {
  return new OnchainSplitRouteReader(provider, chainConfig);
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
): Promise<SplitRegistrySnapshot> {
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

  const [rawAdapters, rawTrustedTokens] = await Promise.all([
    Promise.all(new Array(adaptersCount).fill(undefined).map((_, index) =>
      reader.getAdapter(index, blockNumber))),
    Promise.all(new Array(trustedTokensCount).fill(undefined).map((_, index) =>
      reader.getTrustedToken(index, blockNumber))),
  ]);
  const adapters = uniqueAddresses(rawAdapters, "onchainAdapters");
  const trustedTokens = uniqueAddresses(rawTrustedTokens, "onchainTrustedTokens");
  if (adapters.length !== rawAdapters.length) {
    throw new Error("splitRouteEnumerator: on-chain adapter registry contains duplicates");
  }

  const configuredAdapters = uniqueAddresses(chainConfig.ADAPTERS ?? [], "configuredAdapters");
  const configuredTrustedTokens = uniqueAddresses(
    chainConfig.TRUSTED_TOKENS ?? [],
    "configuredTrustedTokens",
  );

  return {
    blockNumber,
    adapters,
    trustedTokens,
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

interface SearchState {
  path: string[];
  adapters: string[];
  amounts: bigint[];
  hops: AdapterHopQuote[];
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

  const maxConcurrentQueries = options.maxConcurrentQueries ?? 4;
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

  const reader = options.reader ?? createOnchainSplitRouteReader(provider, chainConfig);
  const blockNumber = await reader.getBlockNumber();
  const registry = await readRegistry(reader, chainConfig, blockNumber);
  const graphTokens = uniqueAddresses(
    [...registry.trustedTokens, normalizedTokenOut],
    "candidateTokens",
  );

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
  ): Promise<AdapterHopQuote[]> => {
    const remainingBudget = maxAdapterQueries - diagnostics.adapterQueries;
    if (remainingBudget <= 0) {
      diagnostics.queryBudgetExhausted = true;
      return [];
    }
    const adapterIndexes = registry.adapters
      .map((_, index) => index)
      .slice(0, remainingBudget);
    diagnostics.adapterQueries += adapterIndexes.length;
    if (adapterIndexes.length < registry.adapters.length) {
      diagnostics.queryBudgetExhausted = true;
    }

    const quotes = await mapWithConcurrency(
      adapterIndexes,
      maxConcurrentQueries,
      async (adapterIndex): Promise<AdapterHopQuote | null> => {
        try {
          const amountOut = await reader.queryAdapter(
            currentAmount,
            currentToken,
            nextToken,
            adapterIndex,
            blockNumber,
          );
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
        } catch {
          diagnostics.adapterFailures++;
          return null;
        }
      },
    );

    return quotes
      .filter((quote): quote is AdapterHopQuote => quote !== null)
      .sort((left, right) => {
        const outputOrder = BigInt(right.amountOut) - BigInt(left.amountOut);
        if (outputOrder !== BigInt(0)) return outputOrder > BigInt(0) ? 1 : -1;
        return left.adapterIndex - right.adapterIndex;
      })
      .slice(0, topAdaptersPerHop);
  };

  const explore = async (state: SearchState): Promise<void> => {
    const stepsUsed = state.path.length - 1;
    if (stepsUsed >= maxSteps || diagnostics.queryBudgetExhausted) return;
    const currentToken = state.path[state.path.length - 1];
    const currentAmount = state.amounts[state.amounts.length - 1];
    const visited = new Set(state.path);

    for (const nextToken of graphTokens) {
      if (diagnostics.queryBudgetExhausted) return;
      if (visited.has(nextToken)) continue;
      const quotes = await quoteHop(currentAmount, currentToken, nextToken);
      for (const quote of quotes) {
        const nextState: SearchState = {
          path: [...state.path, nextToken],
          adapters: [...state.adapters, quote.adapter],
          amounts: [...state.amounts, BigInt(quote.amountOut)],
          hops: [...state.hops, quote],
        };
        if (nextToken === normalizedTokenOut) {
          const validated = validateSplitRoute(
            {
              amountIn,
              expectedOut: quote.amountOut,
              amounts: nextState.amounts,
              path: nextState.path,
              adapters: nextState.adapters,
            },
            normalizedTokenIn,
            normalizedTokenOut,
          );
          discovered.set(validated.routeId, {
            routeId: validated.routeId,
            path: validated.normalizedPath,
            adapters: validated.normalizedAdapters,
            amounts: nextState.amounts.map((value) => value.toString()),
            sourceIds: validated.sourceIds,
            expectedOut: quote.amountOut,
            hops: nextState.hops,
          });
          continue;
        }
        await explore(nextState);
      }
    }
  };

  await explore({
    path: [normalizedTokenIn],
    adapters: [],
    amounts: [amountIn],
    hops: [],
  });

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
