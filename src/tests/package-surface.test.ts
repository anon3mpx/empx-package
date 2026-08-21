import assert from "node:assert/strict";
import * as root from "../index.js";

const requiredRootExports = [
  "createRouter",
  "createAffiliateRouter",
  "createRouters",
  "getAllChainRouters",
  "setProtocolFeeBps",
  "getProtocolFeeBps",
  "enablePairTypeFees",
  "disablePairTypeFees",
  "connectMetaMask",
  "connectRabby",
  "connectInjected",
  "connectWagmi",
  "TOOL_SCHEMAS",
  "prepareWalletSwap",
  "parseWalletCapabilities",
  "canSendWalletCalls",
  "signPermit",
  "toViemTransaction",
  "toWagmiTransaction",
  "buildSplitMultiSwapWithIntegratorCalldata",
  "quoteSplitGasCosts",
  "validateSplitExecution",
] as const;

for (const key of requiredRootExports) {
  assert.notEqual(root[key], undefined, `missing root export: ${key}`);
}

const requiredToolSchemas = [
  "prepareSwap",
  "executeSwap",
  "getApprovalCalldataForAmount",
] as const;

for (const key of requiredToolSchemas) {
  assert.notEqual(root.TOOL_SCHEMAS[key], undefined, `missing tool schema: ${key}`);
}

const splitRouter = root.createRouter(root.CHAIN_IDS.BASE);
assert.equal(typeof splitRouter.splitSwap, "function");
assert.equal(typeof splitRouter.quoteSplitSwap, "function");
assert.equal(typeof splitRouter.validateSplitSwap, "function");
assert.equal(typeof splitRouter.checkSplitAllowance, "function");
assert.equal(typeof splitRouter.getSplitApprovalCalldataForAmount, "function");

console.log("package-surface: required root exports and tool schemas present");
