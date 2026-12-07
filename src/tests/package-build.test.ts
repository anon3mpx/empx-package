import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const requiredFiles = [
  "dist/cjs/index.js",
  "dist/cjs/wallet.js",
  "dist/cjs/wallet/executionPlan.js",
  "dist/cjs/agent/schemas.js",
  "dist/cjs/adapters/viem.js",
  "dist/cjs/adapters/wagmi.js",
  "dist/cjs/positions/index.js",
  "dist/cjs/positions/sqd.js",
  "dist/cjs/chains/all_chains.json",
  "dist/cjs/core/abi_data.json",
  "dist/esm/index.js",
  "dist/esm/wallet.js",
  "dist/esm/wallet/executionPlan.js",
  "dist/esm/agent/schemas.js",
  "dist/esm/adapters/viem.js",
  "dist/esm/adapters/wagmi.js",
  "dist/esm/positions/index.js",
  "dist/esm/positions/sqd.js",
  "dist/esm/chains/all_chains.json",
  "dist/esm/core/abi_data.json",
  "dist/esm/package.json",
];

for (const file of requiredFiles) {
  assert.equal(existsSync(file), true, `missing built package file: ${file}`);
}

const cjsRoot = execSync("node -e \"const sdk=require('./dist/cjs'); console.log(typeof sdk.createRouter)\"").toString().trim();
assert.equal(cjsRoot, "function");

const cjsSplit = execSync("node -e \"const sdk=require('./dist/cjs'); const r=sdk.createRouter(8453); console.log(typeof r.splitSwap)\"").toString().trim();
assert.equal(cjsSplit, "function");

const cjsSplitV23 = execSync("node -e \"const sdk=require('./dist/cjs'); const r=sdk.createRouter(8453); console.log([typeof r.quoteSplitSwap,typeof r.validateSplitSwap,typeof sdk.quoteSplitGasCosts,typeof sdk.validateSplitExecution].join(','))\"").toString().trim();
assert.equal(cjsSplitV23, "function,function,function,function");

const cjsCapability = execSync("node -e \"const sdk=require('./dist/cjs'); const r=sdk.createRouter(42161); console.log(String(r.chain.SPLIT_EXECUTION_ENABLED))\"").toString().trim();
assert.equal(cjsCapability, "true");

const cjsVersion = execSync("node -e \"const sdk=require('./dist/cjs'); const r=sdk.createRouter(42161); r.prepareSwap('1',r.chain.NATIVE_ADDRESS,r.chain.WRAPPED_NATIVE,'0x0000000000000000000000000000000000000001').then(x=>console.log(x.tradeInfo.sdkVersion))\"").toString().trim();
assert.equal(cjsVersion, "2.7.1");

const cjsWallet = execSync("node -e \"const wallet=require('./dist/cjs/wallet.js'); console.log(typeof wallet.createBurnerWallet)\"").toString().trim();
assert.equal(cjsWallet, "function");

const cjsPlanner = execSync("node -e \"const planner=require('./dist/cjs/wallet/executionPlan.js'); console.log(typeof planner.prepareWalletSwap)\"").toString().trim();
assert.equal(cjsPlanner, "function");

const cjsWagmi = execSync("node -e \"const wagmi=require('./dist/cjs/adapters/wagmi.js'); console.log(typeof wagmi.toWagmiTransaction)\"").toString().trim();
assert.equal(cjsWagmi, "function");

const cjsPositions = execSync("node -e \"const positions=require('./dist/cjs/positions/index.js'); console.log(typeof positions.discoverPositions)\"").toString().trim();
assert.equal(cjsPositions, "function");

const cjsSqd = execSync("node -e \"const sqd=require('./dist/cjs/positions/sqd.js'); console.log([typeof sqd.SqdTransferDiscoverySource,typeof sqd.getSqdDataset,typeof sqd.getWalletPositions,typeof sqd.getWalletPositionsAcrossChains].join(','))\"").toString().trim();
assert.equal(cjsSqd, "function,function,function,function");

const esmRoot = execSync("node --input-type=module -e \"const sdk=await import('./dist/esm/index.js'); console.log(typeof sdk.createRouter)\"").toString().trim();
assert.equal(esmRoot, "function");

const esmSplit = execSync("node --input-type=module -e \"const sdk=await import('./dist/esm/index.js'); const r=sdk.createRouter(8453); console.log(typeof r.splitSwap)\"").toString().trim();
assert.equal(esmSplit, "function");

const esmSplitV23 = execSync("node --input-type=module -e \"const sdk=await import('./dist/esm/index.js'); const r=sdk.createRouter(8453); console.log([typeof r.quoteSplitSwap,typeof r.validateSplitSwap,typeof sdk.quoteSplitGasCosts,typeof sdk.validateSplitExecution].join(','))\"").toString().trim();
assert.equal(esmSplitV23, "function,function,function,function");

const esmCapability = execSync("node --input-type=module -e \"const sdk=await import('./dist/esm/index.js'); const r=sdk.createRouter(42161); console.log(String(r.chain.SPLIT_EXECUTION_ENABLED))\"").toString().trim();
assert.equal(esmCapability, "true");

const esmVersion = execSync("node --input-type=module -e \"const sdk=await import('./dist/esm/index.js'); const r=sdk.createRouter(42161); const x=await r.prepareSwap('1',r.chain.NATIVE_ADDRESS,r.chain.WRAPPED_NATIVE,'0x0000000000000000000000000000000000000001'); console.log(x.tradeInfo.sdkVersion)\"").toString().trim();
assert.equal(esmVersion, "2.7.1");

const esmWallet = execSync("node --input-type=module -e \"const wallet=await import('./dist/esm/wallet.js'); console.log(typeof wallet.createBurnerWallet)\"").toString().trim();
assert.equal(esmWallet, "function");

const esmPlanner = execSync("node --input-type=module -e \"const planner=await import('./dist/esm/wallet/executionPlan.js'); console.log(typeof planner.prepareWalletSwap)\"").toString().trim();
assert.equal(esmPlanner, "function");

const esmWagmi = execSync("node --input-type=module -e \"const wagmi=await import('./dist/esm/adapters/wagmi.js'); console.log(typeof wagmi.toWagmiTransaction)\"").toString().trim();
assert.equal(esmWagmi, "function");

const esmPositions = execSync("node --input-type=module -e \"const positions=await import('./dist/esm/positions/index.js'); console.log(typeof positions.discoverPositions)\"").toString().trim();
assert.equal(esmPositions, "function");

const esmSqd = execSync("node --input-type=module -e \"const sqd=await import('./dist/esm/positions/sqd.js'); console.log([typeof sqd.SqdTransferDiscoverySource,typeof sqd.getSqdDataset,typeof sqd.getWalletPositions,typeof sqd.getWalletPositionsAcrossChains].join(','))\"").toString().trim();
assert.equal(esmSqd, "function,function,function,function");

assert.doesNotMatch(
  readFileSync("dist/cjs/positions/index.js", "utf8"),
  /@subsquid\/evm-stream/,
);
assert.doesNotMatch(
  readFileSync("dist/esm/positions/index.js", "utf8"),
  /@subsquid\/evm-stream/,
);

const packageManifest = JSON.parse(readFileSync("package.json", "utf8")) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};
assert.equal(packageManifest.dependencies?.["@subsquid/evm-stream"], "^0.1.3");
assert.equal(packageManifest.devDependencies?.["@subsquid/evm-stream"], undefined);
assert.equal(packageManifest.peerDependencies?.["@subsquid/evm-stream"], undefined);

console.log("package-build: CJS and ESM outputs load");
