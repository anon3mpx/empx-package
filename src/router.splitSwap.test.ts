import assert from "node:assert/strict";
import { ethers, type Provider } from "ethers";
import {
  CHAIN_IDS,
  createAffiliateRouter,
  createRouter,
  createRouters,
} from "./index.js";
import { ERC20_ABI, ETH_ROUTER_ABI } from "./core/abi.js";
import {
  ARBITRUM_SPLIT_SWAP_FAILURE,
  ARBITRUM_SPLIT_SWAP_FAILURE_PATH,
} from "./tests/fixtures/arbitrumSplitSwapFailure.js";
import { setSplitRoutingEnabledForTesting } from "./core/splitFeature.js";

// Split routing is disabled in releases; these tests cover the dormant
// implementation so it stays correct until it is re-enabled or replaced.
setSplitRoutingEnabledForTesting(true);

const provider = {} as Provider;
const integratorId = `0x${"ab".repeat(32)}`;

const routers = [
  createRouter(CHAIN_IDS.BASE, provider),
  createAffiliateRouter(CHAIN_IDS.BASE, integratorId, provider),
  ...Object.values(
    createRouters([CHAIN_IDS.BASE, CHAIN_IDS.ARBITRUM], {
      defaultProvider: provider,
    }),
  ),
];

for (const router of routers) {
  assert.equal(typeof router.splitSwap, "function");
  assert.equal(typeof router.quoteSplitSwap, "function");
  assert.equal(typeof router.validateSplitSwap, "function");
  assert.equal(typeof router.checkSplitAllowance, "function");
  assert.equal(typeof router.getSplitApprovalCalldata, "function");
  assert.equal(typeof router.getSplitApprovalCalldataForAmount, "function");
}

const base = createRouter(CHAIN_IDS.BASE, provider);
const token = ethers.getAddress(`0x${"01".repeat(20)}`);
const approval = base.getSplitApprovalCalldataForAmount(token, {
  mode: "exact",
  amount: "123",
});
const approvalInterface = new ethers.Interface(ERC20_ABI as ethers.InterfaceAbi);
const decodedApproval = approvalInterface.decodeFunctionData("approve", approval.data);
assert.equal(decodedApproval[0], base.chain.MULTICALL_ROUTER_ADDRESS);
assert.equal(decodedApproval[1], 123n);

const recipient = ethers.getAddress(`0x${"02".repeat(20)}`);
const originalNow = Date.now;
const cryptoObject = globalThis.crypto;
const originalRandomUUID = cryptoObject.randomUUID;

class CountingPathProvider {
  calls = 0;
  findBestCalls = 0;

  async call(tx: { data: string }): Promise<string> {
    this.calls++;
    const findBestSelector = ethers.id(
      "findBestPath(uint256,address,address,uint256)",
    ).slice(0, 10);
    if (tx.data.slice(0, 10) !== findBestSelector) {
      throw new Error("registry method unavailable in baseline-only provider");
    }
    this.findBestCalls++;
    const amountIn = BigInt(`0x${tx.data.slice(10, 74)}`);
    return ethers.AbiCoder.defaultAbiCoder().encode(
      ["tuple(uint256[] amounts,address[] adapters,address[] path,uint256 gasEstimate)"],
      [
        {
          amounts: [amountIn, amountIn],
          adapters: [ethers.getAddress(`0x${"11".repeat(20)}`)],
          path: [base.chain.WRAPPED_NATIVE, base.chain.USD_STABLE],
          gasEstimate: 0,
        },
      ],
    );
  }

  async getNetwork() { return { chainId: BigInt(CHAIN_IDS.BASE), name: "base-test" }; }
  async resolveName(name: string) { return name; }
  async getBlockNumber() { return 1; }
  destroy() { /* no-op */ }
}

class CapturedFailureProvider {
  private readonly routerInterface = new ethers.Interface(
    ETH_ROUTER_ABI as ethers.InterfaceAbi,
  );

  async call(tx: { data: string }): Promise<string> {
    const decoded = this.routerInterface.decodeFunctionData(
      "findBestPath",
      tx.data,
    );
    const amountIn = decoded[0] as bigint;
    const maxSteps = Number(decoded[3]);
    const cyclic = maxSteps >= 3;
    const path = cyclic
      ? [...ARBITRUM_SPLIT_SWAP_FAILURE_PATH]
      : [
          ARBITRUM_SPLIT_SWAP_FAILURE.tokenIn,
          ARBITRUM_SPLIT_SWAP_FAILURE.tokenOut,
        ];
    const adapters = cyclic
      ? [...ARBITRUM_SPLIT_SWAP_FAILURE.adapterSequence]
      : [ARBITRUM_SPLIT_SWAP_FAILURE.adapterSequence[0]];
    const amountOut = amountIn * BigInt(2);
    const amounts = path.map((_, index) =>
      index === 0 ? amountIn : amountOut);

    return ethers.AbiCoder.defaultAbiCoder().encode(
      ["tuple(uint256[] amounts,address[] adapters,address[] path,uint256 gasEstimate)"],
      [{ amounts, adapters, path, gasEstimate: 100_000 }],
    );
  }

  async getNetwork() {
    return { chainId: BigInt(CHAIN_IDS.ARBITRUM), name: "arbitrum-regression" };
  }
  async resolveName(name: string) { return name; }
  async getBlockNumber() { return 1; }
  destroy() { /* no-op */ }
}

async function run(): Promise<void> {
  Date.now = () => 1_700_000_000_000;
  Object.defineProperty(cryptoObject, "randomUUID", {
    configurable: true,
    value: () => "00000000-0000-4000-8000-000000000000",
  });

  try {
    const normal = await base.swap(
      "1000",
      base.chain.NATIVE_ADDRESS,
      base.chain.WRAPPED_NATIVE,
      recipient,
    );
    const explicitSingle = await base.splitSwap(
      "1000",
      base.chain.NATIVE_ADDRESS,
      base.chain.WRAPPED_NATIVE,
      recipient,
      { routing: "single" },
    );

    assert.equal(explicitSingle.routing, "single");
    assert.deepEqual(explicitSingle.tradeInfo, normal.tradeInfo);
    assert.deepEqual(explicitSingle.calldata, normal.calldata);
    assert.equal(explicitSingle.swapType, normal.swapType);

    const quoteOnlySingle = await base.quoteSplitSwap(
      "1000",
      base.chain.NATIVE_ADDRESS,
      base.chain.WRAPPED_NATIVE,
      recipient,
      { routing: "single" },
    );
    assert.equal(quoteOnlySingle.routing, "single");
    assert.equal(quoteOnlySingle.executable, false);
    assert.equal(quoteOnlySingle.validationStatus, "not_validated");
    assert.equal(quoteOnlySingle.approvalRequired, false);
    assert.equal("calldata" in quoteOnlySingle, false);
    assert.deepEqual(quoteOnlySingle.tradeInfo, normal.tradeInfo);

    const countingProvider = new CountingPathProvider();
    const quoteRouter = createRouter(
      CHAIN_IDS.BASE,
      countingProvider as unknown as Provider,
    );
    const autoSingle = await quoteRouter.splitSwap(
      "1000000",
      quoteRouter.chain.WRAPPED_NATIVE,
      quoteRouter.chain.USD_STABLE,
      recipient,
      { routing: "auto", maxSplits: 3 },
    );

    assert.equal(autoSingle.routing, "single");
    assert.equal(
      countingProvider.findBestCalls,
      1,
      "auto fallback uses exactly one full-size findBestPath baseline",
    );

    const capturedRouter = createRouter(
      CHAIN_IDS.ARBITRUM,
      new CapturedFailureProvider() as unknown as Provider,
    );
    const capturedFallback = await capturedRouter.splitSwap(
      ARBITRUM_SPLIT_SWAP_FAILURE.amountIn,
      ARBITRUM_SPLIT_SWAP_FAILURE.tokenIn,
      ARBITRUM_SPLIT_SWAP_FAILURE.tokenOut,
      recipient,
      { routing: "auto", maxSteps: 3 },
    );

    assert.equal(capturedFallback.routing, "single");
    assert.deepEqual(
      capturedFallback.tradeInfo.path.map((address) => address.toLowerCase()),
      [
        ARBITRUM_SPLIT_SWAP_FAILURE.tokenIn,
        ARBITRUM_SPLIT_SWAP_FAILURE.tokenOut,
      ],
    );
    assert.notEqual(
      capturedFallback.calldata.to.toLowerCase(),
      ARBITRUM_SPLIT_SWAP_FAILURE.multicall.toLowerCase(),
      "captured unsafe split shape falls back to ordinary router calldata",
    );
  } finally {
    Date.now = originalNow;
    Object.defineProperty(cryptoObject, "randomUUID", {
      configurable: true,
      value: originalRandomUUID,
    });
  }

  console.log("router.splitSwap: factory, approval, and single-routing tests passed");
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
