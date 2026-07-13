import assert from "node:assert/strict";
import { ethers, type Provider } from "ethers";
import {
  CHAIN_IDS,
  createAffiliateRouter,
  createRouter,
  createRouters,
} from "./index.js";
import { ERC20_ABI } from "./core/abi.js";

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
