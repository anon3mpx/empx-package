import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress } from "ethers";
import { createJsonFileDiscoveryStore } from "./jsonFileStore.js";
import {
  createMemoryDiscoveryStore,
  discoveryStateKey,
} from "./store.js";

const WALLET = "0x00000000000000000000000000000000000000aa";
const TOKEN = "0x1D3b1Cd0a0f242d598834b3F2d126dC6bd774657";

async function main(): Promise<void> {
  assert.equal(discoveryStateKey(1, WALLET), `1:${WALLET.toLowerCase()}`);
  assert.equal(
    discoveryStateKey(8453, WALLET.toLowerCase()),
    discoveryStateKey(8453, getAddress(WALLET)),
  );

  const memory = createMemoryDiscoveryStore();
  assert.equal(await memory.get(1, WALLET), undefined);
  await memory.set(1, WALLET, {
    tokenAddresses: [TOKEN],
    indexedThroughBlock: 100,
  });
  const stored = await memory.get(1, WALLET);
  assert.deepEqual(stored, {
    tokenAddresses: [TOKEN],
    indexedThroughBlock: 100,
  });
  stored!.tokenAddresses.push("0x0000000000000000000000000000000000000001");
  assert.deepEqual(await memory.get(1, WALLET), {
    tokenAddresses: [TOKEN],
    indexedThroughBlock: 100,
  });
  assert.equal(await memory.get(8453, WALLET), undefined);

  const dir = await mkdtemp(join(tmpdir(), "empx-discovery-"));
  const filePath = join(dir, "state.json");
  try {
    const fileStore = createJsonFileDiscoveryStore(filePath);
    await fileStore.set(1, WALLET, {
      tokenAddresses: [TOKEN],
      indexedThroughBlock: 42,
    });
    await fileStore.set(8453, WALLET, {
      tokenAddresses: [],
      indexedThroughBlock: 7,
    });
    await Promise.all([
      fileStore.set(1, WALLET, {
        tokenAddresses: [TOKEN],
        indexedThroughBlock: 50,
      }),
      fileStore.set(137, WALLET, {
        tokenAddresses: [],
        indexedThroughBlock: 9,
      }),
    ]);
    const reopened = createJsonFileDiscoveryStore(filePath);
    assert.deepEqual(await reopened.get(1, WALLET), {
      tokenAddresses: [TOKEN],
      indexedThroughBlock: 50,
    });
    assert.deepEqual(await reopened.get(8453, WALLET), {
      tokenAddresses: [],
      indexedThroughBlock: 7,
    });
    assert.deepEqual(await reopened.get(137, WALLET), {
      tokenAddresses: [],
      indexedThroughBlock: 9,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  console.log("discovery store: 9 assertions passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
