# Positions Discovery Notes

## SQD multi-wallet live test

The opt-in live test accepts any number of wallet addresses and reports whatever
the SDK discovers. It has no expected-token, expected-protocol, or minimum-count
rules. Empty candidate and position lists are valid results. The runner never
falls back to public RPC endpoints and remains excluded from deterministic
release checks.

Choose any supported positions-only SQD chain or combination. Only the RPC URL
for each selected chain is required:

```sh
POSITIONS_WALLETS="0xWallet1,0xWallet2,0xWallet3" \
POSITIONS_CHAINS="ethereum,base,arbitrum" \
ETHEREUM_RPC_URL="https://your-approved-ethereum-rpc" \
BASE_RPC_URL="https://your-approved-base-rpc" \
ARBITRUM_RPC_URL="https://your-approved-arbitrum-rpc" \
npm run test:positions:wallets
```

`POSITIONS_CHAINS` accepts names or chain IDs for Ethereum (`1`), Base (`8453`),
Arbitrum (`42161`), Polygon (`137`), Avalanche (`43114`), Sonic (`146`), Monad
(`143`), HyperEVM (`999`), and Berachain (`80094`). Sei is not currently enabled
for SQD positions discovery. Wallet/chain pairs run sequentially to avoid
creating an RPC burst. A failure for one pair is recorded while the remaining
pairs continue.

The harness block, chunk, and timeout controls below are diagnostic-only. The
published `getWalletPositions()` and `getWalletPositionsAcrossChains()` methods
do not expose those controls; they use an internal discovery deadline and return
coverage status plus resumable state.

The JSON result contains the full candidate list, classified positions, SQD scan
range and indexed head, completeness, warnings, and per-pair failures. Bigint
values are emitted as decimal strings. Current balances and valuations remain
RPC reads, and completeness is bounded by SQD's reported finalized dataset head.
Output timings separate SQD discovery, current balance reads, position adapter
classification, each completed chunk, and total wallet/chain elapsed time.

Large scans are split into inclusive block ranges and checkpointed after every
completed range. The defaults are a 10,000-block chunk, a 1-second delay
between chunks, a 120-second per-operation timeout, and the ignored local file
`.positions-discovery-checkpoint.json`. Override them when needed:

```sh
POSITIONS_FROM_BLOCK=32000000 \
POSITIONS_TO_BLOCK=35000000 \
POSITIONS_BLOCK_CHUNK_SIZE=10000 \
POSITIONS_REQUEST_DELAY_MS=1000 \
POSITIONS_TIMEOUT_MS=120000 \
POSITIONS_ADAPTER_CONCURRENCY=1 \
POSITIONS_CHECKPOINT_FILE=.positions-discovery-checkpoint.json \
npm run test:positions:wallets
```

The checkpoint key includes chain, wallet, and requested starting block. A
bounded diagnostic window therefore cannot be resumed as if it covered history
from genesis. Delete the checkpoint file or choose another path to force a fresh
scan. Position adapters default to sequential execution in this harness because
public RPC endpoints can silently degrade interface probes under high concurrency.

## SQD dataset verification (2026-09-24)

Every enabled dataset was checked against the public Portal `metadata`,
`finalized-head`, and `head` endpoints. All report `start_block: 0`.

| Chain | Dataset | Real-time | Finalized lag behind Portal head |
|---|---|---|---|
| Ethereum (`1`) | `ethereum-mainnet` | yes | ~66 blocks |
| Base (`8453`) | `base-mainnet` | yes | ~416 blocks |
| Arbitrum (`42161`) | `arbitrum-one` | yes | ~3,250 blocks |
| Polygon (`137`) | `polygon-mainnet` | yes | ~4 blocks |
| Avalanche (`43114`) | `avalanche-mainnet` | yes | ~9 blocks |
| Sonic (`146`) | `sonic-mainnet` | **no** | 0 at Portal, ~4,000 behind the chain RPC tip |
| Monad (`143`) | `monad-mainnet` | yes | ~5 blocks |
| HyperEVM (`999`) | `hyperliquid-mainnet` | yes | ~2 blocks |
| Berachain (`80094`) | `berachain-mainnet` | yes | ~2 blocks |

This proves the datasets exist and serve finalized data. It does not prove
position coverage on every chain; only Base and Arbitrum have live wallet
canaries. The Ethereum, Base, and Arbitrum lags (~15 minutes) and the Sonic
batch lag are bridged by the RPC tip scan in `getWalletPositions()` (default
limit 20,000 blocks). If Sonic falls further behind than that, results report
`partial` coverage with a `PARTIAL_COVERAGE` warning rather than silently
missing recent transfers.

This note captures the current findings around wallet position discovery,
especially the Base Morpho case for a random wallet.

## Current Finding

The wallet does hold a Morpho-related position on Base, but it is not a raw
Morpho Blue market position.

Morpho API showed:

- Chain: Base (`8453`)
- Product: Morpho Vault V1 / MetaMorpho ERC-4626 vault
- Vault: Clearstar USDC Reactor
- Symbol: `CSUSDC`
- Vault address: `0x1D3b1Cd0a0f242d598834b3F2d126dC6bd774657`
- Underlying asset: Base USDC (`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`)
- Approximate assets: `21360` USDC

The SDK's `erc4626Adapter.ts` can value this position correctly when the vault
share token is passed as a candidate. A direct probe of the vault candidate
returned an `erc4626-vault` position with roughly `21362` USDC underlying.

The current failure is therefore candidate discovery, not ERC-4626 valuation.

## Why The Integration Test Missed It

`discoverPositions()` needs `candidateTokens` for fungible position tokens such
as ERC-4626 vault shares, Aave aTokens, Compound cTokens, LP tokens, and BPTs.

The current generic candidate discovery path is `discoverWalletTokens()`.
It scans recent incoming ERC-20 `Transfer` logs:

```text
Transfer(*, wallet, *)
```

Then it checks `balanceOf(wallet)` for every token discovered in that bounded
window.

For this Base wallet, the relevant `CSUSDC` share mint happened far earlier
than the default lookback:

- First observed CSUSDC deposit tx:
  `0xcb323757c4b95636acfb637f26b4b1907232e6cc2e2063d554bbf67e0ea38ad5`
- Base block: `32555552`
- Later observed CSUSDC deposit tx:
  `0xdc2641a5714e69deb74a70ac4e455fbed5cf162932e05e07683a68c0833af61a`
- Base block: `34232805`
- Base latest block at diagnosis time: about `50440779`

That puts the relevant share-transfer evidence roughly 16-18 million blocks
behind the current head. The default test lookback is `300000` blocks.

Also, Base public RPC rejected oversized `eth_getLogs` ranges with:

```text
eth_getLogs is limited to a 10,000 range
```

So a deep scan with `POSITIONS_CHUNK_SIZE=90000` is invalid on Base and can
silently skip chunks.

## Previous Solution Options

### 1. Add Morpho Vault Candidate Discovery

This is the best fix for the known Base case.

Add a Morpho vault discovery layer that finds known vault share tokens for a
wallet and feeds them into `discoverPositions()` as `candidateTokens`.

At minimum, seed important Base Morpho vaults and check:

```text
balanceOf(wallet)
```

For every nonzero vault share, pass:

```ts
{
  address: vaultAddress,
  balanceRaw: shareBalance,
}
```

Then the existing ERC-4626 adapter can classify and value it.

For the investigated wallet, the required candidate is:

```ts
{
  address: "0x1D3b1Cd0a0f242d598834b3F2d126dC6bd774657",
  balanceRaw: 19693677355524158066013n,
}
```

### 2. Add A General ERC-4626 Vault Registry

Maintain a chain-scoped registry of known ERC-4626 vault addresses. For each
wallet:

1. Batch `balanceOf(wallet)` across the registry.
2. Keep nonzero balances.
3. Feed those vault share tokens into `detectErc4626Positions()`.

This keeps runtime discovery on-chain and avoids depending on Morpho's API, but
the registry must be refreshed as new vaults become relevant.

### 3. Allow An Upstream Indexer To Provide Candidates

For production portfolio use, the most complete model is:

1. Use an indexer or portfolio API to get all wallet token balances.
2. Pass those token balances into `discoverPositions()`.
3. Let the SDK classify and value supported position tokens.

This matches the current `discoverPositions({ candidateTokens })` design.

### 4. Do Not Rely On Huge Generic Log Scans

Increasing `POSITIONS_LOOKBACK_BLOCKS` is useful for debugging, but it should
not be the primary product solution.

On Base, old position-token transfers can require tens of millions of blocks of
history, and public RPCs cap each `eth_getLogs` request to small ranges. That
creates thousands of RPC calls for one wallet and still does not guarantee full
coverage.

## RPC Burst And Reliability Improvements

### Add Chain-Safe Log Chunk Defaults

Base should use a chunk size no larger than `10000` for `eth_getLogs`.

Current test guidance mentions Arbitrum accepting large ranges, but that does
not apply to every chain. Add a chain/provider cap table or adaptive logic.

Suggested defaults:

- Base: `10000`
- Conservative fallback for unknown public RPCs: `5000`
- Higher values only for known providers that tolerate wider ranges

### Add Adaptive Chunk Shrinking

When a provider rejects a log range with errors like payload too large, range
too large, or code `-32614`, retry the same block range with smaller chunks
instead of skipping it.

Example behavior:

1. Try requested `chunkSize`.
2. On range-cap error, halve the chunk size.
3. Retry until success or a minimum chunk size is reached.
4. Record failed ranges if all attempts fail.

### Stop Silent False Negatives

`discoverWalletTokens()` currently skips chunks when every provider fails. That
keeps the function resilient, but it can hide incomplete scans.

Add diagnostics such as:

```ts
{
  candidates,
  latestBlock,
  fromBlock,
  scannedChunks,
  skippedChunks,
  providerErrors,
}
```

The existing array-returning API can remain as a convenience wrapper, but an
advanced diagnostic API would make integration tests much more honest.

### Limit Per-Call Fallback Bursts

`batchStaticCall()` tries Multicall3 first, which is efficient. If Multicall3
fails, it falls back to direct `provider.call()` using `Promise.all`.

That fallback can burst many RPC calls at once.

Improve it by:

- Chunking large Multicall3 payloads.
- Limiting fallback direct calls to a small concurrency, such as 4-8 at a time.
- Optionally exposing concurrency settings for callers with paid RPC capacity.

### Cache Candidate Discovery

For repeated wallet checks, cache discovered candidate token addresses by:

```text
chainId + walletAddress
```

Store:

- Candidate token addresses
- Last scanned block
- Last successful scan range
- Known failed ranges, if any

On the next run:

1. Re-check `balanceOf(wallet)` for known candidates.
2. Scan only from the previous watermark to latest.
3. Merge new candidates.

This turns expensive historical discovery into cheap incremental refresh.

## Recent Improvements Already Present

The current positions implementation already has several good RPC-saving
properties:

- Most adapters use `batchStaticCall()` and Multicall3 instead of one RPC call
  per token function.
- `discoverPositions()` runs independent adapters in parallel.
- Concentrated-liquidity position reads are chunked to avoid oversized
  Multicall3 payloads.
- Morpho Blue raw-market detection does not need token candidate discovery; it
  checks seeded markets directly with `position(marketId, wallet)`.
- ERC-4626 detection is interface-based and does not need protocol-specific
  valuation code once a vault share token is known.
- The integration test supports chain selection with `POSITIONS_CHAINS` and
  custom scan depth via `POSITIONS_LOOKBACK_BLOCKS`.

## Recommended Next Change

Implemented: `erc4626Vaults.ts` seeds listed Morpho ERC-4626 vault share
tokens (Base, Ethereum, Arbitrum), including the documented Base CSUSDC
canary. `aaveV3Discovery.ts` reads Aave V3 `getUserReserveData` from the
official ProtocolDataProvider (Ethereum, Base, Arbitrum). Ethereum now also
seeds Uniswap V3 NPM, Morpho Blue markets, and Compound V3 Comets.
`getWalletPositions()` runs Aave discovery in parallel with SQD, always
`balanceOf`s seeded vaults (unless `includeSeededVaults: false`), merges
`extraCandidateTokens` / `extraCandidateAddresses`, persists held addresses
into `nextDiscoveryState`, and exposes `adapterConcurrency` (default 1).
A SQD timeout is `SOURCE_UNAVAILABLE` coverage, not an empty position list.

Remaining follow-ups:

- Refresh the vault seed list as new listed Morpho vaults become relevant.
- Persist `nextDiscoveryState` via `discoveryStore` (memory, JSON file, or a
  caller-owned Redis/Postgres adapter implementing `WalletDiscoveryStore`).
- Raise `adapterConcurrency` only with paid RPC capacity.
- Distinguish future misses as:
  - no holdings found
  - holdings found but no supported positions
  - scan incomplete because log chunks failed
  - candidate source missing protocol-specific vaults
