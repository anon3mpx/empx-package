# empx-swap-sdk

TypeScript-native multi-chain DEX swap SDK for EVM chains. It finds swap paths,
builds transaction calldata, returns USD price quotes, supports affiliate routing,
and exposes schema-friendly helpers for AI agent workflows.

## Install

```sh
npm install empx-swap-sdk
```

## Package Entrypoints

```javascript
const sdk = require("empx-swap-sdk");
const wallet = require("empx-swap-sdk/wallet");
const agent = require("empx-swap-sdk/agent");
```

ESM imports are also supported:

```javascript
import { createRouter, CHAIN_IDS } from "empx-swap-sdk";
import { createBurnerWallet } from "empx-swap-sdk/wallet";
```

The package ships dual CommonJS and ESM output with TypeScript declarations.

## Quick Start

```javascript
const { createRouter, CHAIN_IDS, getProtocolFeeBps } = require("empx-swap-sdk");

const router = createRouter(CHAIN_IDS.ARBITRUM);

console.log(getProtocolFeeBps()); // "28"

const tradeInfo = await router.getTradeInfo(
  "1000000000000000000",
  "0xTokenIn",
  "0xTokenOut",
  3,
  200
);

const calldata = router.getSwapCalldata(tradeInfo, "0xRecipient");

// Give calldata to a wallet, backend signer, or transaction orchestration layer.
console.log(calldata);
```

## Core Flow

1. Create a router for one chain with `createRouter(chainId, provider?, config?)`.
2. Call `getTradeInfo()` to fetch a route, quote metadata, and slippage-adjusted output.
3. For ERC-20 input tokens, call `checkAllowance()` and build approval calldata if needed.
4. Build swap calldata with `getSwapCalldata()`, `getSwapFromNativeCalldata()`,
   `getSwapToNativeCalldata()`, `prepareSwap()`, or the legacy `swap()` alias.
5. Submit the returned `{ to, data, value }` through your own wallet or signer.

Quotes expire after 30 seconds. Check `tradeInfo.validUntil > Date.now()` before
building calldata, and refetch if the quote is stale.

## Wallet Positions

Wallet positions represent the tokens, lending deposits, liquidity positions,
vault shares, and other supported DeFi holdings associated with a wallet. The
SDK discovers relevant assets from wallet activity, reads their current
on-chain state through the supplied provider, and returns the positions its
adapters can classify.

```typescript
import {
  createJsonFileDiscoveryStore,
  getWalletPositions,
  getWalletPositionsAcrossChains,
} from "empx-swap-sdk/positions/sqd";

// Production callers persist discovery state keyed by chainId + walletAddress.
// The SDK does not own a database; this file store (or your Redis/Postgres)
// is what makes later calls incremental instead of repeating history.
const discoveryStore = createJsonFileDiscoveryStore("./wallet-discovery-state.json");

const ethereum = await getWalletPositions({
  provider,
  chainId: 1,
  walletAddress,
  discoveryStore,
});

console.log(ethereum.positions);

const refreshedEthereum = await getWalletPositions({
  provider,
  chainId: 1,
  walletAddress,
  discoveryStore,
});

// Optional: inject current balances from an indexer or extra token addresses.
// Known Morpho ERC-4626 vaults are already probed from a chain-scoped seed list.
const withExtras = await getWalletPositions({
  provider,
  chainId: 8453,
  walletAddress,
  extraCandidateAddresses: ["0x1D3b1Cd0a0f242d598834b3F2d126dC6bd774657"],
  adapterConcurrency: 2,
});

const portfolio = await getWalletPositionsAcrossChains({
  walletAddress,
  chains: [
    { chainId: 1, provider: ethereumProvider },
    { chainId: 8453, provider: baseProvider },
    { chainId: 42161, provider: arbitrumProvider },
  ],
});

console.log(portfolio.positions, portfolio.failures);
```

`getWalletPositions()` returns `positions`, discovered `candidates`, discovery
coverage, and `nextDiscoveryState`. Pass a `discoveryStore` (in-memory,
JSON file via `positions/sqd`, or your own) so the SDK loads the previous
watermark and saves the next one. Without a store, pass `previousDiscoveryState`
yourself. Coverage is reported as `complete`, `partial`, or `unavailable`.
Known ERC-4626 vault share tokens (including Base CSUSDC) are balance-checked
alongside SQD discoveries. Aave V3 supplies and debt are discovered from
ProtocolDataProvider `getUserReserveData`, independent of Transfer history.
Ethereum also seeds Uniswap V3, Morpho Blue markets, and Compound V3 Comets.
A SQD timeout reports `unavailable` coverage but still returns protocol-seeded
positions. Pass `extraCandidateTokens` or `extraCandidateAddresses` to add
indexer balances. Adapter concurrency defaults to `1` for public RPCs.

SQD serves finalized blocks only, which trail the chain tip by roughly 15
minutes. The blocks between the SQD finalized head and the RPC tip are read with
one bounded `eth_getLogs` scan (up to `maxTipBlocks`, default 20,000; `0`
disables it), so recent deposits appear immediately. Those tip blocks are
reported as `discovery.tipScannedThroughBlock` and never enter the persisted
watermark, which keeps stored state reorg-safe.

If a cold scan hits the discovery deadline, the blocks already streamed are
kept as a contiguous prefix of the saved watermark. Heavy wallets therefore
converge over a few calls instead of restarting every time. Tokens whose
current balance reads as zero are dropped from `nextDiscoveryState`
(`pruneZeroBalanceTokens`, default `true`); a later transfer or mint brings
them back through the next incremental scan. ERC-721 transfers are not treated
as fungible candidates. An unreadable Aave ProtocolDataProvider is reported as
a `PROTOCOL_DISCOVERY_FAILED` warning.

`getWalletPositionsAcrossChains()` returns the combined `positions`, individual
chain `results`, isolated `failures`, and an overall `complete` flag.

`positions/sqd` requires Node.js 22+. The core `empx-swap-sdk/positions` entry
point stays browser-compatible and does not load `@subsquid/evm-stream`.

These methods support Ethereum (`1`), Base (`8453`), Arbitrum
(`42161`), Polygon (`137`), Avalanche (`43114`), Sonic (`146`), Monad (`143`),
HyperEVM (`999`), and Berachain (`80094`).

## Supported Chains

| Chain | Chain ID | Native Token |
| --- | ---: | --- |
| PulseChain | 369 | PLS |
| BSC | 56 | BNB |
| Arbitrum | 42161 | ETH |
| Base | 8453 | ETH |
| Polygon | 137 | POL |
| Avalanche | 43114 | AVAX |
| Optimism | 10 | ETH |
| Monad | 143 | MON |
| Sonic | 146 | S |
| Sei | 1329 | SEI |
| Berachain | 80094 | BERA |
| Rootstock | 30 | RBTC |
| EthPOW | 10001 | ETHW |
| HyperEVM | 999 | HYPE |
| Robinhood Chain | 4663 | ETH |
| Elysium | 99901 | HYPE |
| Arc | 5042 | USDC (ERC-20 swaps only) |
| Cronos | 25 | CRO |

Arc has no wrapped native token, so its router swaps ERC-20 tokens only.
On Arc (`5042`), every native-token entry point (swaps, quotes, wrap and
unwrap) throws `INVALID_INPUT`. Use the USDC ERC-20 interface at
`0x3600000000000000000000000000000000000000` instead. Chains that cannot
swap their native token set `NATIVE_SWAPS_SUPPORTED: false`.

## API Reference

### createRouter(chainId, provider?, config?)

Returns a router instance bound to one chain.

```javascript
const { createRouter, CHAIN_IDS } = require("empx-swap-sdk");

const defaultRouter = createRouter(CHAIN_IDS.ARBITRUM);
const rpcRouter = createRouter(CHAIN_IDS.BASE, "https://mainnet.base.org");
const providerRouter = createRouter(CHAIN_IDS.POLYGON, ethersProvider);
const signerRouter = createRouter(CHAIN_IDS.BSC, ethersSigner);

const fallbackRouter = createRouter(CHAIN_IDS.ARBITRUM, [
  "https://arb-mainnet.g.alchemy.com/v2/YOUR_KEY",
  "https://arb1.arbitrum.io/rpc",
  "https://arbitrum.llamarpc.com",
]);
```

`provider` may be an RPC URL, an RPC URL array, an ethers provider, or an ethers
signer. RPC URL arrays use an ethers `FallbackProvider` with `quorum: 1`,
ordered priority, and a short stall timeout.

### createRouters(chainIds, config?)

Creates routers for an explicit chain list and returns a record keyed by chain ID.

```javascript
const { createRouters, CHAIN_IDS } = require("empx-swap-sdk");

const routers = createRouters([
  CHAIN_IDS.ARBITRUM,
  CHAIN_IDS.BASE,
  CHAIN_IDS.BSC,
]);

const routersWithProviders = createRouters([
  CHAIN_IDS.ARBITRUM,
  CHAIN_IDS.BASE,
], {
  providers: {
    [CHAIN_IDS.ARBITRUM]: [
      "https://arb-mainnet.g.alchemy.com/v2/YOUR_KEY",
      "https://arb1.arbitrum.io/rpc",
    ],
    [CHAIN_IDS.BASE]: "https://mainnet.base.org",
  },
});
```

Use `providers` for batch usage because RPC URLs are usually chain-specific.
Batch validation rejects empty chain lists, duplicate chain IDs, invalid chain IDs,
provider overrides outside the requested chain list, and empty RPC fallback arrays.

### getAllChainRouters(config?)

Convenience wrapper around `createRouters(getSupportedChainIds(), config)`.

```javascript
const { getAllChainRouters } = require("empx-swap-sdk");

const routers = getAllChainRouters();
```

Use `getAllChainRouters()` only when the workflow truly needs every supported
chain. Prefer `createRouters()` for known subsets.

### createAffiliateRouter(chainId, integratorId, provider?)

Creates a router that encodes the on-chain affiliate router ABI variant for every
swap calldata call.

```javascript
const { createAffiliateRouter, CHAIN_IDS } = require("empx-swap-sdk");

const router = createAffiliateRouter(
  CHAIN_IDS.BASE,
  "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
);
```

`integratorId` must be a `bytes32` hex string. Affiliate support is currently
available on PulseChain, Sonic, Base, and Monad.

To register as an integrator, contact EmpX with your protocol name and contact
details.

- Telegram: `t.me/EmpXEmpseal`
- X: `@EmpXio`

## Router Methods

### Path Finding

```javascript
const result = await router.findBestPath(
  "1000000000000000000",
  "0xTokenIn",
  "0xTokenOut",
  3
);
```

Use `router.chain.NATIVE_ADDRESS` for native input or output tokens. On chains with
`router.chain.NATIVE_SWAPS_SUPPORTED === false` (Arc), use ERC-20 tokens only.

### Trade Info

```javascript
const tradeInfo = await router.getTradeInfo(
  "1000000000000000000",
  "0xTokenIn",
  "0xTokenOut",
  3,
  200
);
```

`tradeInfo` includes `amountIn`, `amountOut`, `fee`, `amounts`, `path`,
`adapters`, `quoteId`, `validUntil`, and `sdkVersion`.

### Allowance and Approval

```javascript
const allowance = await router.checkAllowance(
  "0xTokenIn",
  "0xOwner",
  tradeInfo.amountIn
);

if (!allowance.approved) {
  const approval = router.getApprovalCalldata("0xTokenIn", tradeInfo.amountIn);
  console.log(approval);
}
```

`getApprovalCalldata(tokenAddress)` builds unlimited approval calldata.
`getApprovalCalldata(tokenAddress, amount)` builds exact-amount approval calldata.

### Swap Calldata

```javascript
const erc20ToErc20 = router.getSwapCalldata(tradeInfo, "0xRecipient");
const nativeToErc20 = router.getSwapFromNativeCalldata(tradeInfo, "0xRecipient");
const erc20ToNative = router.getSwapToNativeCalldata(tradeInfo, "0xRecipient");
```

`prepareSwap()` fetches trade info and selects the correct calldata builder.
`swap()` is retained as the legacy alias for the same calldata-only behavior:

```javascript
const { tradeInfo, calldata, swapType } = await router.prepareSwap(
  amountIn,
  tokenIn,
  tokenOut,
  "0xRecipient",
  3,
  200
);
```

`swapType` is one of `WrapNative`, `UnwrapNative`, `ERC20ToERC20`,
`NativeToERC20`, or `ERC20ToNative`.

If the router was created with a signer, `executeSwap()` sends the transaction
and waits for the receipt:

```javascript
const result = await router.executeSwap(amountIn, tokenIn, tokenOut, recipient);
console.log(result.hash);
```

### Wrap and Unwrap

```javascript
const wrap = router.getWrapCalldata({ amountIn: "1000000000000000000" });
const unwrap = router.getUnwrapCalldata({ amountIn: "1000000000000000000" });
```

### USD Quotes

```javascript
const price = await router.getTokenPriceUSD(router.chain.WRAPPED_NATIVE);

const quote = await router.getQuoteUSD(
  "0xTokenAddress",
  "5000000000000000000"
);

const prices = await router.getMultipleTokenPricesUSD([
  "0xTokenA",
  "0xTokenB",
  router.chain.WRAPPED_NATIVE,
]);
```

### Token Helpers

```javascript
const decimals = await router.getTokenDecimals("0xTokenAddress");
const symbol = await router.getTokenSymbol("0xTokenAddress");
```

### Affiliate Earnings

```javascript
const earning = await router.estimateAffiliateEarning(
  "0xTokenIn",
  "1000000000000000000"
);
```

## Chain Helpers

```javascript
const {
  CHAIN_IDS,
  CHAINS,
  getChainConfig,
  getAllChains,
  getSupportedChainIds,
} = require("empx-swap-sdk");

const chain = getChainConfig(CHAIN_IDS.ARBITRUM);
const chains = getAllChains();
const chainIds = getSupportedChainIds();
```

Each router also exposes `router.chain`, including `chainId`, `name`,
`ROUTER_ADDRESS`, `NATIVE_ADDRESS`, `WRAPPED_NATIVE`, `USD_STABLE`,
`STABLE_TOKENS`, and `TRUSTED_TOKENS`.

## AI Agent Integration

The SDK is designed for deterministic, schema-defined, side-effect-controlled
agent workflows. Agents should build calldata and return it to a signer unless
the application explicitly grants transaction authority.

Agents without an RPC account can pay per call instead: see
[x402 RPC Provider](#x402-rpc-provider).

### Standard Agent Swap Workflow

1. Call `router.getTradeInfo(...)`.
2. If the input token is an ERC-20, call `router.checkAllowance(...)`.
3. If approval is needed, call `router.getApprovalCalldata(...)` and return the
   approval calldata to the signer.
4. Check `tradeInfo.validUntil > Date.now()`.
5. Call `router.getSwapCalldata(...)` or `router.swap(...)`.
6. Return calldata to the wallet, user, or signer.

Recommended agent response shape:

```json
{
  "chainId": 42161,
  "swapType": "ERC20ToERC20",
  "tradeInfo": {
    "amountIn": "1000000000000000000",
    "amountOut": "960400000000000000",
    "fee": "28",
    "quoteId": "a3f2c1d4-...",
    "validUntil": 1712345678000,
    "sdkVersion": "2.8.0"
  },
  "calldata": {
    "to": "0x...",
    "data": "0x...",
    "value": "0"
  }
}
```

### Tool Schemas

```javascript
const {
  TOOL_SCHEMAS,
  getOpenAITools,
  getClaudeTools,
  getLangChainSchemas,
} = require("empx-swap-sdk");

const openAiTools = getOpenAITools();
const claudeTools = getClaudeTools();
const langChainSchemas = getLangChainSchemas();

console.log(TOOL_SCHEMAS.getTradeInfo);
console.log(TOOL_SCHEMAS.createRouters);
console.log(TOOL_SCHEMAS.getAllChainRouters);
```

Use `createRouters()` for agent workflows that inspect a known set of networks.
Use `getAllChainRouters()` only for broad discovery or full network scans.

## Wallet Helpers

```javascript
const { createRouter, CHAIN_IDS } = require("empx-swap-sdk");
const {
  createBurnerWallet,
  fromPrivateKey,
  fromMnemonic,
  readOnly,
  describeWallet,
  getNativeBalance,
} = require("empx-swap-sdk/wallet");

const wallet = createBurnerWallet({ rpcUrl: "https://arb1.arbitrum.io/rpc" });
const router = createRouter(CHAIN_IDS.ARBITRUM, wallet.signer);
```

Browser wallet helpers are also exported: `connectMetaMask`, `connectRabby`,
`connectInjected`, `connectPrivy`, and `connectWagmi`.

### EIP-6963 Wallet Discovery

```javascript
const {
  discoverInjectedProviders,
  connectViaEip6963,
  KNOWN_WALLET_RDNS,
} = require("empx-swap-sdk");

const wallets = await discoverInjectedProviders();
const rabby = await connectViaEip6963(KNOWN_WALLET_RDNS.RABBY);
```

`connectMetaMask()` and `connectRabby()` prefer EIP-6963 discovery and fall
back to legacy `window.ethereum` behavior.

### EIP-5792 Wallet Calls

```javascript
const {
  calldataToWalletCall,
  getWalletCapabilities,
  sendWalletCalls,
} = require("empx-swap-sdk");

const approval = router.getApprovalCalldataForAmount(tokenIn, {
  mode: "exact",
  amount: amountIn,
});
const prepared = await router.prepareSwap(amountIn, tokenIn, tokenOut, recipient);

await getWalletCapabilities(provider, wallet.address, "0xa4b1");
await sendWalletCalls(provider, {
  version: "2.0.0",
  chainId: "0xa4b1",
  from: wallet.address,
  calls: [
    calldataToWalletCall(approval),
    calldataToWalletCall(prepared.calldata),
  ],
});
```

### Polished Wallet Execution Planning

For wallet integrations, `prepareWalletSwap()` chooses the safest available
flow in this order: already-approved swap, ERC-2612 permit, EIP-5792 batched
exact approval + swap, then exact approval followed by swap.

```javascript
const {
  prepareWalletSwap,
  createRouter,
  CHAIN_IDS,
} = require("empx-swap-sdk");

const router = createRouter(CHAIN_IDS.ARBITRUM, rpcProvider);
const plan = await prepareWalletSwap({
  router,
  account: wallet.address,
  amountIn,
  tokenIn,
  tokenOut,
  recipient,
  preferPermit: true,
  permit: {
    signer,
    tokenName,
    tokenVersion: "1",
    nonce,
    deadline,
  },
  preferBatch: true,
  eip1193Provider: browserProvider,
});

if (plan.strategy === "permit") {
  await signer.sendTransaction(plan.swap);
} else if (plan.strategy === "batch") {
  await browserProvider.request({
    method: "wallet_sendCalls",
    params: [{
      version: "2.0.0",
      chainId: `0x${router.chain.chainId.toString(16)}`,
      from: wallet.address,
      calls: plan.walletCalls,
    }],
  });
} else if (plan.strategy === "approval-then-swap") {
  await signer.sendTransaction(plan.approval);
  await signer.sendTransaction(plan.swap);
} else {
  await signer.sendTransaction(plan.swap);
}
```

## x402 RPC Provider

`createX402Provider()` returns an ethers `JsonRpcProvider` that pays for each
RPC call in stablecoins using the [x402 protocol](https://github.com/coinbase/x402).
It replaces an RPC API key with a funded wallet, so an agent or bot can start
swapping with nothing but a key holding USDC. It is optional and changes only
where RPC reads go; swap routing, quotes and calldata are unchanged.

```javascript
const { Wallet } = require("ethers");
const {
  createRouter,
  CHAIN_IDS,
  createX402Provider,
  quicknodeX402Endpoint,
} = require("empx-swap-sdk");

const provider = createX402Provider({
  endpoint: quicknodeX402Endpoint(CHAIN_IDS.BASE), // https://x402.quicknode.com/base-mainnet
  chainId: CHAIN_IDS.BASE,
  paymentSigner: new Wallet(process.env.X402_PAYMENT_KEY), // holds USDC on Base
  paymentChainIds: [8453],        // chains the signer is funded on (default: Base)
  maxPaymentPerCallRaw: 10_000n,  // hard cap per call (default: 0.01 USDC)
  onPayment: ({ amount, settlement }) => console.log(amount, settlement?.transaction),
});

const router = createRouter(CHAIN_IDS.BASE, provider);
```

### What it does on each call

1. Sends the JSON-RPC request unpaid.
2. If the server answers `402`, reads the payment options from the
   `PAYMENT-REQUIRED` header (x402 v2) or the response body (v1).
3. Picks the cheapest supported option on a chain in `paymentChainIds` and
   refuses anything above `maxPaymentPerCallRaw`.
4. Signs an EIP-3009 `TransferWithAuthorization` for that amount (random nonce,
   short validity window) and retries once with `PAYMENT-SIGNATURE` (v2) or
   `X-PAYMENT` (v1).
5. Returns the RPC result and reports the settlement receipt to `onPayment`.
   A second `402` throws. It never pays twice for one call.

Responses other than `402` pass through untouched, so pointing it at a free
endpoint costs nothing.

### Who pays and what it costs

- The owner of `paymentSigner` pays, per RPC call. EmpX neither pays nor
  receives anything.
- `paymentSigner` must be a key held by software (backend, bot or agent).
  Every call needs a new signature, so a browser wallet would prompt on each one.
- QuickNode charges **$0.001 per call**, with 1M free calls per wallet per
  month. One swap makes several RPC calls. For steady production traffic, a
  normal API-key plan is far cheaper.

### Supported chains

**Chains you can swap on through QuickNode x402:**

| Chain | Chain ID | `quicknodeX402Endpoint()` | Status |
| --- | --- | --- | --- |
| Base | 8453 | `base-mainnet` | Supported |
| Arbitrum | 42161 | `arbitrum-mainnet` | Supported |
| Optimism | 10 | `optimism-mainnet` | Supported |
| BSC | 56 | `bsc-mainnet` | Supported |
| Polygon | 137 | `matic-mainnet` | Supported |
| Monad | 143 | `monad-mainnet` | Supported |
| Sonic | 146 | `sonic-mainnet` | Supported |
| Berachain | 80094 | `bera-mainnet` | Supported |
| Avalanche | 43114 | — | Offered by QuickNode (`avalanche-mainnet`); EVM path unverified, pass `endpoint` yourself |
| Sei | 1329 | — | Offered by QuickNode (`sei-pacific`); EVM path unverified, pass `endpoint` yourself |
| HyperEVM | 999 | — | Offered by QuickNode (`hype-mainnet`); EVM path unverified, pass `endpoint` yourself |
| PulseChain, Rootstock, ETHW | 369, 30, 10001 | — | Not offered by QuickNode x402 |

**Chains you can pay on** (`paymentChainIds`), independent of the chain you swap on:

| Payment chain | Chain ID | Token |
| --- | --- | --- |
| Base (default) | 8453 | USDC |
| Polygon | 137 | USDC |
| X Layer | 196 | USDG (untested) |
| Base Sepolia (testnet) | 84532 | USDC |
| Polygon Amoy (testnet) | 80002 | USDC |

Other x402 RPC providers work if they speak x402 v1/v2 with the `exact` EVM
scheme: pass their per-chain URL as `endpoint`.

### Supported and not supported

| Feature | Supported |
| --- | --- |
| x402 v1 and v2, `exact` scheme | Yes |
| EIP-3009 payments (USDC, USDG and other tokens that publish `extra.name`/`extra.version`) | Yes |
| QuickNode pay-per-request ($0.001 per call) | Yes |
| QuickNode credit drawdown (~$0.00001 per call, needs sign-in + JWT) | No |
| Circle Gateway nanopayments | No, skipped during selection |
| Permit2 / ERC-7710 payment methods | No, skipped during selection |
| Paying on Solana or other non-EVM chains | No |
| viem / wagmi transports | No, ethers only |
| Agent tool schemas (`TOOL_SCHEMAS`) | No. Tool inputs take RPC URLs, so an x402 provider must be built in code and passed to `createRouter()` |

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `endpoint` | required | x402 RPC URL for one chain |
| `paymentSigner` | required | ethers `Signer` that signs payments |
| `chainId` | none | Chain the endpoint serves. Set it: avoids paid `eth_chainId` probes |
| `paymentChainIds` | `[8453]` | Chains the signer is funded on, in preference order |
| `maxPaymentPerCallRaw` | `10_000n` | Per-call cap in atomic units (0.01 of a 6-decimal stablecoin) |
| `batchMaxCount` | `1` | JSON-RPC requests per HTTP request |
| `dryRun` | `false` | Throw with the option that would be paid, without signing |
| `onPayment` | none | Called after each paid call with amount, payer and settlement tx |

### Errors

Payment problems throw `EmpxError` with code `X402_PAYMENT_FAILED`
(`retryable: false`), including through router methods. `context` holds the
details. Common causes:

- `no supported payment option on chains [...]`: the server offers no EIP-3009
  option on your `paymentChainIds`.
- `cheapest option costs X but maxPaymentPerCallRaw is Y`: raise the cap or
  choose another endpoint.
- `payment was rejected: insufficient_funds`: fund the signer on the payment chain.
- `[dryRun] would pay ...`: expected when `dryRun: true`.

For testnet, pay on Base Sepolia with `paymentChainIds: [84532]`. QuickNode's
faucet at `https://x402.quicknode.com/drip` provides test USDC.

## Advanced Fees

```javascript
const {
  getProtocolFeeBps,
  setProtocolFeeBps,
  makeAffiliateConfig,
  classifyAffiliateTier,
  enablePairTypeFees,
  disablePairTypeFees,
} = require("empx-swap-sdk");
```

Protocol fee and affiliate helpers are exported for integrations that need
explicit fee reporting or tier classification. Pair-type fees are opt-in.

For server-side multi-tenant integrations, prefer instance-scoped config:

```javascript
const router = createRouter(CHAIN_IDS.ARBITRUM, provider, {
  protocolFeeBps: 28,
  pairTypeFees: {
    volatileVolatileBps: 28,
    volatileStableBps: 15,
    stableStableBps: 9,
  },
});
```

The global fee setters are retained for compatibility, but per-router config
avoids crosstalk between tenants.

## Permit and Approval Helpers

```javascript
const {
  buildPermitTypedData,
  splitPermitSignature,
} = require("empx-swap-sdk");

const typed = buildPermitTypedData({
  tokenName,
  tokenVersion: "1",
  chainId,
  verifyingContract: tokenIn,
  owner,
  spender: router.chain.ROUTER_ADDRESS,
  value: amountIn,
  nonce,
  deadline,
});

const signature = await signer.signTypedData(
  typed.domain,
  typed.types,
  typed.message
);
const permit = splitPermitSignature(signature, deadline);
const calldata = router.getSwapWithPermitCalldata(tradeInfo, recipient, permit);
```

For ordinary approvals, `getApprovalCalldata(token)` still builds unlimited
approval for compatibility. Agent integrations should prefer:

```javascript
const approval = router.getApprovalCalldataForAmount(tokenIn, {
  mode: "exact",
  amount: amountIn,
});
```

## Viem and Wagmi Adapters

```javascript
const { toViemTransaction } = require("empx-swap-sdk/adapters/viem");
const { toWagmiTransaction } = require("empx-swap-sdk/adapters/wagmi");

const prepared = await router.prepareSwap(amountIn, tokenIn, tokenOut, recipient);
const viemTx = toViemTransaction(prepared.calldata);
const wagmiTx = toWagmiTransaction(prepared.calldata);
```

## Split Routing (disabled)

Split routing is disabled in this SDK release. The split API is still present
so existing integrations compile, but it can no longer discover split routes or
produce split calldata:

| API | Behavior while disabled |
| --- | --- |
| `isSplitAvailable()` | Always returns `false`. |
| `splitSwap()` / `quoteSplitSwap()` with `routing: "auto"` (default) or `"single"` | Returns the ordinary single-route result, the same as `swap()`. |
| `splitSwap()` / `quoteSplitSwap()` with `routing: "split"` | Throws `SPLIT_UNAVAILABLE`. |
| `validateSplitSwap()`, `checkSplitAllowance()`, `getSplitApprovalCalldata()`, `getSplitApprovalCalldataForAmount()` | Throw (or reject with) `SPLIT_UNAVAILABLE`. |
| `findBestSplitRouting()`, `buildSplitMultiSwapCalldata()`, `buildSplitMultiSwapWithIntegratorCalldata()`, `buildSplitAggregateTradeInfo()`, `quoteSplitGasCosts()`, `compareSplitEconomics()`, `validateSplitExecution()` | Throw (or reject with) `SPLIT_UNAVAILABLE`. |

These APIs are deprecated. Use `swap()`, `prepareSwap()`, and `executeSwap()`
for all trades. A future split design may replace them.

## Full Example: Execute With ethers.js

This example is for wallet or backend signer integrations. Agent-only workflows
should return calldata instead of sending transactions directly.

```javascript
const { ethers } = require("ethers");
const { createRouter, CHAIN_IDS } = require("empx-swap-sdk");

const provider = new ethers.JsonRpcProvider("https://arb1.arbitrum.io/rpc");
const signer = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
const router = createRouter(CHAIN_IDS.ARBITRUM, provider);

async function executeSwap(tokenIn, tokenOut, amountIn, recipient) {
  const isNative = tokenIn === router.chain.NATIVE_ADDRESS;

  if (!isNative) {
    const allowance = await router.checkAllowance(tokenIn, signer.address, amountIn);
    if (!allowance.approved) {
      const approval = router.getApprovalCalldata(tokenIn, amountIn);
      const approveTx = await signer.sendTransaction(approval);
      await approveTx.wait();
    }
  }

  const { calldata } = await router.swap(
    amountIn,
    tokenIn,
    tokenOut,
    recipient,
    3,
    200
  );

  const swapTx = await signer.sendTransaction(calldata);
  return swapTx.wait();
}
```

## Structured Errors

All SDK errors use `EmpxError` with a machine-readable `code`, `retryable` flag,
and optional context.

```javascript
const { EmpxError } = require("empx-swap-sdk");

try {
  await router.getTradeInfo(amountIn, tokenIn, tokenOut);
} catch (err) {
  if (err instanceof EmpxError) {
    console.log(err.code);
    console.log(err.retryable);
    console.log(err.toJSON());
  }
}
```

| Code | Retryable | Meaning |
| --- | --- | --- |
| `INVALID_INPUT` | No | Missing or malformed parameter |
| `INVALID_ADDRESS` | No | Invalid EVM address |
| `INVALID_AMOUNT` | No | Zero or invalid integer amount |
| `SLIPPAGE_TOO_HIGH` | No | Slippage exceeds 1000 bps |
| `STEPS_OUT_OF_RANGE` | No | `maxSteps` must be 1 through 4 |
| `AMOUNT_TOO_SMALL` | No | Input too small after protocol fee |
| `NO_ROUTE_FOUND` | Yes | No route found, possibly transient RPC state |
| `QUOTE_EXPIRED` | Yes | Quote TTL elapsed and trade info must be refetched |
| `SPLIT_UNAVAILABLE` | No | Split routing is disabled in this release |
| `X402_PAYMENT_FAILED` | No | x402 RPC payment could not be made or was rejected (see [x402 RPC Provider](#x402-rpc-provider)) |

## Retry and Rate Limits

- Retry only errors with `retryable: true`.
- Use short exponential backoff such as 500 ms, 1 s, then 2 s.
- Cap retries to avoid loops.
- Use private or dedicated RPC endpoints for production agents.
- Prefer `getMultipleTokenPricesUSD()` over calling `getTokenPriceUSD()` in a loop.

## Testing

```sh
npm test               # Smoke test, no RPC
npm run test:fast      # Smoke + unit tests, no RPC
npm run test:unit      # Unit tests only
npm run test:pathfind  # Pathfinding and quotes across selected chains
npm run test:affiliate # Affiliate model tests
npm run test:split     # Dormant split implementation, manual only
npm run test:all       # Full suite, requires RPC access
```

## License

MIT © 2026 [EMPX](https://empx.io). See [LICENSE](LICENSE).
