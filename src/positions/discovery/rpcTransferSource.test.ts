import assert from "node:assert/strict";
import { getAddress, toBeHex, zeroPadValue } from "ethers";
import type { Provider } from "ethers";
import { RpcTransferDiscoverySource } from "./rpcTransferSource.js";

const WALLET = "0x00000000000000000000000000000000000000aa";
const TOKEN = getAddress("0x0000000000000000000000000000000000000001");
const NFT = getAddress("0x0000000000000000000000000000000000000002");
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

interface LogFilterShape {
  address?: string;
  fromBlock: number;
  toBlock: number;
  topics: Array<string | null>;
}

class RangeProvider {
  successfulRanges: Array<[number, number]> = [];
  filters: LogFilterShape[] = [];

  constructor(
    readonly maxRange: number,
    readonly failRange?: [number, number],
  ) {}

  async getNetwork(): Promise<{ chainId: bigint }> {
    return { chainId: 8453n };
  }

  async getBlockNumber(): Promise<number> {
    return 10_000;
  }

  async getLogs(filter: LogFilterShape): Promise<Array<{ address: string; topics: string[] }>> {
    this.filters.push(filter);
    const size = filter.toBlock - filter.fromBlock + 1;
    if (size > this.maxRange) throw new Error("block range too large");
    if (
      this.failRange
      && filter.fromBlock === this.failRange[0]
      && filter.toBlock === this.failRange[1]
    ) {
      throw new Error("upstream unavailable");
    }
    this.successfulRanges.push([filter.fromBlock, filter.toBlock]);
    if (filter.address) {
      return [{
        address: filter.address,
        topics: [
          TRANSFER_TOPIC,
          zeroPadValue("0x01", 32),
          zeroPadValue(WALLET, 32),
          zeroPadValue(toBeHex(7), 32),
        ],
      }];
    }
    return filter.fromBlock === 5_001
      ? [
          {
            address: TOKEN,
            topics: [TRANSFER_TOPIC, zeroPadValue("0x01", 32), zeroPadValue(WALLET, 32)],
          },
          {
            address: NFT,
            topics: [
              TRANSFER_TOPIC,
              zeroPadValue("0x01", 32),
              zeroPadValue(WALLET, 32),
              zeroPadValue(toBeHex(7), 32),
            ],
          },
        ]
      : [];
  }
}

function assertExactCoverage(ranges: Array<[number, number]>, from: number, to: number): void {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  let expected = from;
  for (const [start, end] of sorted) {
    assert.equal(start, expected, `coverage should resume at block ${expected}`);
    assert.ok(end >= start);
    expected = end + 1;
  }
  assert.equal(expected, to + 1);
}

async function main(): Promise<void> {
  const rangeLimitedProvider = new RangeProvider(2_000);
  const source = new RpcTransferDiscoverySource({
    providers: [rangeLimitedProvider as unknown as Provider],
    lookbackBlocks: 5_000,
    chunkSize: 5_000,
    minChunkSize: 500,
  });
  const complete = await source.discoverTokenAddresses({
    chainId: 8453,
    walletAddress: WALLET,
    fromBlock: 5_001,
    toBlock: 10_000,
  });

  assert.equal(complete.complete, true);
  assert.deepEqual(complete.tokenAddresses, [TOKEN], "ERC-721 transfers are not fungible candidates");
  assert.equal(complete.coversHistoryStart, false);
  assert.ok(complete.warnings.some((warning) => warning.code === "RPC_RANGE_REDUCED"));
  assertExactCoverage(rangeLimitedProvider.successfulRanges, 5_001, 10_000);
  assert.deepEqual(rangeLimitedProvider.filters[0].topics, [
    TRANSFER_TOPIC,
    null,
    zeroPadValue(WALLET, 32),
  ]);

  const partialProvider = new RangeProvider(500, [0, 499]);
  const partialSource = new RpcTransferDiscoverySource({
    providers: [partialProvider as unknown as Provider],
    lookbackBlocks: 1_000,
    chunkSize: 1_000,
    minChunkSize: 500,
  });
  const partial = await partialSource.discoverTokenAddresses({
    chainId: 8453,
    walletAddress: WALLET,
    fromBlock: 0,
    toBlock: 999,
  });
  assert.equal(partial.complete, false);
  assert.deepEqual(
    partial.warnings
      .filter((warning) => warning.code === "RPC_RANGE_FAILED")
      .map(({ fromBlock, toBlock }) => [fromBlock, toBlock]),
    [[0, 499]],
  );
  assert.equal(partial.coversHistoryStart, true);
  assert.ok(
    partial.indexedThroughBlock <= partial.scannedFromBlock,
    "a failed first range reports no covered prefix",
  );

  const laterFailure = await new RpcTransferDiscoverySource({
    providers: [new RangeProvider(500, [1_500, 1_999]) as unknown as Provider],
    chunkSize: 500,
    minChunkSize: 500,
  }).discoverTokenAddresses({
    chainId: 8453,
    walletAddress: WALLET,
    fromBlock: 1_000,
    toBlock: 2_499,
  });
  assert.equal(laterFailure.complete, false);
  assert.equal(laterFailure.indexedThroughBlock, 1_499, "coverage stops before the first failed range");

  const nftProvider = new RangeProvider(2_000);
  const nftSource = new RpcTransferDiscoverySource({
    providers: [nftProvider as unknown as Provider],
    lookbackBlocks: 100,
    chunkSize: 100,
  });
  const nft = await nftSource.discoverReceivedTokenIds({
    chainId: 8453,
    walletAddress: WALLET,
    contractAddress: NFT,
    fromBlock: 900,
    toBlock: 999,
  });
  assert.deepEqual(nft.tokenIds, [7n]);
  assert.equal(nftProvider.filters[0].address, NFT);

  console.log("RPC transfer discovery: 16 assertions passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
