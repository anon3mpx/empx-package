# empx-swap-sdk — Changelog

All notable changes to this SDK are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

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
