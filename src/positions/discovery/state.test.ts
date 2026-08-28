import assert from "node:assert/strict";
import {
  getIncrementalFromBlock,
  mergeDiscoveryState,
  normalizeDiscoveryState,
} from "./state.js";

const OLD_TOKEN = "0x1D3b1Cd0a0f242d598834b3F2d126dC6bd774657";
const NEW_TOKEN = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

const prior = {
  tokenAddresses: [OLD_TOKEN],
  indexedThroughBlock: 100,
};

assert.deepEqual(
  normalizeDiscoveryState({
    tokenAddresses: [OLD_TOKEN, OLD_TOKEN.toLowerCase()],
    indexedThroughBlock: 100,
  }),
  prior,
  "normalization checksums and deduplicates addresses",
);

assert.equal(getIncrementalFromBlock(prior), 101);
assert.equal(getIncrementalFromBlock({ tokenAddresses: [] }), undefined);

assert.deepEqual(
  mergeDiscoveryState(prior, {
    tokenAddresses: [NEW_TOKEN],
    indexedThroughBlock: 125,
    complete: true,
  }),
  {
    tokenAddresses: [OLD_TOKEN, NEW_TOKEN],
    indexedThroughBlock: 125,
  },
  "a complete update merges tokens and advances the watermark",
);

assert.deepEqual(
  mergeDiscoveryState(prior, {
    tokenAddresses: [NEW_TOKEN],
    indexedThroughBlock: 125,
    complete: false,
  }),
  {
    tokenAddresses: [OLD_TOKEN, NEW_TOKEN],
    indexedThroughBlock: 100,
  },
  "an incomplete update merges tokens without advancing the watermark",
);

assert.equal(
  mergeDiscoveryState(prior, {
    tokenAddresses: [],
    indexedThroughBlock: 90,
    complete: true,
  }).indexedThroughBlock,
  100,
  "a complete source result cannot regress an existing watermark",
);

assert.throws(
  () => normalizeDiscoveryState({ tokenAddresses: [], indexedThroughBlock: -1 }),
  /safe non-negative integer/,
);
assert.throws(
  () => normalizeDiscoveryState({
    tokenAddresses: [],
    indexedThroughBlock: Number.MAX_SAFE_INTEGER + 1,
  }),
  /safe non-negative integer/,
);

console.log("discovery state: 8 assertions passed");
