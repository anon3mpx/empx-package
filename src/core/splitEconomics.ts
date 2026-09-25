import type { Provider } from "ethers";
import type {
  ChainConfig,
  RouteEconomicsMetadata,
  SplitEconomicsMetadata,
} from "../types.js";
import { findBestPath } from "./pathfinder.js";
import { assertSplitRoutingEnabled } from "./splitFeature.js";

export type {
  RouteEconomicsMetadata,
  SplitEconomicsMetadata,
} from "../types.js";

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

function assertPositiveGasUnits(name: string, value: bigint): void {
  if (value <= 0n) {
    throw new SplitEconomicsError(
      SPLIT_ECONOMICS_ERROR_CODES.INVALID_INPUT,
      `${name} must be greater than zero`,
      { [name]: value.toString() },
    );
  }
}

function assertNonNegativeGasUnits(name: string, value: bigint): void {
  if (value < 0n) {
    throw new SplitEconomicsError(
      SPLIT_ECONOMICS_ERROR_CODES.INVALID_INPUT,
      `${name} must not be negative`,
      { [name]: value.toString() },
    );
  }
}

function resolveGasPrice(
  feeData: { maxFeePerGas?: bigint | null; gasPrice?: bigint | null },
): bigint {
  const price = feeData.maxFeePerGas ?? feeData.gasPrice;
  if (price === null || price === undefined || price <= 0n) {
    throw new SplitEconomicsError(
      SPLIT_ECONOMICS_ERROR_CODES.GAS_PRICE_UNAVAILABLE,
      "Provider did not return a positive maxFeePerGas or gasPrice",
    );
  }
  return price;
}

async function defaultQuoteNativeCostInTokenOut(
  input: SplitGasCostQuoteInput,
  amountWei: bigint,
): Promise<bigint> {
  const path = await findBestPath(
    input.provider,
    input.chainConfig,
    amountWei,
    input.chainConfig.WRAPPED_NATIVE,
    input.tokenOut,
    input.maxSteps ?? 3,
    input.blockTag,
  );
  return BigInt(path.amounts.at(-1) ?? "0");
}

/** Throws `SPLIT_UNAVAILABLE`. @deprecated Split routing is disabled in this SDK release and will be replaced by a new split design. */
export async function quoteSplitGasCosts(
  input: SplitGasCostQuoteInput,
  dependencies: SplitEconomicsDependencies = {},
): Promise<SplitGasCostQuote> {
  assertSplitRoutingEnabled("quoteSplitGasCosts");
  // A zero single-route estimate means the aggregator did not provide one.
  // Charging it as zero is conservative: the split receives no gas-cost
  // comparison credit while its own full estimated cost is still deducted.
  assertNonNegativeGasUnits("singleGasUnits", input.singleGasUnits);
  assertPositiveGasUnits("splitGasUnits", input.splitGasUnits);

  let feeData: Awaited<ReturnType<Provider["getFeeData"]>>;
  try {
    feeData = await input.provider.getFeeData();
  } catch (error) {
    throw new SplitEconomicsError(
      SPLIT_ECONOMICS_ERROR_CODES.GAS_PRICE_UNAVAILABLE,
      "Unable to read current fee data from the provider",
      { chainId: input.chainConfig.chainId },
      error,
    );
  }
  const gasPrice = resolveGasPrice(feeData);
  const singleGasCostWei = input.singleGasUnits * gasPrice;
  const splitGasCostWei = input.splitGasUnits * gasPrice;
  const normalizedOut = input.tokenOut.toLowerCase();
  const nativeEquivalent = normalizedOut === input.chainConfig.WRAPPED_NATIVE.toLowerCase()
    || normalizedOut === input.chainConfig.NATIVE_ADDRESS.toLowerCase();

  const quoteCost = dependencies.quoteNativeCostInTokenOut
    ?? ((amountWei: bigint) => defaultQuoteNativeCostInTokenOut(input, amountWei));

  let singleGasCostTokenOut: bigint;
  let splitGasCostTokenOut: bigint;
  try {
    if (nativeEquivalent) {
      singleGasCostTokenOut = singleGasCostWei;
      splitGasCostTokenOut = splitGasCostWei;
    } else {
      const quoteCache = new Map<string, Promise<bigint>>();
      const quote = (amountWei: bigint) => {
        if (amountWei === 0n) return Promise.resolve(0n);
        const key = amountWei.toString();
        const cached = quoteCache.get(key);
        if (cached) return cached;
        const pending = quoteCost(amountWei, input.tokenOut, input.blockTag);
        quoteCache.set(key, pending);
        return pending;
      };
      [singleGasCostTokenOut, splitGasCostTokenOut] = await Promise.all([
        quote(singleGasCostWei),
        quote(splitGasCostWei),
      ]);
    }
  } catch (error) {
    throw new SplitEconomicsError(
      SPLIT_ECONOMICS_ERROR_CODES.GAS_CONVERSION_UNAVAILABLE,
      "Unable to convert native gas cost into output-token units",
      { tokenOut: input.tokenOut, blockTag: input.blockTag },
      error,
    );
  }

  if (singleGasCostTokenOut < 0n || splitGasCostTokenOut <= 0n) {
    throw new SplitEconomicsError(
      SPLIT_ECONOMICS_ERROR_CODES.GAS_CONVERSION_UNAVAILABLE,
      "Gas conversion returned a non-positive output-token value",
      {
        tokenOut: input.tokenOut,
        singleGasCostTokenOut: singleGasCostTokenOut.toString(),
        splitGasCostTokenOut: splitGasCostTokenOut.toString(),
      },
    );
  }

  return {
    gasPriceWei: gasPrice.toString(),
    singleGasUnits: input.singleGasUnits.toString(),
    splitGasUnits: input.splitGasUnits.toString(),
    singleGasCostWei: singleGasCostWei.toString(),
    splitGasCostWei: splitGasCostWei.toString(),
    singleGasCostTokenOut: singleGasCostTokenOut.toString(),
    splitGasCostTokenOut: splitGasCostTokenOut.toString(),
  };
}

function assertEconomicsOutput(name: string, value: bigint): void {
  if (value <= 0n) {
    throw new SplitEconomicsError(
      SPLIT_ECONOMICS_ERROR_CODES.INVALID_INPUT,
      `${name} must be greater than zero`,
      { [name]: value.toString() },
    );
  }
}

/** Throws `SPLIT_UNAVAILABLE`. @deprecated Split routing is disabled in this SDK release and will be replaced by a new split design. */
export function compareSplitEconomics(
  input: CompareSplitEconomicsInput,
): SplitEconomicsMetadata {
  assertSplitRoutingEnabled("compareSplitEconomics");
  assertEconomicsOutput("singleGrossOutput", input.singleGrossOutput);
  assertEconomicsOutput("singleMinimumOutput", input.singleMinimumOutput);
  assertEconomicsOutput("splitGrossOutput", input.splitGrossOutput);
  assertEconomicsOutput("splitMinimumOutput", input.splitMinimumOutput);
  if (!Number.isInteger(input.minSavingsBps) || input.minSavingsBps < 0) {
    throw new SplitEconomicsError(
      SPLIT_ECONOMICS_ERROR_CODES.INVALID_INPUT,
      "minSavingsBps must be a non-negative integer",
      { minSavingsBps: input.minSavingsBps },
    );
  }

  const singleGasCostTokenOut = BigInt(input.gasQuote.singleGasCostTokenOut);
  const splitGasCostTokenOut = BigInt(input.gasQuote.splitGasCostTokenOut);
  const netSingleMinimum = input.singleMinimumOutput - singleGasCostTokenOut;
  const netSplitMinimum = input.splitMinimumOutput - splitGasCostTokenOut;
  if (netSingleMinimum <= 0n) {
    throw new SplitEconomicsError(
      SPLIT_ECONOMICS_ERROR_CODES.INVALID_INPUT,
      "Single-route net minimum must remain positive after gas",
      {
        singleMinimumOutput: input.singleMinimumOutput.toString(),
        singleGasCostTokenOut: singleGasCostTokenOut.toString(),
      },
    );
  }

  const netSavingsBps = Number(
    (netSplitMinimum - netSingleMinimum) * 10_000n / netSingleMinimum,
  );

  const side = (
    grossOutput: bigint,
    minimumOutput: bigint,
    gasUnits: string,
    gasCostWei: string,
    gasCostTokenOut: string,
    netMinimumOutput: bigint,
  ): RouteEconomicsMetadata => ({
    grossOutput: grossOutput.toString(),
    minimumOutput: minimumOutput.toString(),
    gasUnits,
    gasCostWei,
    gasCostTokenOut,
    netMinimumOutput: netMinimumOutput.toString(),
  });

  return {
    gasPriceWei: input.gasQuote.gasPriceWei,
    single: side(
      input.singleGrossOutput,
      input.singleMinimumOutput,
      input.gasQuote.singleGasUnits,
      input.gasQuote.singleGasCostWei,
      input.gasQuote.singleGasCostTokenOut,
      netSingleMinimum,
    ),
    split: side(
      input.splitGrossOutput,
      input.splitMinimumOutput,
      input.gasQuote.splitGasUnits,
      input.gasQuote.splitGasCostWei,
      input.gasQuote.splitGasCostTokenOut,
      netSplitMinimum,
    ),
    netSavingsBps,
    beneficial:
      netSplitMinimum > netSingleMinimum
      && netSavingsBps >= input.minSavingsBps,
  };
}
