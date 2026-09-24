import assert from "node:assert/strict";
import { getAddress, Interface, zeroPadValue } from "ethers";
import type { Provider } from "ethers";
import {
  SQD_POSITION_CHAIN_IDS,
  createMemoryDiscoveryStore,
  getWalletPositions,
  getWalletPositionsAcrossChains,
} from "./sqd.js";
import { BASE_CSUSDC_VAULT, getErc4626VaultAddresses } from "./erc4626Vaults.js";
import type {
  WalletTokenAddressDiscoveryResult,
  WalletTokenDiscoveryRequest,
  WalletTokenDiscoverySource,
} from "./discovery/types.js";

const WALLET = "0x00000000000000000000000000000000000000aa";
const EXTRA_TOKEN = "0x00000000000000000000000000000000000000bb";
const ERC20_IFACE = new Interface([
  "function balanceOf(address) view returns (uint256)",
]);
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const BALANCE_OF_SELECTOR = ERC20_IFACE.getFunction("balanceOf")!.selector;

class EmptyProvider {
  readonly probed = new Set<string>();
  readonly logRanges: Array<[number, number]> = [];
  tipLogs: Array<{ address: string; topics: string[] }> = [];

  constructor(
    readonly chainId: number,
    readonly head = chainId + 100,
    readonly balances: Record<string, bigint> = {},
  ) {}

  async getNetwork(): Promise<{ chainId: bigint }> {
    return { chainId: BigInt(this.chainId) };
  }

  async call(tx: { to?: string; data?: string } = {}): Promise<string> {
    if (tx.to === undefined) throw new Error("unsupported test call");
    const checksum = getAddress(tx.to);
    this.probed.add(checksum.toLowerCase());
    if (tx.data?.startsWith(BALANCE_OF_SELECTOR)) {
      const balance = this.balances[checksum.toLowerCase()] ?? 0n;
      return ERC20_IFACE.encodeFunctionResult("balanceOf", [balance]);
    }
    throw new Error("unsupported test call");
  }

  async getBlockNumber(): Promise<number> {
    return this.head;
  }

  async getLogs(filter: { fromBlock: number; toBlock: number }): Promise<Array<{ address: string; topics: string[] }>> {
    this.logRanges.push([filter.fromBlock, filter.toBlock]);
    return this.tipLogs;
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
    indexedFromBlock: 0,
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
  const tipToken = getAddress("0x00000000000000000000000000000000000000dd");
  const tipProvider = new EmptyProvider(1, 120, { [tipToken.toLowerCase()]: 3n });
  tipProvider.tipLogs = [
    { address: tipToken, topics: [TRANSFER_TOPIC, zeroPadValue("0x01", 32), zeroPadValue(WALLET, 32)] },
    // ERC-721 transfer (four topics) must not become a fungible candidate.
    { address: EXTRA_TOKEN, topics: [TRANSFER_TOPIC, zeroPadValue("0x01", 32), zeroPadValue(WALLET, 32), zeroPadValue("0x07", 32)] },
  ];
  const lagging = await getWalletPositions({
    provider: tipProvider as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: laggingSource,
    includeSeededVaults: false,
    includeAaveV3: false,
    multicallAddress: null,
  });
  assert.deepEqual(tipProvider.logRanges, [[111, 120]], "only the unfinalized tip is read over RPC");
  assert.equal(lagging.discovery.status, "complete");
  assert.equal(lagging.discovery.indexedThroughBlock, 110, "tip blocks never enter the watermark");
  assert.equal(lagging.discovery.tipScannedThroughBlock, 120);
  assert.deepEqual(lagging.candidates, [{ address: tipToken, balanceRaw: 3n }]);

  const wideGapProvider = new EmptyProvider(1, 120);
  const wideGap = await getWalletPositions({
    provider: wideGapProvider as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: laggingSource,
    maxTipBlocks: 5,
    includeSeededVaults: false,
    includeAaveV3: false,
    multicallAddress: null,
  });
  assert.equal(wideGapProvider.logRanges.length, 0);
  assert.equal(wideGap.discovery.status, "partial");
  assert.deepEqual(wideGap.discovery.warnings.map((warning) => warning.code), [
    "PARTIAL_COVERAGE",
  ]);

  const noTipProvider = new EmptyProvider(1, 120);
  const noTip = await getWalletPositions({
    provider: noTipProvider as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: laggingSource,
    maxTipBlocks: 0,
    includeSeededVaults: false,
    includeAaveV3: false,
    multicallAddress: null,
  });
  assert.equal(noTipProvider.logRanges.length, 0, "maxTipBlocks 0 disables the tip scan");
  assert.equal(noTip.discovery.status, "partial");

  const lookbackSource = new RecordingSource((request) => emptyDiscovery(request.chainId, 150));
  const rebuilt = await getWalletPositions({
    provider: new EmptyProvider(1, 150) as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: lookbackSource,
    previousDiscoveryState: {
      tokenAddresses: [],
      indexedFromBlock: 90,
      indexedThroughBlock: 140,
    },
    includeSeededVaults: false,
    includeAaveV3: false,
    multicallAddress: null,
  });
  assert.equal(
    lookbackSource.requests[0].fromBlock,
    undefined,
    "a watermark that does not start at history start is rescanned from the start",
  );
  assert.deepEqual(rebuilt.nextDiscoveryState, {
    tokenAddresses: [],
    indexedFromBlock: 0,
    indexedThroughBlock: 150,
  });

  const pruneProvider = new EmptyProvider(1, 150, { [EXTRA_TOKEN.toLowerCase()]: 0n });
  const prunedResult = await getWalletPositions({
    provider: pruneProvider as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: new RecordingSource((request) => emptyDiscovery(request.chainId, 150)),
    previousDiscoveryState: {
      tokenAddresses: [EXTRA_TOKEN],
      indexedThroughBlock: 140,
    },
    includeSeededVaults: false,
    includeAaveV3: false,
    multicallAddress: null,
  });
  assert.deepEqual(prunedResult.nextDiscoveryState.tokenAddresses, [], "zero balances are pruned");
  const keptResult = await getWalletPositions({
    provider: pruneProvider as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: new RecordingSource((request) => emptyDiscovery(request.chainId, 150)),
    previousDiscoveryState: {
      tokenAddresses: [EXTRA_TOKEN],
      indexedThroughBlock: 140,
    },
    pruneZeroBalanceTokens: false,
    includeSeededVaults: false,
    includeAaveV3: false,
    multicallAddress: null,
  });
  assert.deepEqual(keptResult.nextDiscoveryState.tokenAddresses, [getAddress(EXTRA_TOKEN)]);

  const aaveFailure = await getWalletPositions({
    provider: new EmptyProvider(1, 150) as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: new RecordingSource((request) => emptyDiscovery(request.chainId, 150)),
    includeSeededVaults: false,
    multicallAddress: null,
  });
  assert.ok(
    aaveFailure.discovery.warnings.some((warning) => warning.code === "PROTOCOL_DISCOVERY_FAILED"),
    "an unreadable Aave ProtocolDataProvider is reported, not swallowed",
  );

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
    includeAaveV3: false,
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

  const sqdTimeoutSource = new RecordingSource(async () => {
    throw new DOMException("source deadline", "TimeoutError");
  });
  const timeoutWithSeed = await getWalletPositions({
    provider: new EmptyProvider(8453, 8500, {
      [BASE_CSUSDC_VAULT.toLowerCase()]: 19693677355524158066013n,
    }) as unknown as Provider,
    chainId: 8453,
    walletAddress: WALLET,
    discoverySource: sqdTimeoutSource,
    multicallAddress: null,
  });
  assert.equal(timeoutWithSeed.discovery.status, "unavailable");
  assert.equal(
    timeoutWithSeed.candidates.some((candidate) => candidate.address === BASE_CSUSDC_VAULT),
    true,
    "SQD timeout must not drop seeded protocol positions",
  );

  const aaveWeth = "0x4d5F47FA6A74757f35C14fD3a6Ef8E3C9BC514E8";
  const aaveDebt = "0x6df1C1E379bC5a00a7b4C6e67A203333772f45A8";
  const aaveProvider = new EmptyProvider(1, 150);
  const withAave = await getWalletPositions({
    provider: aaveProvider as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: new RecordingSource((request) => emptyDiscovery(request.chainId, 150)),
    extraCandidateTokens: [
      { address: aaveWeth, balanceRaw: 71n },
      { address: aaveDebt, balanceRaw: 63n },
    ],
    includeSeededVaults: false,
    includeAaveV3: false,
    multicallAddress: null,
  });
  assert.deepEqual(withAave.candidates, [
    { address: getAddress(aaveWeth), balanceRaw: 71n },
    { address: getAddress(aaveDebt), balanceRaw: 63n },
  ]);

  const csusdcBalance = 19693677355524158066013n;
  const csusdcProvider = new EmptyProvider(8453, 8500, {
    [BASE_CSUSDC_VAULT.toLowerCase()]: csusdcBalance,
  });
  const seeded = await getWalletPositions({
    provider: csusdcProvider as unknown as Provider,
    chainId: 8453,
    walletAddress: WALLET,
    discoverySource: new RecordingSource((request) => emptyDiscovery(request.chainId, 8500)),
    multicallAddress: null,
  });
  assert.equal(seeded.discovery.status, "complete");
  assert.deepEqual(seeded.candidates, [
    { address: BASE_CSUSDC_VAULT, balanceRaw: csusdcBalance },
  ]);
  assert.ok(
    seeded.nextDiscoveryState.tokenAddresses.includes(BASE_CSUSDC_VAULT),
    "held seeded vaults persist into nextDiscoveryState",
  );
  for (const vault of getErc4626VaultAddresses(8453)) {
    assert.ok(
      csusdcProvider.probed.has(vault.toLowerCase()),
      `seeded Base vault ${vault} must be balance-checked`,
    );
  }

  const skippedSeeds = new EmptyProvider(8453, 8500, {
    [BASE_CSUSDC_VAULT.toLowerCase()]: csusdcBalance,
  });
  const withoutSeeds = await getWalletPositions({
    provider: skippedSeeds as unknown as Provider,
    chainId: 8453,
    walletAddress: WALLET,
    discoverySource: new RecordingSource((request) => emptyDiscovery(request.chainId, 8500)),
    includeSeededVaults: false,
    multicallAddress: null,
  });
  assert.deepEqual(withoutSeeds.candidates, []);
  assert.equal(skippedSeeds.probed.has(BASE_CSUSDC_VAULT.toLowerCase()), false);

  const extraProvider = new EmptyProvider(1, 150, {
    [EXTRA_TOKEN.toLowerCase()]: 42n,
  });
  const withExtras = await getWalletPositions({
    provider: extraProvider as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: new RecordingSource((request) => emptyDiscovery(request.chainId, 150)),
    extraCandidateAddresses: [EXTRA_TOKEN],
    includeSeededVaults: false,
    multicallAddress: null,
  });
  assert.deepEqual(withExtras.candidates, [
    { address: getAddress(EXTRA_TOKEN), balanceRaw: 42n },
  ]);
  assert.ok(withExtras.nextDiscoveryState.tokenAddresses.includes(getAddress(EXTRA_TOKEN)));

  const gapToken = "0x00000000000000000000000000000000000000cc";
  const gapFill = await getWalletPositions({
    provider: new EmptyProvider(1, 150) as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: new RecordingSource((request) => emptyDiscovery(request.chainId, 150)),
    extraCandidateTokens: [{ address: gapToken, balanceRaw: 7n }],
    includeSeededVaults: false,
    multicallAddress: null,
  });
  assert.deepEqual(gapFill.candidates, [
    { address: getAddress(gapToken), balanceRaw: 7n },
  ]);
  assert.ok(gapFill.nextDiscoveryState.tokenAddresses.includes(getAddress(gapToken)));

  const rpcWins = await getWalletPositions({
    provider: new EmptyProvider(1, 150, {
      [EXTRA_TOKEN.toLowerCase()]: 99n,
    }) as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: new RecordingSource((request) => emptyDiscovery(request.chainId, 150)),
    extraCandidateAddresses: [EXTRA_TOKEN],
    extraCandidateTokens: [{ address: EXTRA_TOKEN, balanceRaw: 1n }],
    includeSeededVaults: false,
    multicallAddress: null,
  });
  assert.deepEqual(rpcWins.candidates, [
    { address: getAddress(EXTRA_TOKEN), balanceRaw: 99n },
  ]);

  const staleIndexer = await getWalletPositions({
    provider: new EmptyProvider(8453, 8500) as unknown as Provider,
    chainId: 8453,
    walletAddress: WALLET,
    discoverySource: new RecordingSource((request) => emptyDiscovery(request.chainId, 8500)),
    extraCandidateTokens: [{ address: BASE_CSUSDC_VAULT, balanceRaw: 7n }],
    multicallAddress: null,
  });
  assert.deepEqual(staleIndexer.candidates, []);

  await assert.rejects(
    getWalletPositions({
      provider: new EmptyProvider(1) as unknown as Provider,
      chainId: 1,
      walletAddress: WALLET,
      discoverySource: new RecordingSource((request) => emptyDiscovery(request.chainId)),
      adapterConcurrency: 0,
      includeSeededVaults: false,
      multicallAddress: null,
    }),
    /adapterConcurrency must be a positive integer/,
  );

  const store = createMemoryDiscoveryStore();
  const storeSource = new RecordingSource((request) => emptyDiscovery(request.chainId, 120));
  await getWalletPositions({
    provider: new EmptyProvider(1, 120) as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: storeSource,
    discoveryStore: store,
    includeSeededVaults: false,
    includeAaveV3: false,
    multicallAddress: null,
  });
  assert.deepEqual(await store.get(1, WALLET), {
    tokenAddresses: [],
    indexedFromBlock: 0,
    indexedThroughBlock: 120,
  });
  const replaySource = new RecordingSource((request) => emptyDiscovery(request.chainId, 120));
  const replayed = await getWalletPositions({
    provider: new EmptyProvider(1, 120) as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: replaySource,
    discoveryStore: store,
    includeSeededVaults: false,
    includeAaveV3: false,
    multicallAddress: null,
  });
  assert.equal(replaySource.requests.length, 0, "stored watermark skips SQD");
  assert.equal(replayed.discovery.status, "complete");

  const overrideSource = new RecordingSource((request) => emptyDiscovery(request.chainId, 150));
  await getWalletPositions({
    provider: new EmptyProvider(1, 150) as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    discoverySource: overrideSource,
    discoveryStore: store,
    previousDiscoveryState: {
      tokenAddresses: [],
      indexedThroughBlock: 100,
    },
    includeSeededVaults: false,
    includeAaveV3: false,
    multicallAddress: null,
  });
  assert.equal(overrideSource.requests[0].fromBlock, 101);
  assert.deepEqual(await store.get(1, WALLET), {
    tokenAddresses: [],
    indexedFromBlock: 0,
    indexedThroughBlock: 150,
  });

  console.log("wallet positions API: assertions passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
