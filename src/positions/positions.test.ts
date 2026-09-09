// ─── positions — pure-math regression tests ──────────────────────────────────
// Covers the math that doesn't need a live RPC (LP pro-rata share, V3 tick
// math). The interface-probing paths (erc4626/aave/uniV2Lp/uniV3 detection)
// need a live/forked chain to test meaningfully — flagged as a follow-up
// integration test, not exercised here.

import { getAmountsForLiquidity, getSqrtRatioAtTick } from "./tickMath.js";

let pass = 0;
let fail = 0;
const failures: string[] = [];

function test(name: string, fn: () => void) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e: any) {
    fail++;
    failures.push(`${name}: ${e.message}`);
    console.log(`  ✗ ${name} — ${e.message}`);
  }
}

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

console.log("\npositions — pure-math regression tests\n");

// ─── LP pro-rata share math (mirrors uniV2LpAdapter's inline calc) ────────────

function shareOf(reserve: bigint, balance: bigint, totalSupply: bigint): bigint {
  return (reserve * balance) / totalSupply;
}

test("LP share: 10% of pool gets 10% of each reserve", () => {
  const reserve0 = 1_000_000n;
  const reserve1 = 2_000_000n;
  const totalSupply = 1000n;
  const balance = 100n; // 10%
  assert(shareOf(reserve0, balance, totalSupply) === 100_000n, "token0 share should be 10%");
  assert(shareOf(reserve1, balance, totalSupply) === 200_000n, "token1 share should be 10%");
});

test("LP share: 100% ownership returns full reserves", () => {
  const reserve0 = 500n;
  const reserve1 = 750n;
  const totalSupply = 42n;
  assert(shareOf(reserve0, 42n, totalSupply) === 500n, "full ownership => full reserve0");
  assert(shareOf(reserve1, 42n, totalSupply) === 750n, "full ownership => full reserve1");
});

test("LP share: zero balance returns zero", () => {
  assert(shareOf(1_000_000n, 0n, 1000n) === 0n, "zero balance => zero share");
});

// ─── V3 tick math sanity ──────────────────────────────────────────────────────

test("getSqrtRatioAtTick(0) is exactly Q96 (price = 1)", () => {
  const Q96 = 2n ** 96n;
  const sqrtAtZero = getSqrtRatioAtTick(0);
  // Math.pow(1.0001, 0) = 1 exactly, so this should be exact even under the
  // float-approximation tradeoff documented in tickMath.ts.
  assert(sqrtAtZero === Q96, `expected exactly Q96, got ${sqrtAtZero}`);
});

test("getSqrtRatioAtTick is monotonically increasing with tick", () => {
  const a = getSqrtRatioAtTick(-1000);
  const b = getSqrtRatioAtTick(0);
  const c = getSqrtRatioAtTick(1000);
  assert(a < b && b < c, "sqrt ratio must increase monotonically with tick");
});

test("getAmountsForLiquidity: price BELOW range => 100% token0", () => {
  const currentSqrt = getSqrtRatioAtTick(-100); // below the position's range
  const { amount0, amount1 } = getAmountsForLiquidity(currentSqrt, 0, 1000, 1_000_000n);
  assert(amount0 > 0n, "should hold token0 when price is below range");
  assert(amount1 === 0n, "should hold zero token1 when price is below range");
});

test("getAmountsForLiquidity: price ABOVE range => 100% token1", () => {
  const currentSqrt = getSqrtRatioAtTick(2000); // above the position's range
  const { amount0, amount1 } = getAmountsForLiquidity(currentSqrt, 0, 1000, 1_000_000n);
  assert(amount0 === 0n, "should hold zero token0 when price is above range");
  assert(amount1 > 0n, "should hold token1 when price is above range");
});

test("getAmountsForLiquidity: price INSIDE range => both tokens", () => {
  const currentSqrt = getSqrtRatioAtTick(500); // inside [0, 1000]
  const { amount0, amount1 } = getAmountsForLiquidity(currentSqrt, 0, 1000, 1_000_000n);
  assert(amount0 > 0n, "should hold some token0 when price is in range");
  assert(amount1 > 0n, "should hold some token1 when price is in range");
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log("\nFailures:");
  for (const f of failures) console.log(`  • ${f}`);
  process.exit(1);
}
