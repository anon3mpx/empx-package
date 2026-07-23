import type { SplitPortfolio, SplitResult } from "../index.js";

export interface SplitDiagnosticSummary {
  autoRouting: "single" | "split";
  effective: boolean;
  quoteBlock?: number;
  bestTwo?: SplitPortfolio;
  bestThree?: SplitPortfolio;
}

export function summarizeSplitDiagnostic(
  result: SplitResult,
): SplitDiagnosticSummary {
  const ranked = result.rankedPortfolios ?? [];
  const effective = result.routing === "split"
    && result.economics?.beneficial === true;
  return {
    autoRouting: effective ? "split" : "single",
    effective,
    quoteBlock: result.quoteBlock,
    bestTwo: ranked.find((portfolio) => portfolio.legs.length === 2),
    bestThree: ranked.find((portfolio) => portfolio.legs.length === 3),
  };
}
