import assert from "node:assert/strict";
import { ethers } from "ethers";
import { CHAIN_IDS, getChainConfig } from "../chains/index.js";
import {
  createOnchainSplitRouteReader,
  enumerateSplitRoutes,
} from "../core/splitRouteEnumerator.js";
import { getMulticallVersion } from "../core/splitMulticall.js";
import { ARBITRUM_FORK_FIXTURE } from "./fixtures/arbitrumFork.js";
import { setSplitRoutingEnabledForTesting } from "../core/splitFeature.js";

// Split routing is disabled in releases (src/core/splitFeature.ts); this
// manual suite re-enables it in-process to exercise the dormant implementation.
setSplitRoutingEnabledForTesting(true);

const RPC_URL = process.env.RPC_URL ?? "https://arb1.arbitrum.io/rpc";

async function run(): Promise<void> {
  const chainConfig = getChainConfig(CHAIN_IDS.ARBITRUM);
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_IDS.ARBITRUM, {
    staticNetwork: true,
  });
  const network = await provider.getNetwork();
  assert.equal(network.chainId, BigInt(ARBITRUM_FORK_FIXTURE.chainId));
  assert.equal(
    chainConfig.MULTICALL_ROUTER_ADDRESS?.toLowerCase(),
    ARBITRUM_FORK_FIXTURE.multicall.toLowerCase(),
  );
  assert.equal(
    chainConfig.SPLIT_EXECUTION_ENABLED,
    true,
    "Arbitrum split execution is enabled in the SDK registry",
  );

  const [routerCode, multicallCode, version] = await Promise.all([
    provider.getCode(chainConfig.ROUTER_ADDRESS),
    provider.getCode(ARBITRUM_FORK_FIXTURE.multicall),
    getMulticallVersion(provider, ARBITRUM_FORK_FIXTURE.multicall),
  ]);
  assert.notEqual(routerCode, "0x", "underlying aggregator router has bytecode");
  assert.notEqual(multicallCode, "0x", "configured multicall has bytecode");
  assert.equal(version, 1, "configured Arbitrum multicall is V1");

  const reader = createOnchainSplitRouteReader(provider, chainConfig);
  const enumeration = await enumerateSplitRoutes(
    provider,
    chainConfig,
    ARBITRUM_FORK_FIXTURE.quoteAmounts[0],
    ARBITRUM_FORK_FIXTURE.tokenIn,
    ARBITRUM_FORK_FIXTURE.tokenOut,
    3,
    {
      reader,
      maxConcurrentQueries: 8,
      maxAdapterQueries: 512,
      topAdaptersPerHop: 2,
      maxRoutes: 12,
    },
  );

  assert.ok(enumeration.registry.adapters.length > 1, "live adapter registry is non-trivial");
  assert.ok(enumeration.registry.trustedTokens.length > 0, "live trusted-token registry is non-empty");
  assert.ok(enumeration.routes.length >= 2, "at least two explicit routes are enumerable");
  assert.equal(
    new Set(enumeration.routes.map((route) => route.routeId)).size,
    enumeration.routes.length,
    "enumerated route IDs are distinct",
  );
  for (const route of enumeration.routes) {
    assert.equal(
      new Set(route.path.map((token) => token.toLowerCase())).size,
      route.path.length,
      `route is acyclic: ${route.routeId}`,
    );
  }

  console.log(JSON.stringify({
    chainId: Number(network.chainId),
    blockNumber: enumeration.blockNumber,
    multicallVersion: version,
    adapters: enumeration.registry.adapters.length,
    trustedTokens: enumeration.registry.trustedTokens.length,
    routes: enumeration.routes.length,
    diagnostics: enumeration.diagnostics,
    drift: enumeration.registry.drift,
  }, null, 2));
  console.log("split.enablement: live registry and distinct-route checks passed");

  provider.destroy();
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
