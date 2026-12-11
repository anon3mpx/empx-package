import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Interface, type Provider } from "ethers";
import { getSqrtRatioAtTick, getAmountsForLiquidity } from "./tickMath.js";
import { detectUniV2LpPositions } from "./uniV2LpAdapter.js";

const Q96 = 2n ** 96n;
const PAIR = "0x0000000000000000000000000000000000000010";
const TOKEN0 = "0x0000000000000000000000000000000000000011";
const TOKEN1 = "0x0000000000000000000000000000000000000012";

const PAIR_IFACE = new Interface([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint112, uint112, uint32)",
  "function totalSupply() view returns (uint256)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

function makeUniV2Provider(opts: {
  reserve0: bigint;
  reserve1: bigint;
  totalSupply: bigint;
  lpSymbol?: string;
}): Provider {
  return {
    async call(tx: { to?: string; data?: string }) {
      const target = String(tx.to).toLowerCase();
      const sel = String(tx.data).slice(0, 10);
      if (target === PAIR.toLowerCase()) {
        if (sel === PAIR_IFACE.getFunction("token0")!.selector) return PAIR_IFACE.encodeFunctionResult("token0", [TOKEN0]);
        if (sel === PAIR_IFACE.getFunction("token1")!.selector) return PAIR_IFACE.encodeFunctionResult("token1", [TOKEN1]);
        if (sel === PAIR_IFACE.getFunction("getReserves")!.selector) {
          return PAIR_IFACE.encodeFunctionResult("getReserves", [opts.reserve0, opts.reserve1, 1]);
        }
        if (sel === PAIR_IFACE.getFunction("totalSupply")!.selector) {
          return PAIR_IFACE.encodeFunctionResult("totalSupply", [opts.totalSupply]);
        }
        if (sel === PAIR_IFACE.getFunction("symbol")!.selector) {
          if (opts.lpSymbol === undefined) throw new Error("no symbol");
          return PAIR_IFACE.encodeFunctionResult("symbol", [opts.lpSymbol]);
        }
      }
      if (target === TOKEN0.toLowerCase()) {
        if (sel === PAIR_IFACE.getFunction("symbol")!.selector) return PAIR_IFACE.encodeFunctionResult("symbol", ["WETH"]);
        if (sel === PAIR_IFACE.getFunction("decimals")!.selector) return PAIR_IFACE.encodeFunctionResult("decimals", [18]);
      }
      if (target === TOKEN1.toLowerCase()) {
        if (sel === PAIR_IFACE.getFunction("symbol")!.selector) return PAIR_IFACE.encodeFunctionResult("symbol", ["USDC"]);
        if (sel === PAIR_IFACE.getFunction("decimals")!.selector) return PAIR_IFACE.encodeFunctionResult("decimals", [6]);
      }
      throw new Error(`unexpected call ${target} ${sel}`);
    },
  } as unknown as Provider;
}

describe("positions — real UniV2 LP valuation & exact V3 tickMath", () => {
  it("values real detectUniV2LpPositions pro-rata shares accurately", async () => {
    const provider = makeUniV2Provider({
      reserve0: 1_000n * 10n ** 18n,
      reserve1: 2_000_000n * 10n ** 6n,
      totalSupply: 100n * 10n ** 18n,
      lpSymbol: "UNI-V2",
    });

    const positions = await detectUniV2LpPositions({
      provider,
      chainId: 1,
      candidates: [{ address: PAIR, balanceRaw: 10n * 10n ** 18n }],
      multicallAddress: null,
    });

    assert.equal(positions.length, 1);
    assert.equal(positions[0].kind, "uniswap-v2-lp");
    assert.equal(positions[0].positionTokenSymbol, "UNI-V2");
    assert.equal(positions[0].underlying[0].amountRaw, 100n * 10n ** 18n);
    assert.equal(positions[0].underlying[1].amountRaw, 200_000n * 10n ** 6n);
    assert.equal(positions[0].underlying[0].amount, 100);
    assert.equal(positions[0].underlying[1].amount, 200_000);
  });

  it("handles missing LP symbol gracefully without printing null-null", async () => {
    const provider = makeUniV2Provider({
      reserve0: 10n ** 18n,
      reserve1: 10n ** 6n,
      totalSupply: 10n ** 18n,
    });
    const positions = await detectUniV2LpPositions({
      provider,
      chainId: 1,
      candidates: [{ address: PAIR, balanceRaw: 10n ** 18n }],
      multicallAddress: null,
    });
    assert.equal(positions[0].positionTokenSymbol, "WETH-USDC LP");
  });

  it("computes exact Uniswap V3 sqrt ratios and monotonicity across ticks", () => {
    assert.equal(getSqrtRatioAtTick(0), Q96);
    const neg = getSqrtRatioAtTick(-1000);
    const zero = getSqrtRatioAtTick(0);
    const pos = getSqrtRatioAtTick(1000);
    assert.ok(neg < zero && zero < pos);
    // 1.0001^(1000/2) ~= 1.05126847... -> check within 0.01% of exact Uniswap V3 value.
    const ratio = Number(pos) / Number(Q96);
    assert.ok(Math.abs(ratio - Math.pow(1.0001, 500)) < 1e-6);
  });

  it("computes exact getAmountsForLiquidity below, above, and inside range", () => {
    const liq = 10n ** 18n;
    const sqrtA = getSqrtRatioAtTick(-100);
    const sqrtB = getSqrtRatioAtTick(100);

    const below = getAmountsForLiquidity(getSqrtRatioAtTick(-500), -100, 100, liq);
    const expectedBelow0 = (liq * Q96 * (sqrtB - sqrtA)) / (sqrtA * sqrtB);
    assert.equal(below.amount0, expectedBelow0);
    assert.equal(below.amount1, 0n);

    const above = getAmountsForLiquidity(getSqrtRatioAtTick(500), -100, 100, liq);
    const expectedAbove1 = (liq * (sqrtB - sqrtA)) / Q96;
    assert.equal(above.amount0, 0n);
    assert.equal(above.amount1, expectedAbove1);

    const inside = getAmountsForLiquidity(Q96, -100, 100, liq);
    const expectedInside0 = (liq * Q96 * (sqrtB - Q96)) / (Q96 * sqrtB);
    const expectedInside1 = (liq * (Q96 - sqrtA)) / Q96;
    assert.equal(inside.amount0, expectedInside0);
    assert.equal(inside.amount1, expectedInside1);
  });
});
