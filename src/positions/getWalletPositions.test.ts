import assert from "node:assert/strict";
import type { Provider } from "ethers";
import {
  SQD_POSITION_CHAIN_IDS,
  getWalletPositions,
  getWalletPositionsAcrossChains,
} from "./sqd.js";
import type {
  WalletTokenAddressDiscoveryResult,
  WalletTokenDiscoveryRequest,
  WalletTokenDiscoverySource,
} from "./discovery/types.js";

const WALLET = "0x00000000000000000000000000000000000000aa";

class EmptyProvider {
  constructor(readonly chainId: number, readonly head = chainId + 100) {}

  async getNetwork(): Promise<{ chainId: bigint }> {
    return { chainId: BigInt(this.chainId) };
  }

  async call(): Promise<string> {
    throw new Error("unsupported test call");
  }

  async getBlockNumber(): Promise<number> {
    return this.head;
  }
}

class RecordingSource implements WalletTokenDiscoverySource {
  readonly requests: WalletTokenDiscoveryRequest[] = [];

  constructor(
    readonly resultForChain: (
      request: WalletTokenDiscoveryRequest,
    ) => WalletTokenAddressDiscoveryResult | Promise<WalletTokenAddressDiscoveryResult>,
  ) {}

  async discoverTokenAddresses(
    request: WalletTokenDiscoveryRequest,
  ): Promise<WalletTokenAddressDiscoveryResult> {
    this.requests.push(request);
    return this.resultForChain(request);
  }
}

function emptyDiscovery(
  chainId: number,
  indexedThroughBlock = chainId + 100,
): WalletTokenAddressDiscoveryResult {
  return {
    source: "test-sqd",
    tokenAddresses: [],
    scannedFromBlock: 0,
    scannedToBlock: indexedThroughBlock,
    indexedThroughBlock,
    complete: true,
    warnings: [],
  };
}

async function main(): Promise<void> {
  assert.deepEqual(SQD_POSITION_CHAIN_IDS, [
    1,
    8453,
    42161,
    137,
    43114,
    146,
    143,
    999,
    80094,
  ]);

  await assert.rejects(
    getWalletPositions({
      provider: new EmptyProvider(1329) as unknown as Provider,
      chainId: 1329,
      walletAddress: WALLET,
      discoverySource: new RecordingSource((request) => emptyDiscovery(request.chainId)),
      multicallAddress: null,
    }),
    /SQD positions are not enabled for chain 1329/,
  );

  const source = new RecordingSource((request) => emptyDiscovery(request.chainId, 120));
  const single = await getWalletPositions({
    provider: new EmptyProvider(1) as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: source,
    multicallAddress: null,
  });
  assert.equal(single.chainId, 1);
  assert.equal(single.walletAddress, "0x00000000000000000000000000000000000000AA");
  assert.deepEqual(single.positions, []);
  assert.equal(single.discovery.status, "complete");
  assert.equal(single.discovery.indexedThroughBlock, 120);
  assert.equal(source.requests[0].toBlock, 101);
  assert.deepEqual(single.nextDiscoveryState, {
    tokenAddresses: [],
    indexedThroughBlock: 120,
  });

  const incrementalSource = new RecordingSource((request) => emptyDiscovery(request.chainId, 150));
  await getWalletPositions({
    provider: new EmptyProvider(1, 150) as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: incrementalSource,
    previousDiscoveryState: {
      tokenAddresses: [],
      indexedThroughBlock: 120,
    },
    multicallAddress: null,
  });
  assert.equal(incrementalSource.requests[0].fromBlock, 121);
  assert.equal(incrementalSource.requests[0].toBlock, 150);

  const currentStateSource = new RecordingSource((request) => emptyDiscovery(request.chainId));
  const currentState = await getWalletPositions({
    provider: new EmptyProvider(1, 120) as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: currentStateSource,
    previousDiscoveryState: {
      tokenAddresses: [],
      indexedThroughBlock: 120,
    },
    multicallAddress: null,
  });
  assert.equal(currentStateSource.requests.length, 0, "current discovery state skips SQD");
  assert.equal(currentState.discovery.status, "complete");

  const laggingSource = new RecordingSource((request) => ({
    ...emptyDiscovery(request.chainId, 110),
    scannedToBlock: 110,
    indexedThroughBlock: 110,
  }));
  const lagging = await getWalletPositions({
    provider: new EmptyProvider(1, 120) as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: laggingSource,
    multicallAddress: null,
  });
  assert.equal(lagging.discovery.status, "partial");
  assert.equal(lagging.discovery.indexedThroughBlock, 110);
  assert.deepEqual(lagging.discovery.warnings.map((warning) => warning.code), [
    "PARTIAL_COVERAGE",
  ]);

  await assert.rejects(
    getWalletPositions({
      provider: new EmptyProvider(10) as unknown as Provider,
      chainId: 10,
      walletAddress: WALLET,
      discoverySource: source,
      multicallAddress: null,
    }),
    /SQD positions are not enabled for chain 10/,
  );

  const failedChainSource = new RecordingSource((request) => {
    if (request.chainId === 8453) throw new Error("Base SQD unavailable");
    return emptyDiscovery(request.chainId);
  });
  const across = await getWalletPositionsAcrossChains({
    walletAddress: WALLET,
    chains: [
      { chainId: 1, provider: new EmptyProvider(1) as unknown as Provider, multicallAddress: null },
      { chainId: 8453, provider: new EmptyProvider(8453) as unknown as Provider, multicallAddress: null },
      { chainId: 1, provider: new EmptyProvider(1) as unknown as Provider, multicallAddress: null },
      { chainId: 137, provider: new EmptyProvider(137) as unknown as Provider, multicallAddress: null },
    ],
    discoverySource: failedChainSource,
  });
  assert.deepEqual(across.results.map((result) => result.chainId), [1, 8453, 137]);
  assert.deepEqual(across.failures, []);
  assert.equal(
    across.results.find((result) => result.chainId === 8453)?.discovery.status,
    "unavailable",
  );
  assert.equal(across.complete, false);
  assert.equal(
    failedChainSource.requests.filter((request) => request.chainId === 1).length,
    1,
    "duplicate chain inputs are queried once",
  );

  const uncooperativeSource = new RecordingSource(
    () => new Promise<WalletTokenAddressDiscoveryResult>(() => undefined),
  );
  const hardAbortController = new AbortController();
  const hardAbortTimer = setTimeout(
    () => hardAbortController.abort(new DOMException("test deadline", "TimeoutError")),
    5,
  );
  await assert.rejects(
    Promise.race([
      getWalletPositions({
        provider: new EmptyProvider(1) as unknown as Provider,
        chainId: 1,
        walletAddress: WALLET,
        discoverySource: uncooperativeSource,
        previousDiscoveryState: {
          tokenAddresses: [],
          indexedThroughBlock: 90,
        },
        signal: hardAbortController.signal,
        multicallAddress: null,
      }),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error("wallet positions call remained pending")), 100);
      }),
    ]),
    /test deadline/,
  );
  clearTimeout(hardAbortTimer);

  const partialSource = new RecordingSource(async () => {
    throw new DOMException("source deadline", "TimeoutError");
  });
  const partial = await getWalletPositions({
    provider: new EmptyProvider(1) as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: partialSource,
    previousDiscoveryState: {
      tokenAddresses: [],
      indexedThroughBlock: 99,
    },
    multicallAddress: null,
  });
  assert.equal(partial.discovery.status, "partial");
  assert.equal(partial.discovery.indexedThroughBlock, 99);
  assert.deepEqual(partial.nextDiscoveryState, {
    tokenAddresses: [],
    indexedThroughBlock: 99,
  });
  assert.deepEqual(partial.discovery.warnings.map((warning) => warning.code), [
    "SOURCE_UNAVAILABLE",
  ]);

  const wrappedAbortSource = new RecordingSource(async () => {
    throw new Error("SOURCE_UNAVAILABLE: SQD overloaded");
  });
  const wrappedPartial = await getWalletPositions({
    provider: new EmptyProvider(1) as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: wrappedAbortSource,
    previousDiscoveryState: {
      tokenAddresses: [],
      indexedThroughBlock: 80,
    },
    multicallAddress: null,
  });
  assert.equal(wrappedPartial.discovery.status, "partial");

  console.log("wallet positions API: 28 assertions passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
