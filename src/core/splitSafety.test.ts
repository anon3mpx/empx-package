import assert from "node:assert/strict";
import { ARBITRUM_SPLIT_SWAP_FAILURE } from "../tests/fixtures/arbitrumSplitSwapFailure.js";

type SafetyModule = typeof import("./splitSafety.js");

async function loadSafety(): Promise<Partial<SafetyModule>> {
  try {
    return await import("./splitSafety.js");
  } catch {
    return {};
  }
}

async function main(): Promise<void> {
  const safety = await loadSafety();
  assert.equal(
    typeof safety.createRouteId,
    "function",
    "createRouteId must be implemented",
  );
  assert.equal(
    typeof safety.createSourceId,
    "function",
    "createSourceId must be implemented",
  );
  assert.equal(
    typeof safety.validateSplitRoute,
    "function",
    "validateSplitRoute must be implemented",
  );
  assert.equal(
    typeof safety.validateSplitPortfolio,
    "function",
    "validateSplitPortfolio must be implemented",
  );

  const {
    createRouteId,
    createSourceId,
    validateSplitRoute,
    validateSplitPortfolio,
    SplitSafetyError,
  } = safety as SafetyModule;

  const tokenIn = ARBITRUM_SPLIT_SWAP_FAILURE.tokenIn;
  const tokenOut = ARBITRUM_SPLIT_SWAP_FAILURE.tokenOut;
  const usde = ARBITRUM_SPLIT_SWAP_FAILURE.usde;
  const adapterA = ARBITRUM_SPLIT_SWAP_FAILURE.adapterSequence[0];
  const adapterB = ARBITRUM_SPLIT_SWAP_FAILURE.adapterSequence[1];
  const adapterC = ARBITRUM_SPLIT_SWAP_FAILURE.adapterSequence[2];

  assert.equal(
    createRouteId(
      [tokenIn.toUpperCase(), tokenOut.toUpperCase()],
      [adapterA.toUpperCase()],
    ),
    `${tokenIn}>${tokenOut}|${adapterA}`,
    "route identity is canonical and case-insensitive",
  );
  assert.equal(
    createSourceId(adapterA, tokenIn, tokenOut),
    createSourceId(adapterA.toUpperCase(), tokenOut, tokenIn),
    "source identity is direction-independent",
  );

  assert.throws(
    () => validateSplitRoute({
      amountIn: "100",
      expectedOut: "90",
      amounts: ["100", "95", "92", "90"],
      path: [tokenIn, tokenOut, usde, tokenOut],
      adapters: [adapterA, adapterB, adapterA],
    }, tokenIn, tokenOut),
    (error: unknown) => error instanceof SplitSafetyError
      && error.code === "TOKEN_CYCLE",
    "captured USDC -> WETH -> USDe -> WETH cycle is rejected",
  );

  const directLeg = {
    amountIn: "50",
    expectedOut: "45",
    amounts: ["50", "45"],
    path: [tokenIn, tokenOut],
    adapters: [adapterA],
  };
  assert.throws(
    () => validateSplitPortfolio({
      requestedAmountIn: "100",
      tokenIn,
      tokenOut,
      legs: [directLeg, { ...directLeg }],
    }),
    (error: unknown) => error instanceof SplitSafetyError
      && error.code === "DUPLICATE_ROUTE",
    "identical normalized path and adapter sequences cannot form a split",
  );

  assert.throws(
    () => validateSplitPortfolio({
      requestedAmountIn: "100",
      tokenIn,
      tokenOut,
      legs: [
        {
          amountIn: "50",
          expectedOut: "44",
          amounts: ["50", "48", "44"],
          path: [tokenIn, usde, tokenOut],
          adapters: [adapterB, adapterA],
        },
        {
          amountIn: "50",
          expectedOut: "43",
          amounts: ["50", "47", "43"],
          path: [tokenIn, usde, tokenOut],
          adapters: [adapterB, adapterC],
        },
      ],
    }),
    (error: unknown) => error instanceof SplitSafetyError
      && error.code === "OVERLAPPING_SOURCE",
    "different routes cannot reuse the same known adapter/pair source",
  );

  const invalidRoutes: Array<{
    name: string;
    route: Parameters<typeof validateSplitRoute>[0];
    code: string;
  }> = [
    {
      name: "wrong start",
      route: { ...directLeg, path: [usde, tokenOut] },
      code: "INVALID_ENDPOINT",
    },
    {
      name: "wrong end",
      route: { ...directLeg, path: [tokenIn, usde] },
      code: "INVALID_ENDPOINT",
    },
    {
      name: "adapter length",
      route: { ...directLeg, adapters: [] },
      code: "INVALID_ROUTE_SHAPE",
    },
    {
      name: "amount length",
      route: { ...directLeg, amounts: ["50"] },
      code: "INVALID_ROUTE_SHAPE",
    },
    {
      name: "invalid address",
      route: { ...directLeg, path: [tokenIn, "0x1234"] },
      code: "INVALID_ADDRESS",
    },
    {
      name: "zero input",
      route: { ...directLeg, amountIn: "0" },
      code: "INVALID_AMOUNT",
    },
    {
      name: "zero output",
      route: { ...directLeg, expectedOut: "0" },
      code: "INVALID_AMOUNT",
    },
    {
      name: "declared output mismatch",
      route: { ...directLeg, expectedOut: "46" },
      code: "QUOTE_MISMATCH",
    },
    {
      name: "quoted input exceeds gross input",
      route: { ...directLeg, amounts: ["51", "45"] },
      code: "QUOTE_MISMATCH",
    },
  ];

  for (const { name, route, code } of invalidRoutes) {
    assert.throws(
      () => validateSplitRoute(route, tokenIn, tokenOut),
      (error: unknown) => error instanceof SplitSafetyError
        && error.code === code,
      `${name} is rejected with ${code}`,
    );
  }

  assert.throws(
    () => validateSplitPortfolio({
      requestedAmountIn: "101",
      tokenIn,
      tokenOut,
      legs: [
        directLeg,
        {
          ...directLeg,
          expectedOut: "44",
          amounts: ["50", "47", "44"],
          path: [tokenIn, usde, tokenOut],
          adapters: [adapterB, adapterB],
        },
      ],
    }),
    (error: unknown) => error instanceof SplitSafetyError
      && error.code === "INPUT_SUM_MISMATCH",
    "gross leg inputs must sum exactly to the requested amount",
  );

  validateSplitPortfolio({
    requestedAmountIn: "100",
    tokenIn,
    tokenOut,
    legs: [
      directLeg,
      {
        amountIn: "50",
        expectedOut: "44",
        amounts: ["50", "48", "44"],
        path: [tokenIn, usde, tokenOut],
        adapters: [adapterB, adapterB],
      },
    ],
  });

  console.log("splitSafety: route and portfolio invariants passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
