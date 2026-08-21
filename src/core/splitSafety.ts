import { ethers } from "ethers";

export type SplitSafetyErrorCode =
  | "INVALID_ADDRESS"
  | "INVALID_AMOUNT"
  | "INVALID_ENDPOINT"
  | "INVALID_ROUTE_SHAPE"
  | "QUOTE_MISMATCH"
  | "TOKEN_CYCLE"
  | "DUPLICATE_ROUTE"
  | "OVERLAPPING_SOURCE"
  | "INPUT_SUM_MISMATCH";

export class SplitSafetyError extends Error {
  constructor(
    public readonly code: SplitSafetyErrorCode,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "SplitSafetyError";
  }
}

export interface SplitRouteSafetyInput {
  amountIn: string | bigint;
  expectedOut: string | bigint;
  amounts: Array<string | bigint>;
  path: string[];
  adapters: string[];
}

export interface SplitPortfolioSafetyInput {
  requestedAmountIn: string | bigint;
  tokenIn: string;
  tokenOut: string;
  legs: SplitRouteSafetyInput[];
}

export interface ValidatedSplitRoute {
  routeId: string;
  sourceIds: string[];
  normalizedPath: string[];
  normalizedAdapters: string[];
}

export interface ValidatedSplitPortfolio {
  routes: ValidatedSplitRoute[];
  routeIds: string[];
  sourceIds: string[];
}

function normalizeAddress(address: string, field: string): string {
  const normalized = typeof address === "string"
    ? address.trim().toLowerCase()
    : "";
  if (!ethers.isAddress(normalized) || normalized === ethers.ZeroAddress) {
    throw new SplitSafetyError(
      "INVALID_ADDRESS",
      `${field} must be a non-zero EVM address: ${String(address)}`,
      { field, address },
    );
  }
  return normalized;
}

function positiveBigInt(
  value: string | bigint,
  field: string,
): bigint {
  let parsed: bigint;
  try {
    parsed = BigInt(value);
  } catch {
    throw new SplitSafetyError(
      "INVALID_AMOUNT",
      `${field} must be an integer greater than zero: ${String(value)}`,
      { field, value: String(value) },
    );
  }
  if (parsed <= BigInt(0)) {
    throw new SplitSafetyError(
      "INVALID_AMOUNT",
      `${field} must be greater than zero: ${String(value)}`,
      { field, value: String(value) },
    );
  }
  return parsed;
}

export function createRouteId(path: string[], adapters: string[]): string {
  const normalizedPath = path.map((address, index) =>
    normalizeAddress(address, `path[${index}]`));
  const normalizedAdapters = adapters.map((address, index) =>
    normalizeAddress(address, `adapters[${index}]`));
  return `${normalizedPath.join(">")}|${normalizedAdapters.join(">")}`;
}

export function createSourceId(
  adapter: string,
  tokenA: string,
  tokenB: string,
): string {
  const normalizedAdapter = normalizeAddress(adapter, "adapter");
  const pair = [
    normalizeAddress(tokenA, "tokenA"),
    normalizeAddress(tokenB, "tokenB"),
  ].sort();
  return `${normalizedAdapter}|${pair.join(":")}`;
}

export function validateSplitRoute(
  route: SplitRouteSafetyInput,
  expectedTokenIn?: string,
  expectedTokenOut?: string,
): ValidatedSplitRoute {
  if (route.path.length < 2) {
    throw new SplitSafetyError(
      "INVALID_ROUTE_SHAPE",
      "split route path must contain at least two tokens",
      { pathLength: route.path.length },
    );
  }
  if (route.adapters.length !== route.path.length - 1) {
    throw new SplitSafetyError(
      "INVALID_ROUTE_SHAPE",
      "split route adapters length must equal path length minus one",
      { pathLength: route.path.length, adaptersLength: route.adapters.length },
    );
  }
  if (route.amounts.length !== route.path.length) {
    throw new SplitSafetyError(
      "INVALID_ROUTE_SHAPE",
      "split route amounts length must equal path length",
      { pathLength: route.path.length, amountsLength: route.amounts.length },
    );
  }

  const grossAmountIn = positiveBigInt(route.amountIn, "amountIn");
  const expectedOut = positiveBigInt(route.expectedOut, "expectedOut");
  const quotedAmounts = route.amounts.map((amount, index) =>
    positiveBigInt(amount, `amounts[${index}]`));
  if (quotedAmounts[0] > grossAmountIn) {
    throw new SplitSafetyError(
      "QUOTE_MISMATCH",
      "split route quoted input cannot exceed its gross leg input",
      {
        grossAmountIn: grossAmountIn.toString(),
        quotedAmountIn: quotedAmounts[0].toString(),
      },
    );
  }
  if (quotedAmounts[quotedAmounts.length - 1] !== expectedOut) {
    throw new SplitSafetyError(
      "QUOTE_MISMATCH",
      "split route expected output must match its final quoted amount",
      {
        expectedOut: expectedOut.toString(),
        quotedAmountOut: quotedAmounts[quotedAmounts.length - 1].toString(),
      },
    );
  }

  const normalizedPath = route.path.map((address, index) =>
    normalizeAddress(address, `path[${index}]`));
  const normalizedAdapters = route.adapters.map((address, index) =>
    normalizeAddress(address, `adapters[${index}]`));

  if (expectedTokenIn !== undefined) {
    const normalizedTokenIn = normalizeAddress(expectedTokenIn, "tokenIn");
    if (normalizedPath[0] !== normalizedTokenIn) {
      throw new SplitSafetyError(
        "INVALID_ENDPOINT",
        "split route does not start with the requested input token",
        { expected: normalizedTokenIn, actual: normalizedPath[0] },
      );
    }
  }
  if (expectedTokenOut !== undefined) {
    const normalizedTokenOut = normalizeAddress(expectedTokenOut, "tokenOut");
    if (normalizedPath[normalizedPath.length - 1] !== normalizedTokenOut) {
      throw new SplitSafetyError(
        "INVALID_ENDPOINT",
        "split route does not end with the requested output token",
        {
          expected: normalizedTokenOut,
          actual: normalizedPath[normalizedPath.length - 1],
        },
      );
    }
  }

  const visited = new Set<string>();
  for (const token of normalizedPath) {
    if (visited.has(token)) {
      throw new SplitSafetyError(
        "TOKEN_CYCLE",
        `split route repeats token ${token}`,
        { token, path: normalizedPath },
      );
    }
    visited.add(token);
  }

  const sourceIds = normalizedAdapters.map((adapter, index) =>
    createSourceId(adapter, normalizedPath[index], normalizedPath[index + 1]));

  return {
    routeId: createRouteId(normalizedPath, normalizedAdapters),
    sourceIds,
    normalizedPath,
    normalizedAdapters,
  };
}

export function validateSplitPortfolio(
  portfolio: SplitPortfolioSafetyInput,
): ValidatedSplitPortfolio {
  if (portfolio.legs.length < 2) {
    throw new SplitSafetyError(
      "INVALID_ROUTE_SHAPE",
      "a split portfolio must contain at least two legs",
      { legs: portfolio.legs.length },
    );
  }

  const requestedAmountIn = positiveBigInt(
    portfolio.requestedAmountIn,
    "requestedAmountIn",
  );
  const routes = portfolio.legs.map((leg) =>
    validateSplitRoute(leg, portfolio.tokenIn, portfolio.tokenOut));
  const allocatedAmountIn = portfolio.legs.reduce(
    (sum, leg, index) => sum + positiveBigInt(leg.amountIn, `legs[${index}].amountIn`),
    BigInt(0),
  );
  if (allocatedAmountIn !== requestedAmountIn) {
    throw new SplitSafetyError(
      "INPUT_SUM_MISMATCH",
      "gross split leg inputs must sum exactly to the requested amount",
      {
        expected: requestedAmountIn.toString(),
        actual: allocatedAmountIn.toString(),
      },
    );
  }

  const routeIds = new Set<string>();
  const sourceOwners = new Map<string, number>();
  for (let legIndex = 0; legIndex < routes.length; legIndex++) {
    const route = routes[legIndex];
    if (routeIds.has(route.routeId)) {
      throw new SplitSafetyError(
        "DUPLICATE_ROUTE",
        "split portfolio contains a duplicate route identity",
        { routeId: route.routeId, legIndex },
      );
    }
    routeIds.add(route.routeId);

    for (const sourceId of route.sourceIds) {
      const owner = sourceOwners.get(sourceId);
      if (owner !== undefined && owner !== legIndex) {
        throw new SplitSafetyError(
          "OVERLAPPING_SOURCE",
          "split legs reuse the same known adapter/pair liquidity source",
          { sourceId, firstLegIndex: owner, legIndex },
        );
      }
      sourceOwners.set(sourceId, legIndex);
    }
  }

  return {
    routes,
    routeIds: [...routeIds],
    sourceIds: [...sourceOwners.keys()],
  };
}
