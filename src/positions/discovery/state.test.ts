import assert from "node:assert/strict";
import {
  getIncrementalFromBlock,
  isAnchoredAtHistoryStart,
  mergeDiscoveryState,
  normalizeDiscoveryState,
  pruneZeroBalanceAddresses,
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

assert.deepEqual(
  mergeDiscoveryState(undefined, {
    tokenAddresses: [NEW_TOKEN],
    indexedThroughBlock: 500,
    complete: false,
    scannedFromBlock: 0,
    coversHistoryStart: true,
  }),
  { tokenAddresses: [NEW_TOKEN], indexedFromBlock: 0, indexedThroughBlock: 500 },
  "a partial first scan persists its contiguous prefix",
);

assert.deepEqual(
  mergeDiscoveryState(
    { tokenAddresses: [], indexedFromBlock: 0, indexedThroughBlock: 500 },
    {
      tokenAddresses: [],
      indexedThroughBlock: 900,
      complete: false,
      scannedFromBlock: 501,
    },
  ),
  { tokenAddresses: [], indexedFromBlock: 0, indexedThroughBlock: 900 },
  "a partial resumed scan extends an adjacent range",
);

assert.deepEqual(
  mergeDiscoveryState(
    { tokenAddresses: [], indexedFromBlock: 0, indexedThroughBlock: 500 },
    {
      tokenAddresses: [],
      indexedThroughBlock: 501,
      complete: false,
      scannedFromBlock: 501,
    },
  ).indexedThroughBlock,
  500,
  "an incomplete result with no prefix beyond its start keeps the watermark",
);

assert.deepEqual(
  mergeDiscoveryState(
    { tokenAddresses: [], indexedFromBlock: 0, indexedThroughBlock: 500 },
    {
      tokenAddresses: [],
      indexedThroughBlock: 900,
      complete: true,
      scannedFromBlock: 700,
    },
  ),
  { tokenAddresses: [], indexedFromBlock: 0, indexedThroughBlock: 500 },
  "a disjoint later range cannot advance the watermark past a gap",
);

assert.deepEqual(
  mergeDiscoveryState(
    { tokenAddresses: [], indexedFromBlock: 700, indexedThroughBlock: 900 },
    {
      tokenAddresses: [],
      indexedThroughBlock: 400,
      complete: true,
      scannedFromBlock: 0,
      coversHistoryStart: true,
    },
  ),
  { tokenAddresses: [], indexedFromBlock: 0, indexedThroughBlock: 400 },
  "a disjoint history-anchored range replaces an unanchored one",
);

assert.equal(isAnchoredAtHistoryStart(prior), true, "legacy states are trusted as anchored");
assert.equal(
  isAnchoredAtHistoryStart({ tokenAddresses: [], indexedFromBlock: 42, indexedThroughBlock: 100 }),
  false,
);
assert.equal(isAnchoredAtHistoryStart({ tokenAddresses: [] }), false);

assert.deepEqual(
  pruneZeroBalanceAddresses(
    { tokenAddresses: [OLD_TOKEN, NEW_TOKEN], indexedThroughBlock: 10 },
    [OLD_TOKEN.toLowerCase()],
  ),
  { tokenAddresses: [NEW_TOKEN], indexedThroughBlock: 10 },
);

assert.throws(
  () => normalizeDiscoveryState({ tokenAddresses: [], indexedFromBlock: 11, indexedThroughBlock: 10 }),
  /cannot exceed/,
);

console.log("discovery state: 18 assertions passed");
