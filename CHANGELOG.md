# empx-swap-sdk — Changelog

All notable changes to this SDK are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

---

## [Unreleased]

### Added
- Cronos (`25`) in `src/chains/all_chains.json`, with `CHAIN_IDS.CRONOS`. Router is `0x097797df06707cf77322E3f7620e29Fdb04268d3`. Its six adapters and its WCRO, USDC.e, and native USDC trusted tokens match the live router. Cronos uses single-route swaps only.

---

## [2.8.0] - 2026-12-12

### Added
- Robinhood Chain (`4663`), Elysium (`99901`), and Arc (`5042`) in `src/chains/all_chains.json`, with `CHAIN_IDS.ROBINHOOD`, `CHAIN_IDS.ELYSIUM`, and `CHAIN_IDS.ARC`. Routers are `0x9F6296CA22c647E3Dc651772Ab1255A707db1C38`, `0x097797df06707cf77322E3f7620e29Fdb04268d3`, and `0x2eA2Dd74Fa94eb5e6D2479b5F5d5b986C35691E7`. Adapter and trusted-token lists match each live router. These chains use single-route swaps only.
- Optional `NATIVE_SWAPS_SUPPORTED` chain field. Arc sets it to `false` because its router has no wrapped native token. On Arc, native-token swaps, quotes, native calldata builders, and wrap/unwrap calldata throw `INVALID_INPUT`. Swap ERC-20 USDC (`0x3600000000000000000000000000000000000000`) instead.

---

## [2.7.1] - 2026-12-07

### Fixed

- Updated `ROUTER_ADDRESS`, `TRUSTED_TOKENS`, and `ADAPTERS` in `src/chains/all_chains.json` for Optimism (`10`), Base (`8453`), and Arbitrum (`42161`) to match the current upgraded router deployments (`0xf6D94cdeB216669f14E4d7495DbF4c6352f9fE4B`, `0x5c4dAE2A570aD8b87aD85CEb6C6D56D274636dd3`, and `0x6A061aAfd032e6D4662204fb459110D786498E3e`), fixing stale quotes on Optimism and enabling `swapNoSplitWithPermit` on Base.

---

## [2.7.0] - 2026-09-25

### Disabled

- **Split routing is disabled SDK-wide.** The split API remains for compatibility but is deprecated and can no longer discover split routes or produce split calldata:
  - `isSplitAvailable()` always returns `false`, including on Arbitrum, Base, and Optimism.
  - `splitSwap()` / `quoteSplitSwap()` with `routing: "auto"` (the default) or `"single"` return the ordinary single-route result; `routing: "split"` throws `SPLIT_UNAVAILABLE`.
  - `validateSplitSwap()`, `checkSplitAllowance()`, `getSplitApprovalCalldata()`, `getSplitApprovalCalldataForAmount()`, `findBestSplitRouting()`, `buildSplitMultiSwapCalldata()`, `buildSplitMultiSwapWithIntegratorCalldata()`, `buildSplitAggregateTradeInfo()`, `quoteSplitGasCosts()`, `compareSplitEconomics()`, and `validateSplitExecution()` throw or reject with `SPLIT_UNAVAILABLE`.
  - The multicall deployment config and split implementation are retained, unexported, behind a single internal switch.
- Live split suites are no longer part of `test:all`; run `npm run test:split` or `test:split:enablement` manually.

### Added

- **RPC tip coverage** — `withRpcTipCoverage()` bridges the gap between the SQD finalized head and the RPC tip with a bounded `eth_getLogs` scan. `getWalletPositions()` uses it by default (`maxTipBlocks`, default 20,000; `0` disables), so tokens and Liquity troves received in the last ~15 minutes are found and coverage reports `complete` at the tip. Results expose `tipScannedThroughBlock`; tip blocks never enter the watermark.
- **Resumable partial scans** — SQD and RPC sources return the contiguous prefix they covered when a stream fails or the deadline fires, and `mergeDiscoveryState()` persists it. Cold scans of heavy wallets now converge across calls instead of restarting.
- **`indexedFromBlock` on `WalletDiscoveryState`** — records where the indexed range starts. `getWalletPositions()` only resumes watermarks anchored at the history start (`isAnchoredAtHistoryStart()`), and rescans states written by lookback-limited sources.
- **Zero-balance pruning** — `pruneZeroBalanceTokens` (default `true`) on `getWalletPositions()` and `pruneZeroBalances` (default `false`) on `discoverWalletTokensDetailed()`. `resolveCandidateBalances()` now also returns `zeroBalanceAddresses`.
- **`PROTOCOL_DISCOVERY_FAILED` warning** — Aave V3 ProtocolDataProvider failures are reported instead of silently returning no reserves. `discoverAaveV3UserTokens()` gains `signal` and `throwOnFailure` options.
- **x402:** `quicknodeX402Endpoint(chainId)` and `QUICKNODE_X402_NETWORKS` for per-chain QuickNode x402 URLs; `createX402GetUrlFunc()` for custom `FetchRequest` setups.
- **x402:** `ERROR_CODES.X402_PAYMENT_FAILED`.
- **x402:** types `PaymentRequired`, `PaymentRequirements`, `ExactEvmAuthorization`, `SettlementResponse`, `X402PaymentInfo`.

### Changed

- ERC-721 Transfer logs (four topics) are excluded from fungible token discovery in both the SQD and RPC sources.
- SQD logs are processed as they stream instead of being buffered in memory.
- `getWalletPositions()` saves discovery state before running position adapters, so an adapter failure no longer discards scan progress.
- Incomplete discovery results now advance the watermark through their covered prefix when `scannedFromBlock` is passed to `mergeDiscoveryState()`. Calls without it keep the previous complete-only behavior.
- **x402:** `PRESET_X402_ENDPOINTS` now only contains `QUICKNODE` (`https://x402.quicknode.com`, a gateway — use `quicknodeX402Endpoint()` for a chain URL). The `THIRDWEB` (a payment facilitator, not an RPC) and `EMPX_MANAGED` (never deployed) placeholders are removed.
- **x402:** `maxPaymentPerCallRaw` defaults to `10_000n` (0.01 of a 6-decimal stablecoin), down from 1 USDC.
- **x402:** `PaymentRequirement` and `PaymentPayload` now follow the spec's shapes; `PaymentRequirement` is a deprecated alias of `PaymentRequirements`. The `eip2612` scheme and `empxMarkupRaw` (never had an effect) are gone; `empxMarkupRaw` is still accepted and ignored.

### Fixed

- `RpcTransferDiscoverySource` no longer reports block `fromBlock` as covered when the first range fails.
- `checkSplitAllowance()` now returns a rejected promise instead of throwing synchronously.
- The Positions Discovery live suite defaults to the Aave V3 Arbitrum Collector again instead of an empty wallet address.
- **x402 RPC provider now works against real x402 endpoints.** `createX402Provider` was written against a made-up payment format and could not pay any live server; it now implements the x402 spec (v1 and v2) for the `exact` scheme with EIP-3009, verified with real paid calls against QuickNode on Base Sepolia.
  - Reads the challenge from the `PAYMENT-REQUIRED` header (v2) or the response body (v1) and pays with `PAYMENT-SIGNATURE` (v2) or `X-PAYMENT` (v1).
  - Picks the cheapest EIP-3009 option on the signer's `paymentChainIds` (default `[8453]`, Base), skipping credit bundles, Circle Gateway nanopayments, Permit2 and non-EVM options. Uses the token's EIP-712 domain from `extra` instead of assuming `"USD Coin"`.
  - Generates the authorization nonce and validity window client-side, as the spec requires.
  - Retries exactly once. A rejected payment previously re-entered the payment hook and could sign repeatedly; it now throws `X402_PAYMENT_FAILED` with the server's `errorReason`.
  - `onPayment` receives the settlement receipt (`PAYMENT-RESPONSE`), including the transaction hash.
  - Payment failures now reach router callers as `X402_PAYMENT_FAILED` (`retryable: false`). The pathfinder previously re-wrapped them as a retryable `NO_ROUTE_FOUND`, so an agent with an unfunded wallet would retry forever.
  - New `chainId` option pins the network so ethers does not spend paid calls on `eth_chainId`; batching defaults to one request per HTTP call (`batchMaxCount`).

---

## [2.6.0] - 2026-09-09

### Added

- **Aave V3 user-reserve discovery** — `getWalletPositions()` reads official ProtocolDataProvider `getUserReserveData` on Ethereum, Base, and Arbitrum, so aToken supplies and variable/stable debt are found without Transfer history.
- **ERC-4626 vault seed list** — listed Morpho MetaMorpho vault share tokens (including Base CSUSDC) are `balanceOf`'d as candidates so old vault mints are not dropped when SQD times out.
- **Ethereum protocol seeds** — Uniswap V3 NPM, Morpho Blue markets, and Compound V3 Comets are now seeded on chain `1`.
- **Caller-owned discovery store** — `WalletDiscoveryStore` plus `createMemoryDiscoveryStore()` (core) and `createJsonFileDiscoveryStore()` (`positions/sqd`). Pass `discoveryStore` so watermarks load and save automatically, keyed by `chainId` + wallet.
- **Extra candidate injection** — `extraCandidateTokens` and `extraCandidateAddresses` on `getWalletPositions()` for indexer or protocol-API balances.
- **`adapterConcurrency`** on the published wallet-positions API (default `1` for public RPCs).

### Changed

- SQD Transfer discovery runs in parallel with Aave reserve reads. A 45-second Portal timeout is `SOURCE_UNAVAILABLE` coverage, not an empty position list; protocol seeds still classify.
- Curve `coins(0..7)` probes run in one Multicall per ABI variant instead of sequential per-index calls.
- README documents persistence via `discoveryStore` as the production incremental path.

### Known limitations

- Cold SQD genesis-to-head scans still do not finish inside the 45-second deadline on public Portal. Incremental history requires a `discoveryStore` or explicit `previousDiscoveryState`.
- Aave variable-debt tokens are detected but still classified as `aave-atoken` (same `UNDERLYING_ASSET_ADDRESS()` heuristic as supplies).
- Unlisted ERC-4626 vaults, Uni V2 / Curve LP tokens, and other position ERC-20s that are not on a seed list still need extra candidates or a completed history scan.
- This release does not claim arbitrary-wallet completeness across all of DeFi.

---

## [2.5.0] - 2026-09-04

### Added

- **SQD-backed `getWalletPositions()` / `getWalletPositionsAcrossChains()`** — Portal Transfer discovery on supported chains, current-state valuation through the caller's provider, coverage status, and resumable `nextDiscoveryState`.

---

## [2.4.0] - 2026-07-23

### Added

- **Adapter-aware route enumeration** — reads the deployed adapter and trusted-token registries at one pinned block, quotes explicit adapter hops, and enumerates bounded acyclic route candidates instead of treating repeated `findBestPath()` calls as separate liquidity routes.
- **Canonical split safety** — rejects cyclic token paths, duplicate route identities, malformed legs, aggregate input mismatches, and known adapter/pair source overlap before calldata construction.
- **Gas-correct economics** — treats aggregator gas estimates as gas units, uses current fee data, converts native gas cost into output-token units, and applies `minSavingsBps` to net executable minimums.
- **Sender-aware joint validation** — requires balance and multicall allowance, executes the exact full batch through `eth_call`, runs `estimateGas` from the same sender, preserves revert reasons, and retries ranked portfolios only for candidate-specific simulation failures.
- **Preview and final-validation APIs** — adds `quoteSplitSwap()` for non-executable pre-approval discovery and `validateSplitSwap()` for immediate pre-send revalidation.
- **Execution metadata** — split results expose route/source identities, pinned quote block, gross/minimum/net economics, and validation evidence.
- **Opt-in fork harness** — adds `npm run test:split:fork`, which accepts only a loopback Anvil endpoint, verifies chain and pinned-block identity, snapshots local state, and restores it after the execution assertions. Its presence is not execution proof; the gate remains deferred until a successful run is reviewed.

### Changed

- **One coordinated release** — all split safety and genuine route-enumeration changes ship as 2.4.0; there is no interim 2.2.1 release.
- **Fail-closed executable preparation** — `splitSwap()` returns executable split calldata only when a valid `sender` and every structural, economic, freshness, allowance, call, and gas gate succeed. `auto` otherwise preserves the ordinary single-route fallback.
- **Chain capability gate** — executable split preparation requires `SPLIT_EXECUTION_ENABLED: true`; the configured Base, Arbitrum, and Optimism multicall deployments are enabled for 2.4.0.
- **Verified split-adapter allowlists** — split discovery queries only the handpicked adapters configured for each enabled chain, with default discovery budgets reduced to 40 calls on Arbitrum/Optimism and 48 on Base.
- **Deterministic fast split search** — queries direct routes first, expands through at most one of two prioritized bridge tokens only when necessary, evaluates reusable `50/50`, `60/40`, and `40/60` allocations with bounded concurrency, and caps default allocation re-quotes at 24.
- **Bounded automatic fallback** — high-level split search has a 10-second wall-clock budget independent of the 60-second quote validity window. `auto` returns the ordinary single route on timeout or solver failure; forced split reports an explicit `SPLIT_SEARCH_TIMEOUT`.
- **Best-effort forced previews** — `quoteSplitSwap(..., { routing: "split" })` can expose the highest-output structurally valid split even when its economics are not beneficial. Executable split preparation remains beneficial-only and fully validated.
- **Post-approval freshness** — integrations must call `quoteSplitSwap()`, approve when needed, call `splitSwap(..., { sender })` again after approval, then call `validateSplitSwap()` immediately before submission.
- **Actual-gas profitability** — a portfolio that looked beneficial during discovery is discarded if full-batch `estimateGas` makes it lose against the single route.

### Fixed

- Rejected the captured Arbitrum 2.2.0 failure shape for `0.947555 USDC -> WETH`: three `40/35/25` legs using the same cyclic `USDC -> WETH -> USDe -> WETH` route and adapter sequence can no longer produce multicall calldata.
- Prevented independent per-leg minimums from being presented as jointly executable without full-batch sender-aware validation. The captured `Insufficient amountOut` revert remains available in structured diagnostics.

### Known execution boundaries

- Base, Arbitrum, and Optimism split execution is enabled by release decision without making fork-validated or live-execution-proof claims.
- Read-only Arbitrum verification detected V1 bytecode, 15 on-chain adapters, six trusted tokens, and at least 12 distinct acyclic route candidates; it also detected one on-chain adapter missing from static configuration.
- The pinned Arbitrum fork execution and live-value canary were explicitly skipped for this release. Base and Optimism likewise do not have chain-specific fork/live evidence in this release.
- V1 integrator-aware and native-token split execution remain disabled.

---

## [2.2.0] — 2026-07-15

### Added

- **Inline split-swap orchestration** — every existing router factory now returns routers with `splitSwap()`, using `auto`, `split`, or `single` selection without changing `swap()`, `prepareSwap()`, or `executeSwap()`.
- **Split approval helpers** — added allowance and exact/unlimited approval methods that target the multicall router for split execution.
- **Verified multicall registry** — added deployed router addresses for Base, Arbitrum, and Optimism.
- **V2 compatibility adapter** — added cached `multicallVersion()` detection and `multiSwapWithIntegrator(..., bytes32 integratorId)` encoding so a future ABI-compatible deployment can be activated by replacing its configured address.

### Changed

- **Fee-correct split solving** — allocations remain gross for execution while path quotes use post-protocol-fee amounts, preventing double fee deduction.
- **Split quote metadata** — per-leg slippage minima, aggregate executable output, affiliate fee metadata, integrator attribution, savings, and the split approval target are returned together.
- **Safe fallback behavior** — `auto` uses the existing single-route flow when split is unavailable, native-token guarded, V1 lacks integrator support, or splitting is not beneficial; unexpected RPC and encoding failures remain visible.
- **Fallback quote reuse** — non-beneficial split decisions now reuse the solver's single-route path instead of issuing a redundant RPC quote.
- **Dependency remediation** — upgraded ethers to the 6.17 line so packaged installs resolve the fixed ws dependency chain.

### Known Limitations

- Split execution has quote, calldata, and deployed-address coverage, but a successful live or forked multicall execution proof is deferred.
- The configured Base, Arbitrum, and Optimism deployments are V1; integrator-aware V2 execution remains disabled until new addresses are deployed and validated.

---

## [2.1.0] — 2026-06-24

### Added

- **Dual CJS/ESM package build** — package exports now route `require` to `dist/cjs` and `import` to `dist/esm`; `sideEffects: false` added for bundlers.
- **EIP-6963 wallet discovery** — added `discoverInjectedProviders`, `getInjectedProviderByRdns`, `connectViaEip6963`, and `KNOWN_WALLET_RDNS`; `connectMetaMask` and `connectRabby` now prefer EIP-6963 with legacy injected fallback.
- **Instance-scoped fee configuration** — `createRouter()` and batch factories accept `protocolFeeBps` and `pairTypeFees` so server-side multi-tenant integrations can avoid global fee crosstalk.
- **Prepare/execute API split** — added `prepareSwap()` as the explicit calldata path and `executeSwap()` for signer-backed transaction execution while preserving legacy `swap()` behavior.
- **EIP-5792 helper module** — added calldata-to-wallet-call conversion, `wallet_getCapabilities`, and `wallet_sendCalls` helpers for batched wallet execution.
- **ERC-2612 permit helpers** — added permit typed-data helpers plus `swapNoSplitWithPermit` and swap-to-native permit calldata builders with deadline support.
- **Wallet execution planner** — added `prepareWalletSwap()` to choose between swap-only, ERC-2612 permit, EIP-5792 batched approval+swap, and exact approval fallback flows.
- **Explicit approval modes** — added exact/unlimited approval helper while preserving the legacy unlimited default when amount is omitted.
- **Viem and wagmi adapters** — added dependency-free calldata-to-transaction request helpers.
- **Security policy** — added `SECURITY.md` with reporting and integration-safety guidance.

### Changed

- **Docs** — README now documents CJS/ESM imports, EIP-6963, EIP-5792, permit, exact approval, instance-scoped fees, and `prepareSwap`/`executeSwap`.

### Deprecated

- Global fee setters remain available but are discouraged for multi-tenant server use; prefer per-router `protocolFeeBps` and `pairTypeFees`.

---

## [2.0.0] — 2026-06-09

### Added

- **Dual affiliate model** — `createRouter()` now accepts both `integratorId` (on-chain bytes32 attribution via integrator router ABIs) and `affiliate` (off-chain revenue share via `AffiliateConfig`). Both can coexist. `createAffiliateRouter()` retained as a convenience wrapper.
- **Wallet connectivity module** — Agent wallets (`createBurnerWallet`, `fromPrivateKey`, `fromMnemonic`) and browser/human wallets (`connectMetaMask`, `connectRabby`, `connectInjected`, `connectPrivy`, `connectWagmi`) with `./wallet` sub-entry point.
- **x402 RPC adapter** — `createX402Provider` for HTTP 402 pay-per-call RPC with EIP-3009 USDC signing. Supports QuickNode, thirdweb, EmpX-managed, and self-hosted endpoints.
- **Split routing** — `findBestSplitRouting` off-chain solver + `buildSplitMultiSwapCalldata` for `EmpsealMulticallRouter.multiSwap()` execution.
- **Pair-type fee resolver** (`enablePairTypeFees`, `resolveTieredFeeBps`, `classifyPair`, `isStableToken`, `DEFAULT_PAIR_TYPE_FEES`). Production-locked rates: V/V=28bps, V/S=15bps, S/S=9bps. Auto-classifies from `chainConfig.STABLE_TOKENS`.
- **Affiliate share tier presets** (`makeAffiliateConfig`, `classifyAffiliateTier`, `AFFILIATE_TIER_BPS`, `AFFILIATE_TIER_LABEL`, `AFFILIATE_TIER_ELIGIBILITY`). Named tiers: STANDARD (10%), VOLUME_COMMITTED (25%), STRATEGIC (50%).
- **Enhanced agent schemas** — 14 tool schemas + OpenAI/Claude/LangChain formatters. Three entry points: `.` (full SDK), `./wallet` (wallet only), `./agent` (schemas only).
- **Chain config consolidated into JSON** — Single `all_chains.json` with 14 chains, auto-resolved ABIs via `usesPLS` flag.
- **Improved TradeInfo** — New fields: `affiliateFee`, `totalFeeBps`, `integratorId` (when applicable).
- **Comprehensive test suite** — 379 tests across 5 test files: smoke (149, no RPC), pathfind (100, 3 chains), affiliate (38, dual model), split (15, solver + calldata), unit (77).
- **RPC fallback providers** — `createRouter()` now accepts ordered RPC URL arrays and builds an ethers `FallbackProvider` with `quorum: 1`.
- **Batch router factories** — added `createRouters()` for explicit multi-chain router creation and `getAllChainRouters()` for all supported chains.
- **Expanded agent schema coverage** — added `TOOL_SCHEMAS.createRouters` and `TOOL_SCHEMAS.getAllChainRouters` for multi-chain agent workflows.

### Changed

- **Language: TypeScript** — migrated from CommonJS JavaScript to TypeScript with `tsc` build step. CJS output maintained for backward compat.
- **Package name**: `empx-swap-sdk-beta` → `empx-swap-sdk`.
- **Build system**: `tsc` + `scripts/copy-assets.mjs` → `dist/`.
- **6 ABI variants exported**: `BASE_ROUTER_ABI`, `PLS_ROUTER_ABI`, `ETH_ROUTER_ABI`, `BASE_INTEGRATOR_ROUTER_ABI`, `PLS_INTEGRATOR_ROUTER_ABI`, `ETH_INTEGRATOR_ROUTER_ABI`, `ERC20_ABI`.
- **Fee system**: protocol fee management moved to `core/fees.ts` with `applyProtocolFee`, `calculateAffiliateAmount`, `affiliateAbsoluteBps`, `buildFeeBreakdown`.
- **EmpsealMulticallRouter.sol**: updated with full `IEmpsealRouter` interface (ETH + PLS swap variants) and `usesPLS` constructor flag for correct native swap dispatch per chain.
- **Batch validation** — `createRouters()` now rejects empty chain lists, duplicate chain IDs, and provider override keys outside the requested chain set.
- **README examples** — documented RPC fallback, batch router usage, all-chain router usage, and multi-chain agent guidance.

### Retained from v1.x

- `createAffiliateRouter()` — convenience wrapper for `createRouter()` with `integratorId`.
- All 6 ABI variants including integrator router ABIs.
- On-chain affiliate tracking via `_integratorId` (bytes32) in swap calldata.
- Affiliate chain overrides for PulseChain (369), Sonic (146), Base (8453), Monad (143).
- All 14 supported chains with full token registries.

---

## [1.0.2] (pre-merge, as empx-swap-sdk-beta)

Original multi-chain DEX router SDK with on-chain integrator tracking.
