// ─── LayerBank-style loan token ("LToken") adapter ──────────────────────────────
import { Interface } from "ethers";
import {
  detectExchangeRateReceiptPositions,
  type DetectExchangeRateReceiptOptions,
} from "./shared.js";
import type { FungiblePosition } from "./types.js";

const LTOKEN_IFACE = new Interface([
  "function exchangeRate() view returns (uint256)",
  "function underlying() view returns (address)",
]);

export type DetectLayerBankOptions = DetectExchangeRateReceiptOptions;

export function detectLayerBankPositions(
  opts: DetectLayerBankOptions,
): Promise<FungiblePosition[]> {
  return detectExchangeRateReceiptPositions(
    opts,
    {
      kind: "layerbank-ltoken",
      rateFn: "exchangeRate",
      underlyingFn: "underlying",
      receiptDecimals: 18,
      allowNativeUnderlying: true,
      nativeSymbolTransform: (sym) => sym?.replace(/^l/, "") ?? "?",
    },
    LTOKEN_IFACE,
  );
}
