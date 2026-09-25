import type { Provider } from "ethers";
import type { ChainConfig } from "../types.js";
import {
  compareSplitEconomics,
  quoteSplitGasCosts,
  SplitEconomicsError,
} from "./splitEconomics.js";
import { setSplitRoutingEnabledForTesting } from "./splitFeature.js";

// Split routing is disabled in releases; these tests cover the dormant
// implementation so it stays correct until it is re-enabled or replaced.
setSplitRoutingEnabledForTesting(true);

const WETH = "0x0000000000000000000000000000000000000001";
const USDC = "0x0000000000000000000000000000000000000002";

const chainConfig = {
  chainId: 42161,
  name: "Arbitrum economics fixture",
  nativeSwapFns: { fromNative: "swapFromETH", toNative: "swapToETH" },
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrl: "http://127.0.0.1:8545",
  ROUTER_ADDRESS: "0x0000000000000000000000000000000000000010",
  NATIVE_ADDRESS: "0x0000000000000000000000000000000000000000",
  WRAPPED_NATIVE: WETH,
  USD_STABLE: USDC,
  USD_STABLE_DECIMALS: 6,
  STABLE_TOKENS: [USDC],
  TRUSTED_TOKENS: [WETH, USDC],
  ADAPTERS: ["0x0000000000000000000000000000000000000020"],
  routerAbi: [],
} satisfies ChainConfig;

function feeProvider(maxFeePerGas: bigint | null, gasPrice: bigint | null = null): Provider {
  return {
    async getFeeData() {
      return {
        gasPrice,
        maxFeePerGas,
        maxPriorityFeePerGas: null,
        toJSON: () => ({}),
      };
    },
  } as unknown as Provider;
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

async function assertRejectsCode(
  action: () => Promise<unknown>,
  expectedCode: string,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof SplitEconomicsError)) {
      throw new Error(`expected SplitEconomicsError, got ${String(error)}`);
    }
    assertEqual(error.code, expectedCode, "economics error code");
    return;
  }
  throw new Error(`expected ${expectedCode} rejection`);
}

async function run(): Promise<void> {
  let conversionCalls = 0;
  const wethGas = await quoteSplitGasCosts({
    provider: feeProvider(2_000_000_000n),
    chainConfig,
    tokenOut: WETH,
    singleGasUnits: 100_000n,
    splitGasUnits: 250_000n,
    blockTag: 123,
  }, {
    quoteNativeCostInTokenOut: async () => {
      conversionCalls++;
      return 1n;
    },
  });

  assertEqual(wethGas.gasPriceWei, "2000000000", "uses maxFeePerGas");
  assertEqual(wethGas.singleGasCostWei, "200000000000000", "single native gas cost");
  assertEqual(wethGas.splitGasCostWei, "500000000000000", "split native gas cost");
  assertEqual(wethGas.singleGasCostTokenOut, wethGas.singleGasCostWei, "WETH single conversion");
  assertEqual(wethGas.splitGasCostTokenOut, wethGas.splitGasCostWei, "WETH split conversion");
  assertEqual(conversionCalls, 0, "WETH does not invoke aggregator conversion");

  const unknownSingleGas = await quoteSplitGasCosts({
    provider: feeProvider(2_000_000_000n),
    chainConfig,
    tokenOut: WETH,
    singleGasUnits: 0n,
    splitGasUnits: 250_000n,
  });
  assertEqual(unknownSingleGas.singleGasCostWei, "0", "unknown single gas is zero-cost");
  assertEqual(
    unknownSingleGas.singleGasCostTokenOut,
    "0",
    "unknown single gas conservatively gives split no comparison credit",
  );
  assertEqual(unknownSingleGas.splitGasCostWei, "500000000000000", "split gas remains charged");

  const stableConversionAmounts: bigint[] = [];
  const stableGas = await quoteSplitGasCosts({
    provider: feeProvider(null, 1_000_000_000n),
    chainConfig,
    tokenOut: USDC,
    singleGasUnits: 100_000n,
    splitGasUnits: 250_000n,
    blockTag: 456,
  }, {
    quoteNativeCostInTokenOut: async (amountWei, tokenOut, blockTag) => {
      stableConversionAmounts.push(amountWei);
      assertEqual(tokenOut.toLowerCase(), USDC, "stable conversion output token");
      assertEqual(blockTag, 456, "stable conversion block tag");
      return amountWei / 1_000_000_000_000n * 3n;
    },
  });

  assertEqual(stableGas.gasPriceWei, "1000000000", "falls back to gasPrice");
  assertEqual(stableGas.singleGasCostTokenOut, "300", "single stable gas cost");
  assertEqual(stableGas.splitGasCostTokenOut, "750", "split stable gas cost");
  assertEqual(stableConversionAmounts.join(","), "100000000000000,250000000000000", "quotes both gas costs");

  await assertRejectsCode(
    () => quoteSplitGasCosts({
      provider: feeProvider(null, null),
      chainConfig,
      tokenOut: WETH,
      singleGasUnits: 1n,
      splitGasUnits: 2n,
    }),
    "GAS_PRICE_UNAVAILABLE",
  );

  await assertRejectsCode(
    () => quoteSplitGasCosts({
      provider: {
        async getFeeData() {
          throw new Error("fee history unavailable");
        },
      } as unknown as Provider,
      chainConfig,
      tokenOut: WETH,
      singleGasUnits: 1n,
      splitGasUnits: 2n,
    }),
    "GAS_PRICE_UNAVAILABLE",
  );

  await assertRejectsCode(
    () => quoteSplitGasCosts({
      provider: feeProvider(1n),
      chainConfig,
      tokenOut: USDC,
      singleGasUnits: 1n,
      splitGasUnits: 2n,
    }, {
      quoteNativeCostInTokenOut: async () => 0n,
    }),
    "GAS_CONVERSION_UNAVAILABLE",
  );

  await assertRejectsCode(
    () => quoteSplitGasCosts({
      provider: feeProvider(1n),
      chainConfig,
      tokenOut: USDC,
      singleGasUnits: 1n,
      splitGasUnits: 2n,
    }, {
      quoteNativeCostInTokenOut: async () => {
        throw new Error("conversion quote reverted");
      },
    }),
    "GAS_CONVERSION_UNAVAILABLE",
  );

  const grossWinner = compareSplitEconomics({
    gasQuote: {
      gasPriceWei: "1",
      singleGasUnits: "1000",
      splitGasUnits: "10000",
      singleGasCostWei: "1000",
      splitGasCostWei: "10000",
      singleGasCostTokenOut: "1000",
      splitGasCostTokenOut: "10000",
    },
    singleGrossOutput: 1_010_000n,
    singleMinimumOutput: 1_000_000n,
    splitGrossOutput: 1_020_000n,
    splitMinimumOutput: 1_005_000n,
    minSavingsBps: 0,
  });

  assertEqual(grossWinner.single.netMinimumOutput, "999000", "single net minimum");
  assertEqual(grossWinner.split.netMinimumOutput, "995000", "split net minimum");
  assertEqual(grossWinner.beneficial, false, "gross winner loses after gas");
  assertEqual(grossWinner.netSavingsBps < 0, true, "negative net savings");

  const subBpsLoss = compareSplitEconomics({
    gasQuote: {
      gasPriceWei: "0",
      singleGasUnits: "0",
      splitGasUnits: "0",
      singleGasCostWei: "0",
      splitGasCostWei: "0",
      singleGasCostTokenOut: "0",
      splitGasCostTokenOut: "0",
    },
    singleGrossOutput: 1_000_000n,
    singleMinimumOutput: 1_000_000n,
    splitGrossOutput: 999_999n,
    splitMinimumOutput: 999_999n,
    minSavingsBps: 0,
  });

  assertEqual(subBpsLoss.netSavingsBps, 0, "sub-bps loss truncates to zero bps");
  assertEqual(
    subBpsLoss.beneficial,
    false,
    "zero savings threshold still requires split net output to beat single",
  );

  console.log("splitEconomics: gas conversion and net comparison tests passed");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
