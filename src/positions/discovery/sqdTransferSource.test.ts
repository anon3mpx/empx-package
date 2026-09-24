import assert from "node:assert/strict";
import { getAddress, toBeHex, zeroPadValue } from "ethers";
import { getSqdDataset } from "./sqdDatasets.js";
import {
  SQD_STREAM_FIELDS,
  SqdTransferDiscoverySource,
  type SqdBlockBatch,
  type SqdDataSourceFactory,
  type SqdStreamConfig,
} from "./sqdTransferSource.js";

const WALLET = "0x00000000000000000000000000000000000000aa";
const TOKEN = getAddress("0x0000000000000000000000000000000000000001");
const NFT = getAddress("0x0000000000000000000000000000000000000002");
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

class FakeFactory implements SqdDataSourceFactory {
  configs: SqdStreamConfig[] = [];

  async getMetadata(): Promise<{ startBlock: number; finalizedHead: number }> {
    return { startBlock: 0, finalizedHead: 120 };
  }

  async *create(config: SqdStreamConfig): AsyncIterable<SqdBlockBatch> {
    this.configs.push(config);
    if (config.contractAddress) {
      yield {
        blocks: [{
          number: 115,
          logs: [{
            address: config.contractAddress,
            topics: [
              TRANSFER_TOPIC,
              zeroPadValue("0x01", 32),
              config.topic2,
              zeroPadValue(toBeHex(7), 32),
            ],
          }],
        }],
      };
      return;
    }

    yield {
      blocks: [{
        number: 105,
        logs: [
          {
            address: TOKEN,
            topics: [TRANSFER_TOPIC, zeroPadValue("0x01", 32), config.topic2],
          },
          {
            address: TOKEN.toLowerCase(),
            topics: [TRANSFER_TOPIC, zeroPadValue("0x01", 32), config.topic2],
          },
          {
            address: NFT,
            topics: [
              TRANSFER_TOPIC,
              zeroPadValue("0x01", 32),
              config.topic2,
              zeroPadValue(toBeHex(9), 32),
            ],
          },
        ],
      }],
    };
  }
}

class StallingFactory implements SqdDataSourceFactory {
  async getMetadata(): Promise<{ startBlock: number; finalizedHead: number }> {
    return { startBlock: 0, finalizedHead: 120 };
  }

  create(): AsyncIterable<SqdBlockBatch> {
    return {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<IteratorResult<SqdBlockBatch>>(() => undefined),
          return: async () => ({ done: true, value: undefined }),
        };
      },
    };
  }
}

class FailingMidStreamFactory implements SqdDataSourceFactory {
  async getMetadata(): Promise<{ startBlock: number; finalizedHead: number }> {
    return { startBlock: 0, finalizedHead: 1_000 };
  }

  async *create(config: SqdStreamConfig): AsyncIterable<SqdBlockBatch> {
    yield {
      blocks: [
        {
          number: 50,
          logs: [{ address: TOKEN, topics: [TRANSFER_TOPIC, zeroPadValue("0x01", 32), config.topic2] }],
        },
        { number: 400, logs: [] },
      ],
    };
    throw new Error("portal 503");
  }
}

async function main(): Promise<void> {
  assert.deepEqual(SQD_STREAM_FIELDS.block, {
    number: true,
    hash: true,
    parentHash: true,
  });
  assert.equal(getSqdDataset(1), "https://portal.sqd.dev/datasets/ethereum-mainnet");
  assert.equal(getSqdDataset(42161), "https://portal.sqd.dev/datasets/arbitrum-one");
  assert.equal(getSqdDataset(8453), "https://portal.sqd.dev/datasets/base-mainnet");
  assert.equal(getSqdDataset(137), "https://portal.sqd.dev/datasets/polygon-mainnet");
  assert.equal(getSqdDataset(43114), "https://portal.sqd.dev/datasets/avalanche-mainnet");
  assert.equal(getSqdDataset(146), "https://portal.sqd.dev/datasets/sonic-mainnet");
  assert.equal(getSqdDataset(143), "https://portal.sqd.dev/datasets/monad-mainnet");
  assert.throws(() => getSqdDataset(1329), /SQD dataset is not enabled/);
  assert.equal(getSqdDataset(999), "https://portal.sqd.dev/datasets/hyperliquid-mainnet");
  assert.equal(getSqdDataset(80094), "https://portal.sqd.dev/datasets/berachain-mainnet");
  assert.throws(() => getSqdDataset(10), /SQD dataset is not enabled/);

  const factory = new FakeFactory();
  const source = new SqdTransferDiscoverySource({ factory });
  const tokens = await source.discoverTokenAddresses({
    chainId: 8453,
    walletAddress: WALLET,
    fromBlock: 101,
  });
  assert.deepEqual(tokens.tokenAddresses, [TOKEN], "ERC-721 transfers are not fungible candidates");
  assert.equal(tokens.coversHistoryStart, false);
  assert.equal(tokens.complete, true);
  assert.equal(tokens.indexedThroughBlock, 120);
  assert.deepEqual(factory.configs[0], {
    portalUrl: "https://portal.sqd.dev/datasets/base-mainnet",
    fromBlock: 101,
    toBlock: 120,
    topic0: TRANSFER_TOPIC,
    topic2: zeroPadValue(WALLET, 32),
  });

  const nft = await source.discoverReceivedTokenIds({
    chainId: 8453,
    walletAddress: WALLET,
    contractAddress: NFT,
    fromBlock: 101,
  });
  assert.deepEqual(nft.tokenIds, [7n]);
  assert.equal(factory.configs[1].contractAddress, NFT);

  await assert.rejects(
    source.discoverTokenAddresses({ chainId: 10, walletAddress: WALLET }),
    /SQD dataset is not enabled/,
  );
  assert.equal(factory.configs.length, 2, "unsupported chains never open a stream");

  const fromStart = await source.discoverTokenAddresses({ chainId: 8453, walletAddress: WALLET });
  assert.equal(fromStart.coversHistoryStart, true);

  const partial = await new SqdTransferDiscoverySource({ factory: new FailingMidStreamFactory() })
    .discoverTokenAddresses({ chainId: 8453, walletAddress: WALLET });
  assert.equal(partial.complete, false);
  assert.equal(partial.indexedThroughBlock, 400, "progress is kept through the last delivered block");
  assert.deepEqual(partial.tokenAddresses, [TOKEN]);
  assert.deepEqual(partial.warnings.map((warning) => warning.code), ["PARTIAL_COVERAGE"]);

  const abortController = new AbortController();
  const abortTimer = setTimeout(
    () => abortController.abort(new DOMException("test deadline", "TimeoutError")),
    5,
  );
  await assert.rejects(
    Promise.race([
      new SqdTransferDiscoverySource({ factory: new StallingFactory() })
        .discoverTokenAddresses({
          chainId: 1,
          walletAddress: WALLET,
          signal: abortController.signal,
        }),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error("SQD stream remained pending")), 100);
      }),
    ]),
    /test deadline/,
  );
  clearTimeout(abortTimer);

  console.log("SQD transfer discovery: 29 assertions passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
