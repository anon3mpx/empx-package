import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const packageManifest = JSON.parse(readFileSync("package.json", "utf8")) as {
  version: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

const requiredFiles = [
  "dist/cjs/index.js",
  "dist/cjs/index.d.ts",
  "dist/cjs/wallet.js",
  "dist/cjs/wallet/eip6963.js",
  "dist/cjs/wallet/eip5792.js",
  "dist/cjs/wallet/executionPlan.js",
  "dist/cjs/agent/schemas.js",
  "dist/cjs/adapters/viem.js",
  "dist/cjs/adapters/wagmi.js",
  "dist/cjs/positions/index.js",
  "dist/cjs/positions/sqd.js",
  "dist/cjs/chains/all_chains.json",
  "dist/cjs/core/abi_data.json",
  "dist/esm/index.js",
  "dist/esm/index.d.ts",
  "dist/esm/wallet.js",
  "dist/esm/wallet/eip6963.js",
  "dist/esm/wallet/eip5792.js",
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

// Verify zero broken .map files leak into published dist/
function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}
const mapFiles = walkFiles("dist").filter((f) => f.endsWith(".map"));
assert.deepEqual(mapFiles, [], `broken .map files should not ship in dist/: ${mapFiles.join(", ")}`);

// Verify all 10 CJS entrypoints in ONE child process (instead of 10 sequential spawns).
const cjsCheck = `
const assert = require("node:assert/strict");
(async () => {
  const sdk = require("./dist/cjs/index.js");
  assert.equal(typeof sdk.createRouter, "function");
  const base = sdk.createRouter(8453);
  assert.equal(typeof base.splitSwap, "function");
  assert.equal(typeof base.quoteSplitSwap, "function");
  assert.equal(typeof base.validateSplitSwap, "function");
  assert.equal(typeof sdk.quoteSplitGasCosts, "function");
  assert.equal(typeof sdk.validateSplitExecution, "function");
  assert.equal(base.isSplitAvailable(), false);

  const arb = sdk.createRouter(42161);
  assert.equal(arb.chain.SPLIT_EXECUTION_ENABLED, true);
  const prepared = await arb.prepareSwap("1", arb.chain.NATIVE_ADDRESS, arb.chain.WRAPPED_NATIVE, "0x0000000000000000000000000000000000000001");
  assert.equal(prepared.tradeInfo.sdkVersion, ${JSON.stringify(packageManifest.version)});

  assert.equal(typeof require("./dist/cjs/wallet.js").createBurnerWallet, "function");
  assert.equal(typeof require("./dist/cjs/wallet/eip6963.js").discoverInjectedProviders, "function");
  assert.equal(typeof require("./dist/cjs/wallet/eip5792.js").parseWalletCapabilities, "function");
  assert.equal(typeof require("./dist/cjs/wallet/executionPlan.js").prepareWalletSwap, "function");
  assert.equal(typeof require("./dist/cjs/agent/schemas.js").getOpenAITools, "function");
  assert.equal(typeof require("./dist/cjs/adapters/viem.js").toViemTransaction, "function");
  assert.equal(typeof require("./dist/cjs/adapters/wagmi.js").toWagmiTransaction, "function");
  assert.equal(typeof require("./dist/cjs/positions/index.js").discoverPositions, "function");

  const sqd = require("./dist/cjs/positions/sqd.js");
  assert.equal(typeof sqd.SqdTransferDiscoverySource, "function");
  assert.equal(typeof sqd.getSqdDataset, "function");
  assert.equal(typeof sqd.getWalletPositions, "function");
  assert.equal(typeof sqd.getWalletPositionsAcrossChains, "function");
})().catch((e) => { console.error(e); process.exit(1); });
`;

// Verify all 10 ESM entrypoints in ONE child process.
const esmCheck = `
import assert from "node:assert/strict";
const sdk = await import("./dist/esm/index.js");
assert.equal(typeof sdk.createRouter, "function");
const base = sdk.createRouter(8453);
assert.equal(typeof base.splitSwap, "function");
assert.equal(typeof base.quoteSplitSwap, "function");
assert.equal(typeof base.validateSplitSwap, "function");
assert.equal(typeof sdk.quoteSplitGasCosts, "function");
assert.equal(typeof sdk.validateSplitExecution, "function");
assert.equal(base.isSplitAvailable(), false);

const arb = sdk.createRouter(42161);
assert.equal(arb.chain.SPLIT_EXECUTION_ENABLED, true);
const prepared = await arb.prepareSwap("1", arb.chain.NATIVE_ADDRESS, arb.chain.WRAPPED_NATIVE, "0x0000000000000000000000000000000000000001");
assert.equal(prepared.tradeInfo.sdkVersion, ${JSON.stringify(packageManifest.version)});

assert.equal(typeof (await import("./dist/esm/wallet.js")).createBurnerWallet, "function");
assert.equal(typeof (await import("./dist/esm/wallet/eip6963.js")).discoverInjectedProviders, "function");
assert.equal(typeof (await import("./dist/esm/wallet/eip5792.js")).parseWalletCapabilities, "function");
assert.equal(typeof (await import("./dist/esm/wallet/executionPlan.js")).prepareWalletSwap, "function");
assert.equal(typeof (await import("./dist/esm/agent/schemas.js")).getOpenAITools, "function");
assert.equal(typeof (await import("./dist/esm/adapters/viem.js")).toViemTransaction, "function");
assert.equal(typeof (await import("./dist/esm/adapters/wagmi.js")).toWagmiTransaction, "function");
assert.equal(typeof (await import("./dist/esm/positions/index.js")).discoverPositions, "function");

const sqd = await import("./dist/esm/positions/sqd.js");
assert.equal(typeof sqd.SqdTransferDiscoverySource, "function");
assert.equal(typeof sqd.getSqdDataset, "function");
assert.equal(typeof sqd.getWalletPositions, "function");
assert.equal(typeof sqd.getWalletPositionsAcrossChains, "function");
`;

execFileSync(process.execPath, ["-e", cjsCheck], { stdio: "inherit" });
execFileSync(process.execPath, ["--input-type=module", "-e", esmCheck], { stdio: "inherit" });

// Confirm @subsquid/evm-stream is completely eliminated from dist/ and manifest.
for (const file of [
  "dist/cjs/positions/index.js",
  "dist/esm/positions/index.js",
  "dist/cjs/positions/discovery/sqdTransferSource.js",
  "dist/esm/positions/discovery/sqdTransferSource.js",
]) {
  assert.doesNotMatch(readFileSync(file, "utf8"), /@subsquid\/evm-stream/);
}
assert.equal(packageManifest.dependencies?.["@subsquid/evm-stream"], undefined);
assert.equal(packageManifest.devDependencies?.["@subsquid/evm-stream"], undefined);
assert.equal(packageManifest.peerDependencies?.["@subsquid/evm-stream"], undefined);

console.log("package-build: all 10 CJS and ESM entrypoints verified");
