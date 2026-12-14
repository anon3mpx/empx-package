// ─── Smoke Test: Validates imports, router creation, and core types ──────────
// Runs without any RPC calls — safe for CI/CD and offline use.
// Usage: npx tsx src/tests/smoke.test.ts

import {
  createRouter, createAffiliateRouter, createRouters, getAllChainRouters,
  getChainConfig, getAllChains, getSupportedChainIds,
  CHAIN_IDS, CHAINS, stripRouterAbi,
  getProtocolFeeBps, setProtocolFeeBps,
  EmpxError, ERROR_CODES,
  BASE_ROUTER_ABI, PLS_ROUTER_ABI, ETH_ROUTER_ABI,
  BASE_INTEGRATOR_ROUTER_ABI, PLS_INTEGRATOR_ROUTER_ABI, ETH_INTEGRATOR_ROUTER_ABI,
  ERC20_ABI,
  validateTradeParams, validateAffiliateConfig, isValidAddress, isPositiveBigInt,
  enablePairTypeFees, disablePairTypeFees, isPairTypeFeesEnabled,
  makeAffiliateConfig, classifyAffiliateTier, AFFILIATE_TIER_BPS,
  TOOL_SCHEMAS, getOpenAITools,
  createBurnerWallet, fromMnemonic,
} from "../index.js";
import { ethers } from "ethers";

let passed = 0;
let failed = 0;
const errors: string[] = [];

function assert(condition: boolean, name: string, detail?: string) {
  if (condition) { passed++; return; }
  failed++;
  const msg = `FAIL: ${name}${detail ? ` — ${detail}` : ""}`;
  console.error(msg);
  errors.push(msg);
}

// ─── Chain registry ──────────────────────────────────────────────────────────

console.log("\n─── Chain registry ───");

const allChains = getAllChains();
assert(allChains.length >= 18, "getAllChains returns >= 18 chains", `got ${allChains.length}`);

const chainIds = getSupportedChainIds();
assert(chainIds.includes(42161), "getSupportedChainIds includes Arbitrum");
assert(chainIds.includes(369), "getSupportedChainIds includes PulseChain");
assert(chainIds.includes(56), "getSupportedChainIds includes BSC");

for (const id of [42161, 369, 8453, 56, 10, 137, 143]) {
  const cfg = getChainConfig(id);
  assert(!!cfg, `getChainConfig(${id}) returns config`);
  assert(!!cfg.ROUTER_ADDRESS, `Chain ${id} has ROUTER_ADDRESS`);
  assert(!!cfg.NATIVE_ADDRESS, `Chain ${id} has NATIVE_ADDRESS`);
  assert(!!cfg.WRAPPED_NATIVE, `Chain ${id} has WRAPPED_NATIVE`);
  assert(!!cfg.USD_STABLE, `Chain ${id} has USD_STABLE`);
  assert(cfg.STABLE_TOKENS.length > 0, `Chain ${id} has STABLE_TOKENS`);
  assert(cfg.TRUSTED_TOKENS.length > 0, `Chain ${id} has TRUSTED_TOKENS`);
  assert(cfg.ADAPTERS.length > 0, `Chain ${id} has ADAPTERS`);
  assert(!!cfg.routerAbi, `Chain ${id} has routerAbi`);
  assert(!!cfg.nativeSwapFns.fromNative, `Chain ${id} has nativeSwapFns.fromNative`);
  assert(!!cfg.nativeSwapFns.toNative, `Chain ${id} has nativeSwapFns.toNative`);
}

const stripped = stripRouterAbi(getChainConfig(42161));
assert(!("routerAbi" in stripped), "stripRouterAbi removes routerAbi");

assert(CHAIN_IDS.ARBITRUM === 42161, "CHAIN_IDS.ARBITRUM = 42161");
assert(CHAIN_IDS.BASE === 8453, "CHAIN_IDS.BASE = 8453");
assert(CHAIN_IDS.PULSECHAIN === 369, "CHAIN_IDS.PULSECHAIN = 369");
assert(!!CHAINS[42161], "CHAINS has Arbitrum entry");
assert(!!CHAINS[369], "CHAINS has PulseChain entry");
assert(
  getChainConfig(CHAIN_IDS.OPTIMISM).ROUTER_ADDRESS === "0xf6D94cdeB216669f14E4d7495DbF4c6352f9fE4B",
  "Optimism uses current router deployment",
);
assert(
  getChainConfig(CHAIN_IDS.BASE).ROUTER_ADDRESS === "0x5c4dAE2A570aD8b87aD85CEb6C6D56D274636dd3",
  "Base uses current router deployment",
);
assert(
  getChainConfig(CHAIN_IDS.ARBITRUM).ROUTER_ADDRESS === "0x6A061aAfd032e6D4662204fb459110D786498E3e",
  "Arbitrum uses current router deployment",
);

const NEW_CHAIN_DEPLOYMENTS = [
  { id: CHAIN_IDS.ROBINHOOD, chainId: 4663, router: "0x9F6296CA22c647E3Dc651772Ab1255A707db1C38", adapters: 32, native: true },
  { id: CHAIN_IDS.ELYSIUM, chainId: 99901, router: "0x097797df06707cf77322E3f7620e29Fdb04268d3", adapters: 5, native: true },
  { id: CHAIN_IDS.ARC, chainId: 5042, router: "0x2eA2Dd74Fa94eb5e6D2479b5F5d5b986C35691E7", adapters: 16, native: false },
  { id: CHAIN_IDS.CRONOS, chainId: 25, router: "0x097797df06707cf77322E3f7620e29Fdb04268d3", adapters: 6, native: true },
];
for (const dep of NEW_CHAIN_DEPLOYMENTS) {
  assert(dep.id === dep.chainId, `CHAIN_IDS entry for ${dep.chainId}`);
  const cfg = getChainConfig(dep.id);
  assert(cfg.ROUTER_ADDRESS === dep.router, `Chain ${dep.chainId} uses its deployed router`);
  assert(cfg.ADAPTERS.length === dep.adapters, `Chain ${dep.chainId} has ${dep.adapters} adapters`, `got ${cfg.ADAPTERS.length}`);
  assert(cfg.routerAbi === ETH_ROUTER_ABI, `Chain ${dep.chainId} uses ETH_ROUTER_ABI`);
  assert(cfg.USD_STABLE_DECIMALS === 6, `Chain ${dep.chainId} USD stable has 6 decimals`);
  assert(!cfg.MULTICALL_ROUTER_ADDRESS && !cfg.SPLIT_EXECUTION_ENABLED, `Chain ${dep.chainId} has no split routing config`);
  assert((cfg.NATIVE_SWAPS_SUPPORTED !== false) === dep.native, `Chain ${dep.chainId} native swap support = ${dep.native}`);
  for (const addr of [cfg.ROUTER_ADDRESS, cfg.WRAPPED_NATIVE, cfg.USD_STABLE, ...cfg.ADAPTERS, ...cfg.TRUSTED_TOKENS]) {
    assert(isValidAddress(addr), `Chain ${dep.chainId} address is valid: ${addr}`);
  }
}

const baseSplitAdapters = getChainConfig(CHAIN_IDS.BASE).SPLIT_ADAPTERS ?? [];
assert(
  baseSplitAdapters.length === 4,
  "Base split allowlist contains only the four readable router adapters",
  `got ${baseSplitAdapters.length}`,
);
assert(
  getChainConfig(CHAIN_IDS.BASE).SPLIT_MAX_CONCURRENT_QUERIES === 2,
  "Base split quoting uses the conservative chain-specific concurrency limit",
);

const splitLiquidityHubs: Record<number, string[]> = {
  [CHAIN_IDS.ARBITRUM]: [
    "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
    "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
    "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9",
  ],
  [CHAIN_IDS.OPTIMISM]: [
    "0x4200000000000000000000000000000000000006",
    "0x0b2c639c533813f4aa9d7837caf62653d097ff85",
    "0x94b008aa00579c1307b0ef2c499ad98a8ce58e58",
  ],
  [CHAIN_IDS.BASE]: [
    "0x4200000000000000000000000000000000000006",
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca",
  ],
};
for (const [chainIdRaw, expected] of Object.entries(splitLiquidityHubs)) {
  const configured = getChainConfig(Number(chainIdRaw)).SPLIT_BRIDGE_TOKENS ?? [];
  assert(
    configured.map((address) => address.toLowerCase()).join(",") === expected.join(","),
    `chain ${chainIdRaw} has the expected ordered split liquidity hubs`,
  );
}

// ─── Router creation ─────────────────────────────────────────────────────────

console.log("\n─── Router creation ───");

// Standard router (uses default RPC behind the scenes, but creation itself is sync)
const arb = createRouter(42161);
assert(!!arb, "createRouter(42161) returns router");
assert(arb.chain.name === "Arbitrum One", "Router chain name");
assert(arb.chain.chainId === 42161, "Router chain ID");
assert(arb.provider !== null, "Router has provider");
assert(typeof arb.isSplitAvailable === "function", "isSplitAvailable is function");
assert(typeof arb.findBestPath === "function", "findBestPath is function");
assert(typeof arb.getTradeInfo === "function", "getTradeInfo is function");
assert(typeof arb.getSwapCalldata === "function", "getSwapCalldata is function");
assert(typeof arb.getSwapFromNativeCalldata === "function", "getSwapFromNativeCalldata is function");
assert(typeof arb.getSwapToNativeCalldata === "function", "getSwapToNativeCalldata is function");
assert(typeof arb.getWrapCalldata === "function", "getWrapCalldata is function");
assert(typeof arb.getUnwrapCalldata === "function", "getUnwrapCalldata is function");
assert(typeof arb.getApprovalCalldata === "function", "getApprovalCalldata is function");
assert(typeof arb.swap === "function", "swap is function");
assert(typeof arb.getTokenPriceUSD === "function", "getTokenPriceUSD is function");
assert(typeof arb.getQuoteUSD === "function", "getQuoteUSD is function");
assert(typeof arb.estimateAffiliateEarning === "function", "estimateAffiliateEarning is function");
assert(arb.affiliate === undefined, "No affiliate by default");
assert(arb.integratorId === undefined, "No integratorId by default");

const splitDeployments: Record<number, string> = {
  [CHAIN_IDS.BASE]: "0x6B2e4876f4d0D0fb437Ce52c4B67ecde2bAC80ee",
  [CHAIN_IDS.ARBITRUM]: "0xFCc2Dd827E5E398a3288f31f7fF2e4124199001a",
  [CHAIN_IDS.OPTIMISM]: "0xe5E108A8ADF9cB5fb1CF1642C2E1E1980CA1A2BC",
};

for (const [chainIdRaw, expected] of Object.entries(splitDeployments)) {
  const router = createRouter(Number(chainIdRaw));
  // Split routing is disabled SDK-wide (src/core/splitStubs.ts). The
  // deployment config is kept for a future split design but must not be
  // advertised as available.
  assert(!router.isSplitAvailable(), `split routing is disabled on ${chainIdRaw}`);
  assert(
    router.chain.SPLIT_EXECUTION_ENABLED === true,
    `dormant split execution config is preserved on ${chainIdRaw}`,
  );
  assert(
    router.chain.MULTICALL_ROUTER_ADDRESS === expected,
    `multicall address matches deployment on ${chainIdRaw}`,
  );
  assert(typeof router.quoteSplitSwap === "function", `quoteSplitSwap exists on ${chainIdRaw}`);
  assert(typeof router.validateSplitSwap === "function", `validateSplitSwap exists on ${chainIdRaw}`);
}

assert(ERROR_CODES.SPLIT_VALIDATION_REQUIRED === "SPLIT_VALIDATION_REQUIRED", "split validation error code");
assert(ERROR_CODES.SPLIT_SIMULATION_FAILED === "SPLIT_SIMULATION_FAILED", "split simulation error code");
assert(ERROR_CODES.SPLIT_STALE === "SPLIT_STALE", "split stale error code");

assert(
  !createRouter(CHAIN_IDS.PULSECHAIN).isSplitAvailable(),
  "split routing remains unavailable without a deployment",
);

// Affiliate router (V1 compat)
const affId = "0x" + "ab".repeat(32);
const affRouter = createAffiliateRouter(42161, affId, "https://arb1.arbitrum.io/rpc");
assert(!!affRouter, "createAffiliateRouter returns router");
assert(affRouter.integratorId === affId, "Affiliate router has integratorId");

// Router with off-chain affiliate config
const withAffiliate = createRouter(42161, "https://arb1.arbitrum.io/rpc", {
  affiliate: { address: "0x" + "de".repeat(20), feeBps: 2000 }
});
assert(!!withAffiliate.affiliate, "Router has affiliate config");
assert(withAffiliate.affiliate!.feeBps === 2000, "Affiliate feeBps = 2000");

// Router with BOTH models
const dual = createRouter(42161, "https://arb1.arbitrum.io/rpc", {
  integratorId: affId,
  affiliate: { address: "0x" + "ef".repeat(20), feeBps: 1000 }
});
assert(dual.integratorId === affId, "Dual router has integratorId");
assert(!!dual.affiliate, "Dual router has affiliate");
assert(dual.affiliate!.feeBps === 1000, "Dual router affiliate feeBps = 1000");

// With signer
const wallet = ethers.Wallet.createRandom();
const withSigner = createRouter(56, wallet);
assert(!!withSigner, "createRouter with Signer returns router");

// With fallback RPCs
const withFallback = createRouter(42161, [
  "https://arb-mainnet.g.alchemy.com/v2/test",
  "https://arb1.arbitrum.io/rpc",
]);
assert(withFallback.provider instanceof ethers.FallbackProvider, "createRouter with RPC array returns FallbackProvider");
assert(withFallback.chain.chainId === 42161, "Fallback router preserves chain ID");

try {
  createRouter(42161, []);
  assert(false, "createRouter rejects empty RPC fallback array");
} catch (err) {
  assert(err instanceof EmpxError, "Empty RPC fallback throws EmpxError");
  assert((err as EmpxError).code === ERROR_CODES.INVALID_INPUT, "Empty RPC fallback uses INVALID_INPUT");
}

// Batch routers
const batch = createRouters([42161, 8453]);
assert(!!batch[42161], "createRouters returns Arbitrum router");
assert(!!batch[8453], "createRouters returns Base router");
assert(batch[42161].chain.chainId === 42161, "Batch Arbitrum chain ID");
assert(batch[8453].chain.chainId === 8453, "Batch Base chain ID");

const batchWithOverrides = createRouters([42161, 8453], {
  providers: {
    42161: [
      "https://arb-mainnet.g.alchemy.com/v2/test",
      "https://arb1.arbitrum.io/rpc",
    ],
  },
});
assert(batchWithOverrides[42161].provider instanceof ethers.FallbackProvider, "Batch override can use fallback provider");
assert(!(batchWithOverrides[8453].provider instanceof ethers.FallbackProvider), "Batch missing override uses chain default provider");

const batchWithDefault = createRouters([42161, 8453], {
  defaultProvider: [
    "https://rpc.example/primary",
    "https://rpc.example/fallback",
  ],
});
assert(batchWithDefault[42161].provider instanceof ethers.FallbackProvider, "Batch defaultProvider applies to Arbitrum");
assert(batchWithDefault[8453].provider instanceof ethers.FallbackProvider, "Batch defaultProvider applies to Base");

try {
  createRouters([]);
  assert(false, "createRouters rejects empty chain list");
} catch (err) {
  assert(err instanceof EmpxError, "Empty batch throws EmpxError");
  assert((err as EmpxError).code === ERROR_CODES.INVALID_INPUT, "Empty batch uses INVALID_INPUT");
}

try {
  createRouters([42161, 42161]);
  assert(false, "createRouters rejects duplicate chain IDs");
} catch (err) {
  assert(err instanceof EmpxError, "Duplicate batch throws EmpxError");
  assert((err as EmpxError).code === ERROR_CODES.INVALID_INPUT, "Duplicate batch uses INVALID_INPUT");
}

try {
  createRouters([42161], { providers: { 8453: "https://mainnet.base.org" } });
  assert(false, "createRouters rejects provider overrides outside requested chains");
} catch (err) {
  assert(err instanceof EmpxError, "Unused provider override throws EmpxError");
  assert((err as EmpxError).code === ERROR_CODES.INVALID_INPUT, "Unused provider override uses INVALID_INPUT");
}

const allRouters = getAllChainRouters();
assert(Object.keys(allRouters).length === chainIds.length, "getAllChainRouters returns all supported chains");
assert(!!allRouters[CHAIN_IDS.ARBITRUM], "getAllChainRouters includes Arbitrum");
assert(!!allRouters[CHAIN_IDS.BASE], "getAllChainRouters includes Base");

// ─── Wallets ─────────────────────────────────────────────────────────────────

console.log("\n─── Wallets ───");

const burner = createBurnerWallet();
const recoveredBurner = createBurnerWallet({ mnemonic: burner.mnemonic });
const recoveredMnemonic = fromMnemonic({ mnemonic: burner.mnemonic! });
assert(
  recoveredBurner.address === burner.address,
  "createBurnerWallet recovers the same address from its mnemonic",
  `${burner.address} !== ${recoveredBurner.address}`
);
assert(
  recoveredMnemonic.address === burner.address,
  "fromMnemonic recovers the same address from a burner mnemonic",
  `${burner.address} !== ${recoveredMnemonic.address}`
);

// ─── Agent schemas ──────────────────────────────────────────────────────────

console.log("\n─── Agent schemas ───");

assert(!!TOOL_SCHEMAS.createRouters, "TOOL_SCHEMAS includes createRouters");
assert(!!TOOL_SCHEMAS.getAllChainRouters, "TOOL_SCHEMAS includes getAllChainRouters");
assert(
  Array.isArray((TOOL_SCHEMAS.createRouters.inputSchema as any).required)
    && (TOOL_SCHEMAS.createRouters.inputSchema as any).required.includes("chainIds"),
  "createRouters schema requires chainIds"
);

const openAiTools = getOpenAITools();
assert(openAiTools.some((tool) => tool.function.name === "createRouters"), "OpenAI tools include createRouters");
assert(openAiTools.some((tool) => tool.function.name === "getAllChainRouters"), "OpenAI tools include getAllChainRouters");

// ─── ABIs ────────────────────────────────────────────────────────────────────

console.log("\n─── ABIs ───");

assert(Array.isArray(BASE_ROUTER_ABI), "BASE_ROUTER_ABI is array");
assert(Array.isArray(PLS_ROUTER_ABI), "PLS_ROUTER_ABI is array");
assert(Array.isArray(ETH_ROUTER_ABI), "ETH_ROUTER_ABI is array");
assert(Array.isArray(BASE_INTEGRATOR_ROUTER_ABI), "BASE_INTEGRATOR_ROUTER_ABI is array");
assert(Array.isArray(PLS_INTEGRATOR_ROUTER_ABI), "PLS_INTEGRATOR_ROUTER_ABI is array");
assert(Array.isArray(ETH_INTEGRATOR_ROUTER_ABI), "ETH_INTEGRATOR_ROUTER_ABI is array");
assert(Array.isArray(ERC20_ABI), "ERC20_ABI is array");
assert(BASE_ROUTER_ABI.length > 10, "BASE_ROUTER_ABI has 10+ entries");
assert(BASE_INTEGRATOR_ROUTER_ABI.length === BASE_ROUTER_ABI.length, "Integrator ABI same length as base");

// ─── Fee management ──────────────────────────────────────────────────────────

console.log("\n─── Fee management ───");

const defaultFee = getProtocolFeeBps();
assert(typeof defaultFee === "string", "getProtocolFeeBps returns string");
assert(defaultFee !== "0", "Default fee is non-zero");

setProtocolFeeBps(30);
assert(getProtocolFeeBps() === "30", "setProtocolFeeBps works");
setProtocolFeeBps(28);
assert(getProtocolFeeBps() === "28", "Reset protocol fee works");

// ─── Pair-type fees ──────────────────────────────────────────────────────────

console.log("\n─── Pair-type fees ───");

assert(isPairTypeFeesEnabled() === false, "Pair-type fees start disabled");
enablePairTypeFees();
assert(isPairTypeFeesEnabled() === true, "enablePairTypeFees activates");
disablePairTypeFees();
assert(isPairTypeFeesEnabled() === false, "disablePairTypeFees deactivates");

// ─── Affiliate tiers ─────────────────────────────────────────────────────────

console.log("\n─── Affiliate tiers ───");

assert(AFFILIATE_TIER_BPS.STANDARD === 1000, "STANDARD tier = 1000 bps");
assert(AFFILIATE_TIER_BPS.VOLUME_COMMITTED === 2500, "VOLUME_COMMITTED = 2500 bps");
assert(AFFILIATE_TIER_BPS.STRATEGIC === 5000, "STRATEGIC = 5000 bps");

const stdConfig = makeAffiliateConfig({ address: "0x" + "aa".repeat(20), tier: "STANDARD" });
assert(stdConfig.feeBps === 1000, "makeAffiliateConfig STANDARD feeBps");

try { makeAffiliateConfig({ address: "bad", tier: "STANDARD" }); assert(false, "Should reject bad address"); }
catch { assert(true, "Rejects bad address"); }

assert(classifyAffiliateTier({ address: "0x" + "bb".repeat(20), feeBps: 1000 }) === "STANDARD", "classifyAffiliateTier STANDARD");
assert(classifyAffiliateTier({ address: "0x" + "cc".repeat(20), feeBps: 5000 }) === "STRATEGIC", "classifyAffiliateTier STRATEGIC");
assert(classifyAffiliateTier({ address: "0x" + "dd".repeat(20), feeBps: 1234 }) === null, "classifyAffiliateTier returns null for custom");

// ─── Validators ──────────────────────────────────────────────────────────────

console.log("\n─── Validators ───");

assert(isValidAddress("0x" + "12".repeat(20)), "isValidAddress returns true");
assert(!isValidAddress("0xGG"), "isValidAddress rejects bad hex");
assert(isPositiveBigInt("100"), "isPositiveBigInt returns true for 100");
assert(!isPositiveBigInt("0"), "isPositiveBigInt returns false for 0");

// ─── Errors ──────────────────────────────────────────────────────────────────

console.log("\n─── Errors ───");

const err = new EmpxError(ERROR_CODES.INVALID_INPUT, "test message", true, { key: "val" });
assert(err instanceof Error, "EmpxError extends Error");
assert(err.name === "EmpxError", "Error name");
assert(err.code === ERROR_CODES.INVALID_INPUT, "Error code");
assert(err.retryable === true, "Error retryable");
assert(err.context.key === "val", "Error context");

const json = err.toJSON();
assert(json.error.code === "INVALID_INPUT", "toJSON code");
assert(json.error.retryable === true, "toJSON retryable");

// ─── Results ─────────────────────────────────────────────────────────────────

console.log(`\n${"─".repeat(60)}`);
console.log(`PASSED: ${passed}`);
console.log(`FAILED: ${failed}`);
console.log(`${"─".repeat(60)}`);

if (errors.length > 0) {
  console.error("\nFailures:");
  for (const e of errors) console.error(`  ${e}`);
}

if (failed > 0) process.exit(1);
