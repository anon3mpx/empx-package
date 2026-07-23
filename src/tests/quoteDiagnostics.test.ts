import assert from "node:assert/strict";
import type {
  SplitEconomicsMetadata,
  SplitPortfolio,
  SplitResult,
} from "../index.js";

function economics(netSavingsBps: number, beneficial: boolean): SplitEconomicsMetadata {
  return {
    gasPriceWei: "1",
    single: {
      grossOutput: "1000",
      minimumOutput: "980",
      gasUnits: "100",
      gasCostWei: "1",
      gasCostTokenOut: "1",
      netMinimumOutput: "979",
    },
    split: {
      grossOutput: netSavingsBps >= 0 ? "1010" : "900",
      minimumOutput: netSavingsBps >= 0 ? "989" : "882",
      gasUnits: "350000",
      gasCostWei: "2",
      gasCostTokenOut: "2",
      netMinimumOutput: netSavingsBps >= 0 ? "987" : "880",
    },
    netSavingsBps,
    beneficial,
  };
}

function portfolio(id: string, legs: number, savings: number): SplitPortfolio {
  return {
    portfolioId: id,
    estimatedOut: savings >= 0 ? "1010" : "900",
    splitSavingsBps: savings,
    gasEstimateWei: "2",
    economics: economics(savings, savings >= 0),
    legs: new Array(legs).fill(undefined).map((_, index) => ({
      shareBps: Math.floor(10_000 / legs),
      amountIn: "1",
      expectedOut: "1",
      path: {
        amounts: ["1", "1"],
        path: [
          "0x0000000000000000000000000000000000000001",
          "0x0000000000000000000000000000000000000002",
        ],
        adapters: [`0x${(index + 1).toString(16).padStart(40, "0")}`],
        gasEstimate: "1",
      },
      routeId: `route-${index}`,
    })),
    routeIds: new Array(legs).fill(undefined).map((_, index) => `route-${index}`),
  };
}

async function main(): Promise<void> {
  let module: Partial<typeof import("./quoteDiagnostics.js")> = {};
  try {
    module = await import("./quoteDiagnostics.js");
  } catch {
    // RED: the diagnostic summary module does not exist yet.
  }
  assert.equal(typeof module.summarizeSplitDiagnostic, "function");

  const twoLeg = portfolio("two", 2, -20);
  const threeLeg = portfolio("three", 3, -10);
  const result = {
    routing: "split",
    estimatedOut: "900",
    legs: threeLeg.legs,
    splitSavingsBps: -10,
    gasEstimateWei: "2",
    candidatesEvaluated: 70,
    rankedPortfolios: [threeLeg, twoLeg],
    quoteBlock: 123,
    economics: threeLeg.economics,
  } satisfies SplitResult;

  const summary = module.summarizeSplitDiagnostic!(result);
  assert.equal(summary.autoRouting, "single");
  assert.equal(summary.effective, false);
  assert.equal(summary.bestTwo?.portfolioId, "two");
  assert.equal(summary.bestThree?.portfolioId, "three");
  assert.equal(summary.quoteBlock, 123);

  console.log("quoteDiagnostics: automatic decision and leg-count ranking passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
