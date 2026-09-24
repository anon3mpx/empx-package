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

Use `router.chain.NATIVE_ADDRESS` for native input or output tokens.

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
    "sdkVersion": "2.6.0"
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

```javascript
const {
  createRouter,
  CHAIN_IDS,
  createX402Provider,
  PRESET_X402_ENDPOINTS,
} = require("empx-swap-sdk");

const provider = createX402Provider({
  endpoint: PRESET_X402_ENDPOINTS.QUICKNODE,
  paymentSigner,
});

const router = createRouter(CHAIN_IDS.BASE, provider);
```

Use x402 when your RPC provider requires signed payment headers.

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

## Split Routing

Split routing is additive to every existing router object; there is no separate
factory or router type. The ordinary `swap()`, `prepareSwap()`, and
`executeSwap()` methods are unchanged.

`quoteSplitSwap()` is preview-only. It can show distinct route candidates and
economics before approval, but it never returns calldata and never claims that
the routes have been jointly executable from a wallet.

```javascript
const { createRouter, CHAIN_IDS } = require("empx-swap-sdk");

const router = createRouter(CHAIN_IDS.ARBITRUM, provider);
const preview = await router.quoteSplitSwap(
  amountIn,
  tokenIn,
  tokenOut,
  recipient,
  {
    routing: "auto",
    maxSteps: 3,
    slippageBps: 200,
    maxSplits: 3,
    minSavingsBps: 10,
    splitSearchTimeoutMs: 10_000,
  }
);

console.log(preview.routing);          // "split" or "single"
console.log(preview.executable);       // false
console.log(preview.validationStatus); // "not_validated"
console.log(preview.splits);           // routeId/sourceIds when split
```

This preview can return `"split"` for Base, Arbitrum, and Optimism, whose
multicall deployments are enabled in the SDK registry. Other chains use the
ordinary single-route result.

| `routing` | Behavior |
| --- | --- |
| `"auto"` | Returns an executable split only after every safety, economic, sender, allowance, freshness, full-call, and gas-estimation gate succeeds. Otherwise it returns the existing single route. This is the default. |
| `"split"` | `quoteSplitSwap()` returns the best structurally valid split preview and exposes whether it is beneficial. Executable `splitSwap()` still requires a beneficial, fully validated split and throws instead of falling back. |
| `"single"` | Calls the existing `router.swap()` flow unchanged. |

`splitSearchTimeoutMs` controls split discovery only and defaults to 10 seconds.
It does not change the 60-second quote validity window. When the search budget
expires, `auto` returns the ordinary single route; forced split reports
`SPLIT_UNAVAILABLE` with `reason: "SPLIT_SEARCH_TIMEOUT"`.

### Approval-safe execution sequence

Never prepare split calldata, wait for an approval transaction, and then reuse
the pre-approval calldata. Current multicall contracts do not carry an on-chain
deadline, so applications must reprepare after approval and revalidate
immediately before submission.

```javascript
// 1. Preview only. This does not return executable calldata.
const preview = await router.quoteSplitSwap(
  amountIn,
  tokenIn,
  tokenOut,
  recipient,
  { routing: "auto", slippageBps: 200 }
);

// 2. If the preview found a split, approve the multicall target first.
if (preview.routing === "split") {
  const allowance = await router.checkSplitAllowance(
    tokenIn,
    signer.address,
    amountIn
  );
  if (!allowance.approved) {
    const approval = router.getSplitApprovalCalldataForAmount(tokenIn, {
      mode: "exact",
      amount: amountIn,
    });
    await (await signer.sendTransaction(approval)).wait();
  }
}

// 3. Re-enumerate and prepare from post-approval state. A sender is mandatory
// for executable split output.
let prepared = await router.splitSwap(
  amountIn,
  tokenIn,
  tokenOut,
  recipient,
  { routing: "auto", slippageBps: 200, sender: signer.address }
);

if (prepared.routing === "split") {
  // 4. Repeat full-batch call and gas validation immediately before sending.
  await router.validateSplitSwap(prepared, signer.address);
  const receipt = await (await signer.sendTransaction(prepared.calldata)).wait();
  console.log(receipt.hash);
} else {
  // Auto fallback uses the ordinary router and therefore its ordinary spender.
  const allowance = await router.checkAllowance(tokenIn, signer.address, amountIn);
  if (!allowance.approved) {
    const approval = router.getApprovalCalldataForAmount(tokenIn, {
      mode: "exact",
      amount: amountIn,
    });
    await (await signer.sendTransaction(approval)).wait();

    // Reprepare after the ordinary approval as well.
    prepared = {
      ...(await router.swap(amountIn, tokenIn, tokenOut, recipient, 3, 200)),
      routing: "single",
    };
  }
  const receipt = await (await signer.sendTransaction(prepared.calldata)).wait();
  console.log(receipt.hash);
}
```

Calling executable `splitSwap()` without `sender` is intentionally fail-closed:
on an enabled chain, `auto` returns the ordinary single route and forced
`split` throws `SPLIT_VALIDATION_REQUIRED`. Agent and calldata-only integrations
may return a validated prepared result to their wallet layer, but the wallet
layer must call `validateSplitSwap()` again immediately before submission.

Batch factories need no special handling:

```javascript
const routers = createRouters([CHAIN_IDS.BASE, CHAIN_IDS.ARBITRUM], {
  defaultProvider: provider,
});
const prepared = await routers[CHAIN_IDS.ARBITRUM].splitSwap(
  amountIn,
  tokenIn,
  tokenOut,
  recipient,
  { routing: "auto", sender: signer.address }
);
```

Enabled multicall deployments:

| Chain | Chain ID | Multicall router |
| --- | ---: | --- |
| Base | 8453 | `0x6B2e4876f4d0D0fb437Ce52c4B67ecde2bAC80ee` |
| Arbitrum | 42161 | `0xFCc2Dd827E5E398a3288f31f7fF2e4124199001a` |
| Optimism | 10 | `0xe5E108A8ADF9cB5fb1CF1642C2E1E1980CA1A2BC` |

`isSplitAvailable()` reports whether the selected chain has a configured
multicall deployment. The enabled deployments use V1 for standard
ERC-20-to-ERC-20 `multiSwap(...)`. Native-input and native-output splits remain
unsupported and use the ordinary single route in `auto` mode.

`createAffiliateRouter()` and `createRouter(..., { integratorId })` also expose
`splitSwap()`. On a V1 multicall router, `auto` returns the existing
integrator-aware single route because V1 cannot carry `integratorId`. A future
V2 address must pass the same chain-specific execution gates and implement both
exact signatures:

```solidity
function multicallVersion() external pure returns (uint256); // returns 2
function multiSwapWithIntegrator(MulticallLeg[] calldata legs, bytes32 integratorId) external payable;
```

The SDK detects V2 per provider/address, uses the integrator-aware batch entry
point automatically, propagates RPC detection failures, and rejects unknown
versions. Advanced consumers can still import `findBestSplitRouting()`,
`buildSplitMultiSwapCalldata()`, and
`buildSplitMultiSwapWithIntegratorCalldata()` directly.

### Route identity and shared liquidity

A split leg is identified by its complete normalized token path and adapter
sequence. Repeating `findBestPath()` at smaller amounts is not route
enumeration. Adapter addresses may also hide internal pool selection, so
different adapters are not automatically claimed as different pools. The SDK
rejects token cycles, duplicate route IDs, and known source overlap, then relies
on sender-aware full-batch simulation to catch hidden shared-liquidity effects.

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
| `SPLIT_UNAVAILABLE` | No | Forced split is not deployed or compatible for this request |
| `SPLIT_NOT_BENEFICIAL` | No | No candidate met the forced split savings threshold |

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
npm run test:split     # Split routing tests
npm run test:all       # Full suite, requires RPC access
```

## License

MIT
