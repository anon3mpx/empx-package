import assert from "node:assert/strict";
import {
  buildBlockRanges,
  parseOptionalBlock,
  parsePositiveInteger,
  parseSelectedChains,
  parseWalletAddresses,
  stringifyPositionResults,
} from "./positions.wallets.config.js";

let passed = 0;

function test(name: string, run: () => void): void {
  run();
  passed++;
  console.log(`  ✓ ${name}`);
}

test("parses, normalizes, and deduplicates a comma-separated wallet list", () => {
  assert.deepEqual(
    parseWalletAddresses(
      " 0x0000000000000000000000000000000000000001,0x0000000000000000000000000000000000000002,0x0000000000000000000000000000000000000001 ",
    ),
    [
      "0x0000000000000000000000000000000000000001",
      "0x0000000000000000000000000000000000000002",
    ],
  );
});

test("requires at least one wallet", () => {
  assert.throws(
    () => parseWalletAddresses(" , "),
    /POSITIONS_WALLETS must contain at least one valid EVM wallet address/,
  );
});

test("rejects invalid wallet addresses", () => {
  assert.throws(
    () => parseWalletAddresses("not-a-wallet"),
    /Invalid wallet address/,
  );
});

test("selects all positions-only SQD chains by name or chain ID", () => {
  assert.deepEqual(
    parseSelectedChains("ethereum,base,42161,polygon,avalanche,sonic,monad,hyperevm,berachain"),
    [
      { name: "ethereum", chainId: 1, rpcEnvironmentName: "ETHEREUM_RPC_URL" },
      { name: "base", chainId: 8453, rpcEnvironmentName: "BASE_RPC_URL" },
      { name: "arbitrum", chainId: 42161, rpcEnvironmentName: "ARBITRUM_RPC_URL" },
      { name: "polygon", chainId: 137, rpcEnvironmentName: "POLYGON_RPC_URL" },
      { name: "avalanche", chainId: 43114, rpcEnvironmentName: "AVALANCHE_RPC_URL" },
      { name: "sonic", chainId: 146, rpcEnvironmentName: "SONIC_RPC_URL" },
      { name: "monad", chainId: 143, rpcEnvironmentName: "MONAD_RPC_URL" },
      { name: "hyperevm", chainId: 999, rpcEnvironmentName: "HYPEREVM_RPC_URL" },
      { name: "berachain", chainId: 80094, rpcEnvironmentName: "BERACHAIN_RPC_URL" },
    ],
  );
});

test("defaults to all SQD-supported chains", () => {
  assert.deepEqual(
    parseSelectedChains(undefined).map((chain) => chain.chainId),
    [1, 8453, 42161, 137, 43114, 146, 143, 999, 80094],
  );
});

test("rejects unsupported chains", () => {
  assert.throws(
    () => parseSelectedChains("sei"),
    /Unsupported POSITIONS_CHAINS value/,
  );
});

test("serializes bigint values without discarding position details", () => {
  assert.equal(
    stringifyPositionResults({ balanceRaw: 12n, nested: { tokenId: 34n } }),
    '{\n  "balanceRaw": "12",\n  "nested": {\n    "tokenId": "34"\n  }\n}',
  );
});

test("parses optional block bounds and positive controls", () => {
  assert.equal(parseOptionalBlock(undefined, "POSITIONS_FROM_BLOCK"), undefined);
  assert.equal(parseOptionalBlock("0", "POSITIONS_FROM_BLOCK"), 0);
  assert.equal(parseOptionalBlock(" 32000000 ", "POSITIONS_FROM_BLOCK"), 32_000_000);
  assert.equal(parsePositiveInteger("2000000", "POSITIONS_BLOCK_CHUNK_SIZE", 5), 2_000_000);
  assert.equal(parsePositiveInteger(undefined, "POSITIONS_TIMEOUT_MS", 120_000), 120_000);
  assert.throws(
    () => parseOptionalBlock("-1", "POSITIONS_FROM_BLOCK"),
    /POSITIONS_FROM_BLOCK must be a safe non-negative integer/,
  );
  assert.throws(
    () => parsePositiveInteger("0", "POSITIONS_BLOCK_CHUNK_SIZE", 5),
    /POSITIONS_BLOCK_CHUNK_SIZE must be a positive integer/,
  );
});

test("builds inclusive non-overlapping block chunks", () => {
  assert.deepEqual(buildBlockRanges(10, 25, 6), [
    { fromBlock: 10, toBlock: 15 },
    { fromBlock: 16, toBlock: 21 },
    { fromBlock: 22, toBlock: 25 },
  ]);
  assert.deepEqual(buildBlockRanges(7, 7, 10), [
    { fromBlock: 7, toBlock: 7 },
  ]);
  assert.deepEqual(buildBlockRanges(8, 7, 10), []);
});

console.log(`positions wallet harness config: ${passed} assertions passed`);
