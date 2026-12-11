// ─── Input Validators ─────────────────────────────────────────────────────────
import type { TradeInfo, AffiliateConfig, ChainInfo } from "../types.js";
import { ERROR_CODES } from "../types.js";
import { EmpxError } from "./errors.js";

export const MAX_SLIPPAGE_BPS = 1000;
export const MIN_STEPS = 1;
export const MAX_STEPS = 4;
export const MIN_AFFILIATE_FEE_BPS = 1;
export const MAX_AFFILIATE_FEE_BPS = 9000;

const HEX_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const DECIMAL_UINT_RE = /^\d+$/;

export function isValidAddress(value: unknown): value is string {
  return typeof value === "string" && HEX_ADDR_RE.test(value);
}

export function isPositiveBigInt(value: unknown): boolean {
  if (typeof value === "bigint") return value > 0n;
  if (typeof value === "string") return DECIMAL_UINT_RE.test(value) && BigInt(value) > 0n;
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0;
  return false;
}

export interface TradeParams {
  amountIn: string | bigint;
  tokenIn: string;
  tokenOut: string;
  maxSteps: number;
  slippageBps: number;
  nativeAddress: string;
}

export function validateTradeParams({
  amountIn, tokenIn, tokenOut, maxSteps, slippageBps, nativeAddress,
}: TradeParams): void {
  if (!isPositiveBigInt(amountIn)) {
    throw new EmpxError(
      ERROR_CODES.INVALID_AMOUNT,
      `amountIn must be a positive integer string or bigint, got: ${String(amountIn)}`,
      false,
      { amountIn },
    );
  }

  const nativeNorm = nativeAddress.toLowerCase();

  if (typeof tokenIn !== "string" || (tokenIn.toLowerCase() !== nativeNorm && !isValidAddress(tokenIn))) {
    throw new EmpxError(
      ERROR_CODES.INVALID_ADDRESS,
      `tokenIn is not a valid EVM address: ${String(tokenIn)}`,
      false,
      { tokenIn },
    );
  }

  if (typeof tokenOut !== "string" || (tokenOut.toLowerCase() !== nativeNorm && !isValidAddress(tokenOut))) {
    throw new EmpxError(
      ERROR_CODES.INVALID_ADDRESS,
      `tokenOut is not a valid EVM address: ${String(tokenOut)}`,
      false,
      { tokenOut },
    );
  }

  if (tokenIn.toLowerCase() === tokenOut.toLowerCase()) {
    throw new EmpxError(
      ERROR_CODES.INVALID_INPUT,
      `tokenIn and tokenOut must differ: ${tokenIn}`,
      false,
      { tokenIn, tokenOut },
    );
  }

  if (typeof maxSteps !== "number" || !Number.isInteger(maxSteps) ||
      maxSteps < MIN_STEPS || maxSteps > MAX_STEPS) {
    throw new EmpxError(
      ERROR_CODES.STEPS_OUT_OF_RANGE,
      `maxSteps must be an integer between ${MIN_STEPS} and ${MAX_STEPS}, got: ${maxSteps}`,
      false,
      { maxSteps },
    );
  }

  if (typeof slippageBps !== "number" || !Number.isInteger(slippageBps) ||
      slippageBps < 0 || slippageBps > MAX_SLIPPAGE_BPS) {
    throw new EmpxError(
      ERROR_CODES.SLIPPAGE_TOO_HIGH,
      `slippageBps must be between 0 and ${MAX_SLIPPAGE_BPS} (10%), got: ${slippageBps}`,
      false,
      { slippageBps, maxAllowed: MAX_SLIPPAGE_BPS },
    );
  }
}

/**
 * Throws when a chain without native-swap support (NATIVE_SWAPS_SUPPORTED: false)
 * is asked to swap, wrap, or unwrap its native token.  With no tokens given,
 * throws whenever native swaps are unsupported (used by native-only entry points).
 */
export function assertNativeSwapsSupported(
  chain: Pick<ChainInfo, "chainId" | "name" | "NATIVE_ADDRESS" | "NATIVE_SWAPS_SUPPORTED">,
  ...tokens: string[]
): void {
  if (chain.NATIVE_SWAPS_SUPPORTED !== false) return;
  const native = chain.NATIVE_ADDRESS.toLowerCase();
  if (tokens.length > 0 && !tokens.some((t) => typeof t === "string" && t.toLowerCase() === native)) return;
  throw new EmpxError(
    ERROR_CODES.INVALID_INPUT,
    `Native-token swaps are not supported on ${chain.name} (${chain.chainId}). Use an ERC-20 token address instead.`,
    false,
    { chainId: chain.chainId, ...(tokens.length > 0 ? { tokens } : {}) },
  );
}

export function validateAffiliateConfig(config: AffiliateConfig): void {
  if (!config || typeof config !== "object") {
    throw new EmpxError(
      ERROR_CODES.INVALID_AFFILIATE,
      "affiliate config must be an object",
      false,
      { config },
    );
  }

  if (!isValidAddress(config.address)) {
    throw new EmpxError(
      ERROR_CODES.INVALID_AFFILIATE,
      `affiliate.address is not a valid EVM address: ${String(config.address)}`,
      false,
      { address: config.address },
    );
  }

  if (typeof config.feeBps !== "number" || !Number.isInteger(config.feeBps) ||
      config.feeBps < MIN_AFFILIATE_FEE_BPS || config.feeBps > MAX_AFFILIATE_FEE_BPS) {
    throw new EmpxError(
      ERROR_CODES.INVALID_AFFILIATE,
      `affiliate.feeBps must be between ${MIN_AFFILIATE_FEE_BPS} and ${MAX_AFFILIATE_FEE_BPS}, got: ${config.feeBps}`,
      false,
      { feeBps: config.feeBps, min: MIN_AFFILIATE_FEE_BPS, max: MAX_AFFILIATE_FEE_BPS },
    );
  }
}

export function assertQuoteNotExpired(tradeInfo: Pick<TradeInfo, "validUntil" | "quoteId">): void {
  if (typeof tradeInfo.validUntil === "number" && Date.now() > tradeInfo.validUntil) {
    throw new EmpxError(
      ERROR_CODES.QUOTE_EXPIRED,
      `Quote ${tradeInfo.quoteId} expired at ${new Date(tradeInfo.validUntil).toISOString()}`,
      true,
      { quoteId: tradeInfo.quoteId, validUntil: tradeInfo.validUntil },
    );
  }
}
