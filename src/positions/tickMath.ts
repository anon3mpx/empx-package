// ─── Uniswap V3 tick math (display-precision) ───────────────────────────────────
//
// HONEST TRADEOFF — read before using elsewhere:
// The official on-chain TickMath.sol uses exact bit-shifted fixed-point math
// to avoid ANY floating-point drift, because it gates real swap execution.
// This module instead uses `Math.pow(1.0001, tick)` — floating-point,
// accurate to a few basis points for the tick ranges real LP positions sit
// in (roughly ±200,000). That precision is fine for PORTFOLIO DISPLAY VALUE
// but is NOT suitable for anything execution-adjacent (routing, slippage
// checks, on-chain settlement). If EmpX ever needs exact tick math for
// execution, port the official bit-shift algorithm instead of reusing this.

const Q96 = 2n ** 96n;

/** sqrtPriceX96 for a given tick (approximate — see header). */
export function getSqrtRatioAtTick(tick: number): bigint {
  const price = Math.pow(1.0001, tick); // token1 per token0
  const sqrtPrice = Math.sqrt(price);
  return BigInt(Math.round(sqrtPrice * Number(Q96)));
}

/**
 * Given current price (sqrtRatioX96), the position's tick bounds, and its
 * liquidity, returns the (token0, token1) amounts currently backing the
 * position. Mirrors Uniswap's LiquidityAmounts.getAmountsForLiquidity.
 */
export function getAmountsForLiquidity(
  sqrtRatioCurrentX96: bigint,
  tickLower: number,
  tickUpper: number,
  liquidity: bigint,
): { amount0: bigint; amount1: bigint } {
  const sqrtRatioAX96 = getSqrtRatioAtTick(tickLower);
  const sqrtRatioBX96 = getSqrtRatioAtTick(tickUpper);
  const [lower, upper] = sqrtRatioAX96 < sqrtRatioBX96
    ? [sqrtRatioAX96, sqrtRatioBX96]
    : [sqrtRatioBX96, sqrtRatioAX96];

  let amount0 = 0n;
  let amount1 = 0n;

  if (sqrtRatioCurrentX96 <= lower) {
    // Entirely in token0.
    amount0 = getAmount0ForLiquidity(lower, upper, liquidity);
  } else if (sqrtRatioCurrentX96 < upper) {
    // Straddling the current price — split between both tokens.
    amount0 = getAmount0ForLiquidity(sqrtRatioCurrentX96, upper, liquidity);
    amount1 = getAmount1ForLiquidity(lower, sqrtRatioCurrentX96, liquidity);
  } else {
    // Entirely in token1.
    amount1 = getAmount1ForLiquidity(lower, upper, liquidity);
  }

  return { amount0, amount1 };
}

function getAmount0ForLiquidity(sqrtRatioAX96: bigint, sqrtRatioBX96: bigint, liquidity: bigint): bigint {
  const [lower, upper] = sqrtRatioAX96 < sqrtRatioBX96 ? [sqrtRatioAX96, sqrtRatioBX96] : [sqrtRatioBX96, sqrtRatioAX96];
  if (lower === 0n) return 0n;
  return (liquidity * Q96 * (upper - lower)) / upper / lower;
}

function getAmount1ForLiquidity(sqrtRatioAX96: bigint, sqrtRatioBX96: bigint, liquidity: bigint): bigint {
  const [lower, upper] = sqrtRatioAX96 < sqrtRatioBX96 ? [sqrtRatioAX96, sqrtRatioBX96] : [sqrtRatioBX96, sqrtRatioAX96];
  return (liquidity * (upper - lower)) / Q96;
}
