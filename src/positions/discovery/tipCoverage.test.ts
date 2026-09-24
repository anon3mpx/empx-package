import assert from "node:assert/strict";
import { getAddress, toBeHex, zeroPadValue } from "ethers";
import type { Provider } from "ethers";
import { withRpcTipCoverage } from "./tipCoverage.js";
import type {
  WalletNftDiscoveryRequest,
  WalletNftDiscoverySource,
  WalletNftTokenIdDiscoveryResult,
  WalletTokenAddressDiscoveryResult,
  WalletTokenDiscoverySource,
} from "./types.js";

const WALLET = "0x00000000000000000000000000000000000000aa";
const NFT = getAddress("0x0000000000000000000000000000000000000002");
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

class TipProvider {
  readonly ranges: Array<[number, number]> = [];

  constructor(readonly head: number, readonly fail = false) {}

  async getNetwork(): Promise<{ chainId: bigint }> {
    return { chainId: 8453n };
  }

  async getBlockNumber(): Promise<number> {
    return this.head;
  }

  async getLogs(filter: { address?: string; fromBlock: number; toBlock: number }) {
    this.ranges.push([filter.fromBlock, filter.toBlock]);
    if (this.fail) throw new Error("upstream unavailable");
    return [{
      address: filter.address ?? NFT,
      topics: [
        TRANSFER_TOPIC,
        zeroPadValue("0x01", 32),
        zeroPadValue(WALLET, 32),
        zeroPadValue(toBeHex(8), 32),
      ],
    }];
  }
}

const finalized = {
  source: "fake-sqd",
  scannedFromBlock: 0,
  scannedToBlock: 100,
  indexedThroughBlock: 100,
  complete: true,
  warnings: [],
};

const inner: WalletTokenDiscoverySource & WalletNftDiscoverySource = {
  async discoverTokenAddresses(): Promise<WalletTokenAddressDiscoveryResult> {
    return { ...finalized, tokenAddresses: [] };
  },
  async discoverReceivedTokenIds(
    _request: WalletNftDiscoveryRequest,
  ): Promise<WalletNftTokenIdDiscoveryResult> {
    return { ...finalized, tokenIds: [7n] };
  },
};

async function main(): Promise<void> {
  const provider = new TipProvider(130);
  const covered = withRpcTipCoverage(inner, { provider: provider as unknown as Provider });
  const nft = await covered.discoverReceivedTokenIds({
    chainId: 8453,
    walletAddress: WALLET,
    contractAddress: NFT,
  });
  assert.deepEqual(nft.tokenIds, [7n, 8n], "IDs received after SQD finality are included");
  assert.equal(nft.indexedThroughBlock, 100);
  assert.equal(nft.tipScannedThroughBlock, 130);
  assert.deepEqual(provider.ranges, [[101, 130]]);

  const failing = withRpcTipCoverage(inner, {
    provider: new TipProvider(130, true) as unknown as Provider,
  });
  const degraded = await failing.discoverReceivedTokenIds({
    chainId: 8453,
    walletAddress: WALLET,
    contractAddress: NFT,
  });
  assert.deepEqual(degraded.tokenIds, [7n], "a failed tip scan keeps finalized results");
  assert.equal(degraded.tipScannedThroughBlock, undefined);
  assert.ok(degraded.warnings.some((warning) => warning.code === "RPC_RANGE_FAILED"));

  const tokenOnly = withRpcTipCoverage(
    { discoverTokenAddresses: inner.discoverTokenAddresses },
    { provider: provider as unknown as Provider },
  );
  assert.equal(
    "discoverReceivedTokenIds" in tokenOnly,
    false,
    "NFT discovery is only exposed when the inner source supports it",
  );

  console.log("RPC tip coverage: 8 assertions passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
