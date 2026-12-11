// ─── Compound-V2-style cToken adapter ───────────────────────────────────────────
import { Interface } from "ethers";
import {
  detectExchangeRateReceiptPositions,
  type DetectExchangeRateReceiptOptions,
} from "./shared.js";
import type { FungiblePosition } from "./types.js";

const CTOKEN_IFACE = new Interface([
  "function exchangeRateStored() view returns (uint256)",
  "function underlying() view returns (address)",
]);

export type DetectCompoundV2Options = DetectExchangeRateReceiptOptions;

export function detectCompoundV2Positions(
  opts: DetectCompoundV2Options,
): Promise<FungiblePosition[]> {
  return detectExchangeRateReceiptPositions(
    opts,
    {
      kind: "compound-v2-ctoken",
      rateFn: "exchangeRateStored",
      underlyingFn: "underlying",
      receiptDecimals: 8,
    },
    CTOKEN_IFACE,
  );
}
