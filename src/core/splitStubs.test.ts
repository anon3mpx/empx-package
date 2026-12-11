import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Provider } from "ethers";
import {
  CHAIN_IDS,
  SwapKind,
  SplitCalldataError,
  SplitEconomicsError,
  SPLIT_ECONOMICS_ERROR_CODES,
  buildSplitAggregateTradeInfo,
  buildSplitMultiSwapCalldata,
  buildSplitMultiSwapWithIntegratorCalldata,
  compareSplitEconomics,
  createRouter,
  extractSplitRevertReason,
  findBestSplitRouting,
  getChainConfig,
  pickSwapKind,
  quoteSplitGasCosts,
  validateSplitExecution,
  type SplitSwapResult,
} from "../index.js";

const provider = {} as Provider;
const WALLET = "0x00000000000000000000000000000000000000aa";
const TOKEN_A = "0x00000000000000000000000000000000000000a1";
const TOKEN_B = "0x00000000000000000000000000000000000000b2";

function isDisabledError(error: unknown): boolean {
  return (error as { code?: string }).code === "SPLIT_UNAVAILABLE"
    && /Split routing is disabled/.test((error as Error).message);
}

describe("splitStubs (disabled split routing compatibility)", () => {
  it("disables split routing on all split-configured chains and throws/rejects SPLIT_UNAVAILABLE", async () => {
    for (const chainId of [CHAIN_IDS.ARBITRUM, CHAIN_IDS.BASE, CHAIN_IDS.OPTIMISM]) {
      assert.ok(getChainConfig(chainId).MULTICALL_ROUTER_ADDRESS);
      const router = createRouter(chainId, provider);
      assert.equal(router.isSplitAvailable(), false);
      assert.throws(() => router.getSplitApprovalCalldata(TOKEN_A), isDisabledError);
      assert.throws(
        () => router.getSplitApprovalCalldataForAmount(TOKEN_A, { amount: 1n }),
        isDisabledError,
      );
      await assert.rejects(router.checkSplitAllowance(TOKEN_A, WALLET, 1n), isDisabledError);
      await assert.rejects(
        router.splitSwap(1_000n, TOKEN_A, TOKEN_B, WALLET, { routing: "split" }),
        isDisabledError,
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
  });

  it("degrades auto and single modes cleanly to single-route swap and quote", async () => {
    const router = createRouter(CHAIN_IDS.BASE, provider);
    const wrapAuto = await router.splitSwap(
      "1000",
      router.chain.NATIVE_ADDRESS,
      router.chain.WRAPPED_NATIVE,
      WALLET,
    );
    assert.equal(wrapAuto.routing, "single");
    assert.equal(wrapAuto.swapType, "WrapNative");
    assert.equal(wrapAuto.calldata.to, router.chain.WRAPPED_NATIVE);

    const wrapQuote = await router.quoteSplitSwap(
      "1000",
      router.chain.NATIVE_ADDRESS,
      router.chain.WRAPPED_NATIVE,
      WALLET,
      { routing: "single" },
    );
    assert.equal(wrapQuote.routing, "single");
    assert.equal(wrapQuote.executable, false);
    assert.equal(wrapQuote.validationStatus, "not_validated");
    assert.equal(wrapQuote.approvalRequired, false);
    assert.equal("calldata" in wrapQuote, false);

    await assert.rejects(
      router.splitSwap("1000", TOKEN_A, TOKEN_B, WALLET, { routing: "bogus" as never }),
      (err: unknown) => (err as { code?: string }).code === "INVALID_INPUT",
    );
  });

  it("rejects/throws SPLIT_UNAVAILABLE on low-level exported split helpers and preserves utility helpers", async () => {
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

    assert.equal(pickSwapKind(false, false), SwapKind.ERC20_TO_ERC20);
    assert.equal(pickSwapKind(true, false), SwapKind.NATIVE_TO_ERC20);
    assert.equal(pickSwapKind(false, true), SwapKind.ERC20_TO_NATIVE);
    assert.equal(extractSplitRevertReason({ reason: "Insufficient amountOut" }), "Insufficient amountOut");
    assert.equal(extractSplitRevertReason(null), "Unknown split simulation failure");
    assert.equal(new SplitCalldataError("INVALID_LEGS", "bad").code, "INVALID_LEGS");
    assert.equal(
      new SplitEconomicsError(SPLIT_ECONOMICS_ERROR_CODES.INVALID_INPUT, "bad").code,
      "INVALID_ECONOMICS_INPUT",
    );
  });
});
