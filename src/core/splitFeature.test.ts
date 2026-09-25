import assert from "node:assert/strict";
import type { Provider } from "ethers";
import {
  CHAIN_IDS,
  buildSplitAggregateTradeInfo,
  buildSplitMultiSwapCalldata,
  buildSplitMultiSwapWithIntegratorCalldata,
  compareSplitEconomics,
  createRouter,
  findBestSplitRouting,
  getChainConfig,
  quoteSplitGasCosts,
  validateSplitExecution,
  type SplitSwapResult,
  type SwapResult,
} from "../index.js";
import { isSplitRoutingEnabled } from "./splitFeature.js";
import { prepareSplitQuote, prepareSplitSwap } from "./splitSwap.js";

const provider = {} as Provider;
const WALLET = "0x00000000000000000000000000000000000000aa";
const TOKEN_A = "0x00000000000000000000000000000000000000a1";
const TOKEN_B = "0x00000000000000000000000000000000000000b2";

function isDisabledError(error: unknown): boolean {
  return (error as { code?: string }).code === "SPLIT_UNAVAILABLE"
    && /Split routing is disabled/.test((error as Error).message);
}

async function main(): Promise<void> {
  assert.equal(isSplitRoutingEnabled(), false, "split routing ships disabled");

  // Chains that still carry split deployment config must not advertise it.
  for (const chainId of [CHAIN_IDS.ARBITRUM, CHAIN_IDS.BASE, CHAIN_IDS.OPTIMISM]) {
    assert.ok(getChainConfig(chainId).MULTICALL_ROUTER_ADDRESS, `chain ${chainId} keeps its dormant config`);
    const router = createRouter(chainId, provider);
    assert.equal(router.isSplitAvailable(), false, `isSplitAvailable() is false on ${chainId}`);
    assert.throws(() => router.getSplitApprovalCalldata(TOKEN_A), isDisabledError);
    assert.throws(
      () => router.getSplitApprovalCalldataForAmount(TOKEN_A, { amount: 1n } as never),
      isDisabledError,
    );
    await assert.rejects(router.checkSplitAllowance(TOKEN_A, WALLET, 1n), isDisabledError);
    await assert.rejects(
      router.splitSwap(1_000n, TOKEN_A, TOKEN_B, WALLET, { routing: "split" }),
      isDisabledError,
      "an explicit split request fails instead of silently routing single",
    );
    await assert.rejects(
      router.quoteSplitSwap(1_000n, TOKEN_A, TOKEN_B, WALLET, { routing: "split" }),
      isDisabledError,
    );
    await assert.rejects(
      router.validateSplitSwap({ routing: "split" } as SplitSwapResult, WALLET),
      isDisabledError,
    );
  }

  // "auto" (the default) degrades to the normal single-route swap without
  // touching any split machinery.
  const single = {
    tradeInfo: { timestamp: 1, validUntil: 2 },
    calldata: { to: getChainConfig(CHAIN_IDS.BASE).ROUTER_ADDRESS, data: "0x", value: "0" },
    swapType: "ERC20ToERC20",
  } as unknown as SwapResult;
  let splitMachineryUsed = false;
  const context = {
    provider,
    chainConfig: getChainConfig(CHAIN_IDS.BASE),
    feeBps: 28n,
    affiliateFeeBps: "0",
    sdkVersion: "test",
    singleFallback: async () => single,
    findSplit: (async () => {
      splitMachineryUsed = true;
      throw new Error("solver must not run");
    }) as never,
  };
  const input = { amountIn: 1_000n, tokenIn: TOKEN_A, tokenOut: TOKEN_B, recipient: WALLET };
  const autoSwap = await prepareSplitSwap(input, context);
  assert.equal(autoSwap.routing, "single");
  assert.equal(autoSwap.calldata.to, getChainConfig(CHAIN_IDS.BASE).ROUTER_ADDRESS);
  const autoQuote = await prepareSplitQuote(input, context);
  assert.equal(autoQuote.routing, "single");
  assert.equal(splitMachineryUsed, false);

  // Exported low-level helpers refuse to discover routes or build calldata.
  const dummy = {} as never;
  await assert.rejects(
    findBestSplitRouting(provider, getChainConfig(CHAIN_IDS.BASE), 1n, TOKEN_A, TOKEN_B),
    isDisabledError,
  );
  assert.throws(() => buildSplitMultiSwapCalldata(dummy), isDisabledError);
  assert.throws(() => buildSplitMultiSwapWithIntegratorCalldata(dummy, `0x${"00".repeat(32)}`), isDisabledError);
  assert.throws(() => buildSplitAggregateTradeInfo(dummy, 28, 1n, "test"), isDisabledError);
  assert.throws(() => compareSplitEconomics(dummy), isDisabledError);
  await assert.rejects(quoteSplitGasCosts(dummy), isDisabledError);
  await assert.rejects(validateSplitExecution(dummy), isDisabledError);

  console.log("split routing kill switch: assertions passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
