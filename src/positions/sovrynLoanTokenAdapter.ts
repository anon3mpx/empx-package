// ─── Sovryn-style loan token ("iToken") adapter ─────────────────────────────────
import { Interface } from "ethers";
import {
  detectExchangeRateReceiptPositions,
  type DetectExchangeRateReceiptOptions,
} from "./shared.js";
import type { FungiblePosition } from "./types.js";

const ITOKEN_IFACE = new Interface([
  "function tokenPrice() view returns (uint256)",
  "function loanTokenAddress() view returns (address)",
]);

export type DetectSovrynLoanTokenOptions = DetectExchangeRateReceiptOptions;

export function detectSovrynLoanTokenPositions(
  opts: DetectSovrynLoanTokenOptions,
): Promise<FungiblePosition[]> {
  return detectExchangeRateReceiptPositions(
    opts,
    {
      kind: "sovryn-itoken",
      rateFn: "tokenPrice",
      underlyingFn: "loanTokenAddress",
      receiptDecimals: 18,
    },
    ITOKEN_IFACE,
  );
}
