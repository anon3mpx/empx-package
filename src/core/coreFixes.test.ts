import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Interface, Wallet, type FetchGetUrlFunc, type Provider, FetchRequest } from "ethers";
import {
  CHAIN_IDS,
  EmpxError,
  ERROR_CODES,
  TOOL_SCHEMAS,
  assertQuoteNotExpired,
  connectWagmi,
  createRouter,
  createX402GetUrlFunc,
  disablePairTypeFees,
  enablePairTypeFees,
  getChainConfig,
  getPairTypeConfig,
  getProtocolFeeBps,
  isPositiveBigInt,
  makeAffiliateConfig,
  parseWalletCapabilities,
  prepareWalletSwap,
  readPermitMetadata,
  setProtocolFeeBps,
  signPermit,
  validateAffiliateConfig,
  validateTradeParams,
} from "../index.js";

const ADDR_A = "0x00000000000000000000000000000000000000a1";
const ADDR_B = "0x00000000000000000000000000000000000000b2";
const WALLET = "0x00000000000000000000000000000000000000aa";

describe("core & wallet correctness regressions", () => {
  it("rejects empty integratorId string and freezes chain registry entries", () => {
    assert.throws(
      () => createRouter(CHAIN_IDS.PULSECHAIN, {} as Provider, { integratorId: "" }),
      (err: unknown) => err instanceof EmpxError && err.code === ERROR_CODES.INVALID_INPUT,
    );
    const cfg = getChainConfig(CHAIN_IDS.ARBITRUM);
    assert.equal(Object.isFrozen(cfg), true);
    assert.equal("usesPLS" in cfg, false);
  });

  it("enforces fee upper bounds, integer pair-type fees, and immutable getPairTypeConfig", () => {
    const prev = getProtocolFeeBps();
    try {
      assert.throws(() => setProtocolFeeBps(10_000), /below 100%/);
      assert.throws(() => setProtocolFeeBps(15_000), /below 100%/);
      assert.throws(() => enablePairTypeFees({ volatileStableBps: 15.5 }), /finite integer/);

      const enabled = enablePairTypeFees({ volatileStableBps: 15 });
      enabled.volatileStableBps = 9999;
      assert.equal(getPairTypeConfig()?.volatileStableBps, 15);
    } finally {
      setProtocolFeeBps(prev);
      disablePairTypeFees();
    }
  });

  it("hardens validators against boolean amounts, non-string addresses, self-swaps, and zero validUntil", () => {
    assert.equal(isPositiveBigInt(true), false);
    assert.equal(isPositiveBigInt([100]), false);
    assert.equal(isPositiveBigInt(" 5 "), false);
    assert.equal(isPositiveBigInt("0x10"), false);
    assert.equal(isPositiveBigInt("100"), true);
    assert.equal(isPositiveBigInt(100n), true);

    assert.throws(
      () => validateTradeParams({
        amountIn: "100",
        tokenIn: null as unknown as string,
        tokenOut: ADDR_B,
        maxSteps: 3,
        slippageBps: 100,
        nativeAddress: "0x0000000000000000000000000000000000000000",
      }),
      (err: unknown) => err instanceof EmpxError && err.code === ERROR_CODES.INVALID_ADDRESS,
    );

    assert.throws(
      () => validateTradeParams({
        amountIn: "100",
        tokenIn: ADDR_A,
        tokenOut: ADDR_A.toUpperCase().replace("0X", "0x"),
        maxSteps: 3,
        slippageBps: 100,
        nativeAddress: "0x0000000000000000000000000000000000000000",
      }),
      (err: unknown) => err instanceof EmpxError && err.code === ERROR_CODES.INVALID_INPUT,
    );

    assert.throws(
      () => validateAffiliateConfig(null as never),
      (err: unknown) => err instanceof EmpxError && err.code === ERROR_CODES.INVALID_AFFILIATE,
    );

    assert.throws(
      () => assertQuoteNotExpired({ quoteId: "q0", validUntil: 0 }),
      (err: unknown) => err instanceof EmpxError && err.code === ERROR_CODES.QUOTE_EXPIRED,
    );

    assert.throws(
      () => makeAffiliateConfig({ address: ADDR_A, tier: "toString" as never }),
      /unknown tier/,
    );
  });

  it("throws NO_ROUTE_FOUND instead of TypeError when findBestPath returns empty amounts", async () => {
    const iface = new Interface([
      "function findBestPath(uint256,address,address,uint256) view returns (tuple(uint256[] amounts, address[] adapters, address[] path, uint256 gasEstimate))",
    ]);
    const emptyProvider = {
      async call() {
        return iface.encodeFunctionResult("findBestPath", [{
          amounts: [], adapters: [], path: [], gasEstimate: 0n,
        }]);
      },
    } as unknown as Provider;

    const router = createRouter(CHAIN_IDS.BASE, emptyProvider);
    await assert.rejects(
      router.getTradeInfo("1000", ADDR_A, ADDR_B),
      (err: unknown) => err instanceof EmpxError && err.code === ERROR_CODES.NO_ROUTE_FOUND,
    );
  });

  it("parses EIP-5792 v2.0.0 atomic status (supported/ready) and case-insensitive hex chainIds", () => {
    assert.equal(
      parseWalletCapabilities({ "0xA4B1": { atomic: { status: "supported" } } }, "0xa4b1").canBatch,
      true,
    );
    assert.equal(
      parseWalletCapabilities({ "0xa4b1": { atomic: { status: "ready" } } }, "0xA4B1").canBatch,
      true,
    );
    assert.equal(
      parseWalletCapabilities({ "0xa4b1": { atomic: { status: "unsupported" } } }, "0xa4b1").canBatch,
      false,
    );
  });

  it("reads permit metadata in parallel, caches static name/version, and avoids prompting permit on integrator routers", async () => {
    const permitIface = new Interface([
      "function name() view returns (string)",
      "function version() view returns (string)",
      "function nonces(address) view returns (uint256)",
    ]);
    let nameCalls = 0;
    let nonceCalls = 0;
    const provider = {
      async call(tx: { data: string }) {
        if (tx.data.startsWith(permitIface.getFunction("name")!.selector)) {
          nameCalls++;
          return permitIface.encodeFunctionResult("name", ["USD Coin"]);
        }
        if (tx.data.startsWith(permitIface.getFunction("version")!.selector)) {
          return permitIface.encodeFunctionResult("version", ["2"]);
        }
        if (tx.data.startsWith(permitIface.getFunction("nonces")!.selector)) {
          nonceCalls++;
          return permitIface.encodeFunctionResult("nonces", [7n]);
        }
        throw new Error("unexpected");
      },
    } as unknown as Provider;

    const first = await readPermitMetadata({ provider, tokenAddress: ADDR_A, owner: WALLET });
    const second = await readPermitMetadata({ provider, tokenAddress: ADDR_A, owner: WALLET });
    assert.deepEqual(first, { tokenName: "USD Coin", tokenVersion: "2", nonce: 7n });
    assert.deepEqual(second, first);
    assert.equal(nameCalls, 1, "name() is cached per provider");
    assert.equal(nonceCalls, 2, "nonces() is always read fresh");

    // Integrator router must NOT call signTypedData when preferPermit is set.
    let signCalled = false;
    const fakeSigner = {
      async signTypedData() {
        signCalled = true;
        throw new Error("should not be called");
      },
    } as never;
    const baseRouter = createRouter(CHAIN_IDS.BASE, provider, { integratorId: `0x${"11".repeat(32)}` });
    const mockRouter = {
      ...baseRouter,
      prepareSwap: async () => ({
        tradeInfo: {
          amountIn: "100", amountOut: "90", fee: "28", affiliateFee: "0", totalFeeBps: "28",
          amounts: ["100", "90"], path: [ADDR_A, ADDR_B], adapters: [ADDR_A], gasEstimate: "1",
          quoteId: "q", timestamp: Date.now(), validUntil: Date.now() + 60_000, sdkVersion: "2.8.0",
        },
        calldata: { to: baseRouter.chain.ROUTER_ADDRESS, data: "0x1234", value: "0" },
        swapType: "ERC20ToERC20" as const,
      }),
      checkAllowance: async () => ({ approved: false, allowance: "0" }),
    };

    const plan = await prepareWalletSwap({
      router: mockRouter,
      account: WALLET,
      amountIn: "100",
      tokenIn: ADDR_A,
      tokenOut: ADDR_B,
      recipient: WALLET,
      preferPermit: true,
      permit: { signer: fakeSigner, tokenName: "USD Coin", tokenVersion: "2", nonce: "0" },
    });
    assert.equal(signCalled, false);
    assert.equal(plan.strategy, "approval-then-swap");

    // Explicit signPermit should use cached version "2" when omitted (USDC safety)
    const wallet = Wallet.createRandom();
    const sig = await signPermit({
      signer: wallet,
      provider,
      owner: wallet.address,
      spender: ADDR_B,
      tokenAddress: ADDR_A,
      value: "100",
      chainId: 8453,
      deadline: "999999",
    });
    assert.ok(sig.v === 27 || sig.v === 28);
  });

  it("propagates EIP-1193 user rejection (4001) out of prepareWalletSwap permit flow", async () => {
    const baseRouter = createRouter(CHAIN_IDS.BASE, {} as Provider);
    const mockRouter = {
      ...baseRouter,
      prepareSwap: async () => ({
        tradeInfo: {
          amountIn: "100", amountOut: "90", fee: "28", affiliateFee: "0", totalFeeBps: "28",
          amounts: ["100", "90"], path: [ADDR_A, ADDR_B], adapters: [ADDR_A], gasEstimate: "1",
          quoteId: "q", timestamp: Date.now(), validUntil: Date.now() + 60_000, sdkVersion: "2.8.0",
        },
        calldata: { to: baseRouter.chain.ROUTER_ADDRESS, data: "0x1234", value: "0" },
        swapType: "ERC20ToERC20" as const,
      }),
      checkAllowance: async () => ({ approved: false, allowance: "0" }),
    };
    const rejectingSigner = {
      async signTypedData() {
        const e = new Error("User rejected") as Error & { code: number };
        e.code = 4001;
        throw e;
      },
    } as never;

    await assert.rejects(
      prepareWalletSwap({
        router: mockRouter,
        account: WALLET,
        amountIn: "100",
        tokenIn: ADDR_A,
        tokenOut: ADDR_B,
        recipient: WALLET,
        preferPermit: true,
        permit: { signer: rejectingSigner, tokenName: "T", tokenVersion: "1", nonce: "0" },
      }),
      /User rejected/,
    );
  });

  it("preserves signer.provider in connectWagmi and keeps agent schemas accurate", () => {
    const customProvider = { isCustom: true } as unknown as Provider;
    const signer = { provider: customProvider } as never;
    const info = connectWagmi(signer, WALLET);
    assert.equal(info.provider, customProvider);

    assert.match(TOOL_SCHEMAS.getTradeInfo.description, /60-second TTL/);
    const affProps = (TOOL_SCHEMAS.createRouters.inputSchema as any).properties.affiliate.properties.feeBps;
    assert.equal(affProps.minimum, 1);
    assert.equal(affProps.maximum, 9000);
  });

  it("hardens x402 provider: caches getAddress, clamps huge maxTimeoutSeconds, survives onPayment throws", async () => {
    const wallet = Wallet.createRandom();
    let getAddrCalls = 0;
    const origGetAddress = wallet.getAddress.bind(wallet);
    (wallet as any).getAddress = async () => {
      getAddrCalls++;
      return origGetAddress();
    };

    const challenge = {
      x402Version: 2,
      accepts: [{
        scheme: "exact",
        network: "eip155:8453",
        amount: "100",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        payTo: ADDR_A,
        maxTimeoutSeconds: 999_999_999,
        extra: { name: "USD Coin", version: "2" },
      }],
    };
    const encodedChallenge = Buffer.from(JSON.stringify(challenge)).toString("base64");
    const signedPayloads: any[] = [];

    const mockTransport: FetchGetUrlFunc = async (req) => {
      const sigHeader = req.getHeader("payment-signature");
      if (!sigHeader) {
        return {
          statusCode: 402,
          statusMessage: "Payment Required",
          headers: { "payment-required": encodedChallenge },
          body: new Uint8Array(),
        };
      }
      signedPayloads.push(JSON.parse(Buffer.from(sigHeader, "base64").toString("utf8")));
      return {
        statusCode: 200,
        statusMessage: "OK",
        headers: {} as Record<string, string>,
        body: new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"result":"0x1"}'),
      };
    };

    const getUrl = createX402GetUrlFunc(
      {
        endpoint: "https://x402.example/base",
        paymentSigner: wallet,
        onPayment: () => { throw new Error("logger crash"); },
      },
      mockTransport,
    );

    const res1 = await getUrl(new FetchRequest("https://x402.example/base"));
    const res2 = await getUrl(new FetchRequest("https://x402.example/base"));
    assert.equal(res1.statusCode, 200);
    assert.equal(res2.statusCode, 200);
    assert.equal(getAddrCalls, 1, "signer.getAddress() cached across paid calls");

    const nowSec = Math.floor(Date.now() / 1000);
    const validBefore = Number(signedPayloads[0].payload.authorization.validBefore);
    assert.ok(validBefore <= nowSec + 3_605, "huge maxTimeoutSeconds clamped to <= 1h");
  });

  it("rejects native-token swaps on Arc while keeping ERC-20 and other chains' native swaps", async () => {
    const NATIVE = "0x0000000000000000000000000000000000000000";
    const offline = {
      call: async () => { throw new Error("RPC must not be reached"); },
    } as unknown as Provider;
    const isNativeRejection = (err: unknown) =>
      err instanceof EmpxError && err.code === ERROR_CODES.INVALID_INPUT && /Native-token swaps/.test(err.message);

    const arc = createRouter(CHAIN_IDS.ARC, offline);
    const usdc = arc.chain.USD_STABLE;
    const tradeInfo = {
      amountIn: "1000000", amountOut: "1", fee: "9", affiliateFee: "0", totalFeeBps: "9",
      amounts: ["1000000", "1"], path: [usdc, ADDR_A], adapters: [arc.chain.ADAPTERS[0]],
      gasEstimate: "0", quoteId: "q", timestamp: Date.now(), validUntil: Date.now() + 60_000, sdkVersion: "test",
    };

    await assert.rejects(arc.swap("1000000", NATIVE, usdc, WALLET), isNativeRejection);
    await assert.rejects(arc.swap("1000000", usdc, NATIVE, WALLET), isNativeRejection);
    await assert.rejects(arc.getTradeInfo("1000000", NATIVE, usdc), isNativeRejection);
    await assert.rejects(arc.findBestPath("1000000", usdc, NATIVE), isNativeRejection);
    assert.throws(() => arc.getSwapFromNativeCalldata(tradeInfo, WALLET), isNativeRejection);
    assert.throws(() => arc.getSwapToNativeCalldata(tradeInfo, WALLET), isNativeRejection);
    assert.throws(() => arc.getWrapCalldata(tradeInfo), isNativeRejection);
    assert.throws(() => arc.getUnwrapCalldata(tradeInfo), isNativeRejection);
    assert.equal(arc.getSwapCalldata(tradeInfo, WALLET).to, arc.chain.ROUTER_ADDRESS);

    const robinhood = createRouter(CHAIN_IDS.ROBINHOOD, offline);
    const fromNative = robinhood.getSwapFromNativeCalldata(
      { ...tradeInfo, path: [robinhood.chain.WRAPPED_NATIVE, robinhood.chain.USD_STABLE] },
      WALLET,
    );
    assert.equal(fromNative.to, robinhood.chain.ROUTER_ADDRESS);
    assert.equal(fromNative.value, "1000000");
  });
});
