import assert from "node:assert/strict";
import { getAddress, Interface } from "ethers";
import type { Provider } from "ethers";
import { discoverWalletTokensDetailed } from "./discoverWalletTokensDetailed.js";
import type {
  WalletTokenAddressDiscoveryResult,
  WalletTokenDiscoveryRequest,
  WalletTokenDiscoverySource,
} from "./types.js";

const ERC20_IFACE = new Interface([
  "function balanceOf(address) view returns (uint256)",
]);
const WALLET = "0x00000000000000000000000000000000000000aa";
const OLD_TOKEN = getAddress("0x0000000000000000000000000000000000000001");
const NEW_TOKEN = getAddress("0x0000000000000000000000000000000000000002");

class BalanceProvider {
  networkCalls = 0;

  constructor(readonly balances: Record<string, bigint | "malformed">) {}

  async getNetwork(): Promise<{ chainId: bigint }> {
    this.networkCalls++;
    return { chainId: 8453n };
  }

  async call(tx: { to?: string }): Promise<string> {
    const balance = this.balances[String(tx.to).toLowerCase()] ?? 0n;
    if (balance === "malformed") return "0xdeadbeef";
    return ERC20_IFACE.encodeFunctionResult("balanceOf", [balance]);
  }
}

class RecordingSource implements WalletTokenDiscoverySource {
  requests: WalletTokenDiscoveryRequest[] = [];

  constructor(readonly result: WalletTokenAddressDiscoveryResult) {}

  async discoverTokenAddresses(
    request: WalletTokenDiscoveryRequest,
  ): Promise<WalletTokenAddressDiscoveryResult> {
    this.requests.push(request);
    return this.result;
  }
}

async function main(): Promise<void> {
  const completeDiscovery: WalletTokenAddressDiscoveryResult = {
    source: "test-source",
    tokenAddresses: [NEW_TOKEN],
    scannedFromBlock: 101,
    scannedToBlock: 120,
    indexedThroughBlock: 120,
    complete: true,
    warnings: [],
  };
  const source = new RecordingSource(completeDiscovery);
  const provider = new BalanceProvider({
    [OLD_TOKEN.toLowerCase()]: 0n,
    [NEW_TOKEN.toLowerCase()]: 5n,
  });
  const result = await discoverWalletTokensDetailed({
    provider: provider as unknown as Provider,
    chainId: 8453,
    walletAddress: WALLET,
    source,
    previousState: {
      tokenAddresses: [OLD_TOKEN],
      indexedThroughBlock: 100,
    },
    multicallAddress: null,
  });

  assert.equal(source.requests[0].fromBlock, 101);
  assert.deepEqual(result.candidates, [{ address: NEW_TOKEN, balanceRaw: 5n }]);
  assert.deepEqual(result.state, {
    tokenAddresses: [OLD_TOKEN, NEW_TOKEN],
    indexedThroughBlock: 120,
  });
  assert.strictEqual(result.discovery, completeDiscovery);
  assert.deepEqual(result.warnings, []);
  assert.equal(provider.networkCalls, 1, "the provider chain is checked once per discovery");

  const incompleteSource = new RecordingSource({
    ...completeDiscovery,
    complete: false,
    indexedThroughBlock: 119,
    warnings: [{ code: "PARTIAL_COVERAGE", message: "one range failed" }],
  });
  const incomplete = await discoverWalletTokensDetailed({
    provider: new BalanceProvider({
      [OLD_TOKEN.toLowerCase()]: 0n,
      [NEW_TOKEN.toLowerCase()]: "malformed",
    }) as unknown as Provider,
    chainId: 8453,
    walletAddress: WALLET,
    source: incompleteSource,
    previousState: {
      tokenAddresses: [OLD_TOKEN],
      indexedThroughBlock: 100,
    },
    multicallAddress: null,
  });
  assert.equal(
    incomplete.state.indexedThroughBlock,
    119,
    "an incomplete result advances through its contiguous covered prefix",
  );
  assert.deepEqual(incomplete.state.tokenAddresses, [OLD_TOKEN, NEW_TOKEN]);
  assert.deepEqual(incomplete.warnings.map((warning) => warning.code), [
    "PARTIAL_COVERAGE",
    "BALANCE_READ_FAILED",
  ]);

  const noProgress = await discoverWalletTokensDetailed({
    provider: new BalanceProvider({}) as unknown as Provider,
    chainId: 8453,
    walletAddress: WALLET,
    source: new RecordingSource({
      ...completeDiscovery,
      complete: false,
      indexedThroughBlock: 100,
    }),
    previousState: {
      tokenAddresses: [OLD_TOKEN],
      indexedThroughBlock: 100,
    },
    multicallAddress: null,
  });
  assert.equal(noProgress.state.indexedThroughBlock, 100, "no covered prefix keeps the watermark");

  const pruned = await discoverWalletTokensDetailed({
    provider: new BalanceProvider({
      [OLD_TOKEN.toLowerCase()]: 0n,
      [NEW_TOKEN.toLowerCase()]: 5n,
    }) as unknown as Provider,
    chainId: 8453,
    walletAddress: WALLET,
    source: new RecordingSource(completeDiscovery),
    previousState: {
      tokenAddresses: [OLD_TOKEN],
      indexedThroughBlock: 100,
    },
    pruneZeroBalances: true,
    multicallAddress: null,
  });
  assert.deepEqual(pruned.state.tokenAddresses, [NEW_TOKEN], "zero balances are pruned on request");

  const initialSource = new RecordingSource(completeDiscovery);
  await discoverWalletTokensDetailed({
    provider: new BalanceProvider({
      [NEW_TOKEN.toLowerCase()]: 5n,
    }) as unknown as Provider,
    chainId: 8453,
    walletAddress: WALLET,
    source: initialSource,
    multicallAddress: null,
  });
  assert.equal(initialSource.requests[0].fromBlock, undefined);

  const boundedSource = new RecordingSource(completeDiscovery);
  await discoverWalletTokensDetailed({
    provider: new BalanceProvider({
      [NEW_TOKEN.toLowerCase()]: 5n,
    }) as unknown as Provider,
    chainId: 8453,
    walletAddress: WALLET,
    source: boundedSource,
    previousState: {
      tokenAddresses: [OLD_TOKEN],
      indexedThroughBlock: 100,
    },
    fromBlock: 50,
    toBlock: 60,
    multicallAddress: null,
  });
  assert.equal(boundedSource.requests[0].fromBlock, 50);
  assert.equal(boundedSource.requests[0].toBlock, 60);

  const wrongChainSource = new RecordingSource(completeDiscovery);
  await assert.rejects(
    discoverWalletTokensDetailed({
      provider: {
        async getNetwork() {
          return { chainId: 42161n };
        },
      } as unknown as Provider,
      chainId: 8453,
      walletAddress: WALLET,
      source: wrongChainSource,
      multicallAddress: null,
    }),
    /PROVIDER_CHAIN_MISMATCH/,
  );
  assert.equal(wrongChainSource.requests.length, 0);

  console.log("detailed wallet-token discovery: 16 assertions passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
