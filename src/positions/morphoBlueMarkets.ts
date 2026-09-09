// ─── Morpho Blue market registry (singleton contract + known market IDs) ────────
//
// Morpho Blue is a SINGLE immutable contract per chain holding every
// isolated lending market's state — `position(marketId, user)` is a direct
// mapping getter, no tokenization at all (unlike MetaMorpho vaults, which
// ARE ERC-4626 and already auto-covered by erc4626Adapter.ts with zero seed
// list). `marketId = keccak256(abi.encode(MarketParams))` where MarketParams
// = (loanToken, collateralToken, oracle, irm, lltv) — fully determined by a
// market's own parameters, so there's no way to enumerate "every market a
// wallet has touched" without either a seed list of known markets or a log
// indexer (market creation + supply/borrow events). This seed list is the
// same shape of problem as the CL position-manager list: seed the markets
// that actually carry TVL, document the rest as an honest gap.
//
// Verified 2026-07-03: morphoAddress + every marketId here is sourced from
// Morpho's own official GraphQL API (blue-api.morpho.org), cross-checked
// on-chain (`idToMarketParams(marketId)` returns real, live token/oracle/irm
// addresses matching the API's reported loanAsset/collateralAsset) — never
// guessed from memory.
//
// NOTE — this file/adapter also covers same-interface FORKS, not just
// Morpho Labs' own deployments: Lista Lending ("Moolah", BSC) reuses the
// byte-identical idToMarketParams()/market()/position() ABI (confirmed via
// DefiLlama's own lista-lending TVL adapter source), so it's seeded here
// rather than duplicating a whole separate module.

export interface MorphoBlueMarketEntry {
  /** Display label, e.g. "USDC/cbBTC". */
  label: string;
  /** keccak256(abi.encode(MarketParams)) — Morpho's own market identifier. */
  marketId: string;
}

export interface MorphoBlueChainConfig {
  /** The singleton Morpho Blue contract address for this chain. */
  morphoAddress: string;
  markets: MorphoBlueMarketEntry[];
}

export const MORPHO_BLUE_CONFIG: Record<number, MorphoBlueChainConfig> = {
  1: {
    // Ethereum — Morpho Blue singleton is the same CREATE2 address as Base.
    // Top markets by supplyAssetsUsd from Morpho's official GraphQL API
    // (api.morpho.org) on 2026-09-05. Long-tail markets remain an honest gap.
    morphoAddress: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
    markets: [
      { label: "USDC/PAXG", marketId: "0x8eaf7b29f02ba8d8c1d7aeb587403dcb16e2e943e4e2f5f94b0963c2386406c9" },
      { label: "USDC/sdeUSD", marketId: "0x0f9563442d64ab3bd3bcb27058db0b0d4046a4c46f0acd811dacae9551d2b129" },
      { label: "USR/BONDUSD", marketId: "0x1dca6989b0d2b0a546530b3a739e91402eee2e1536a2d3ded4f5ce589a9cd1c2" },
      { label: "USDC/cbBTC", marketId: "0x64d65c9a2d91c36d56fbc42d69e979335320169b3df63bf92789e2c8883fcc64" },
      { label: "USDC/wstUSR", marketId: "0xd9e34b1eed46d123ac1b69b224de1881dbc88798bc7b70f504920f62f58f28cc" },
      { label: "USDC/WBTC", marketId: "0x3a85e619751152991742810df6ec69ce473daef99e28a64ab2340d7b7ccfee49" },
      { label: "PYUSD/kBTC", marketId: "0xe51f9aaad25d0e755429cf77076b3c2d37cb1228ed81f8a5482f2102c220eef5" },
      { label: "RLUSD/kBTC", marketId: "0x15bb2a6af0c909eed19fb1f2ceeead34ecbdcba626de752c6b09389ee14eec32" },
    ],
  },
  8453: {
    // Base — by far the largest Morpho Blue deployment on any EmpX chain
    // ($2.83B raw-market TVL per DefiLlama, 2026-07-03). Top markets by
    // supply, verified via Morpho's own API + on-chain idToMarketParams().
    morphoAddress: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
    markets: [
      { label: "USDC/cbBTC", marketId: "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836" },
      { label: "USDC/USDe", marketId: "0x54cf9be57fdfa6457a660991907434ff9d295c465a603a50126ff647d50b7354" },
      { label: "USDC/WETH", marketId: "0x8793cf302b8ffd655ab97bd1c695dbd967807e8367a65cb2f4edaf1380ba1bda" },
      { label: "USDC/cbXRP", marketId: "0xd4a903dc6d949519060c7707f9604fdc9772c046e05c2e3a8fce0bd7196e4109" },
    ],
  },
  42161: {
    // Arbitrum — top market alone (USDC/K) is $1.82B in supply.
    morphoAddress: "0x6c247b1F6182318877311737BaC0844bAa518F5e",
    markets: [
      { label: "USDC/K", marketId: "0xfdb8221edcae73f73485d55c30e706906114bc2ff4634870c5c57e8fb83eae6a" },
      { label: "USDC/xUSD", marketId: "0x9e90aec7d768403dacc9dd0d8320307fda3f980eed4df43e3e52168a1c667709" },
      { label: "USDC/GVLT", marketId: "0x5dd281933e74e576825deda2f28764f1ad3818faa485cbefc808bef0fc1518e5" },
      { label: "USDC/wstETH", marketId: "0x33e0c8ab132390822b07e5dc95033cf250c963153320b7ffca73220664da2ea0" },
    ],
  },
  999: {
    // HyperEVM — 2nd-biggest deployment overall. Token 0x5555...5555 is the
    // native WHYPE placeholder address (same convention seen across Felix's
    // CollateralRegistry branches on this chain).
    morphoAddress: "0x68e37dE8d93d3496ae143F2E900490f6280C57cD",
    markets: [
      { label: "WHYPE/kHYPE", marketId: "0x64e7db7f042812d4335947a7cdf6af1093d29478aff5f1ccd93cc67f8aadfddc" },
      { label: "USDC/WHYPE", marketId: "0xd7d38220652d19c87099c3b23de9a70a1893620a050c635d1a94bd947c9c59a8" },
      { label: "USDC/kHYPE", marketId: "0xe7aa046832007a975d4619260d221229e99cc27da2e6ef162881202b4cd2349b" },
    ],
  },
  143: {
    // Monad
    morphoAddress: "0xD5D960E8C380B724a48AC59E2DfF1b2CB4a1eAee",
    markets: [
      { label: "WETH/wstETH", marketId: "0x8bdb7d2c5024d349772884afb3c5c409bc8de58ed63d79618bf48fb57b595060" },
      { label: "USDC/aHYPER", marketId: "0x9e8441e7af65860feac831ebc117473e3033321abf528ebc8fbde1eeaaa3a626" },
      { label: "USD1/wsrUSD", marketId: "0x300a4c4ff6e1a37313d5bf746988781422b38d5ce87c3a9ab13b2849e9a94098" },
    ],
  },
  10: {
    // Optimism — smallest deployment seeded here; only one market clears a
    // meaningful TVL bar ($3.2M), the rest are sub-$110k long-tail.
    morphoAddress: "0xce95AfbB8EA029495c66020883F87aaE8864AF92",
    markets: [
      { label: "USDC/WBTC", marketId: "0x8e77af0efaf4a3d59f37126c77f6f0ee7b56bcb1363c0986b8f6087b93ba833e" },
    ],
  },
  137: {
    // Polygon
    morphoAddress: "0x1bF0c2541F820E775182832f06c0B7Fc27A25f67",
    markets: [
      { label: "USDC/WBTC", marketId: "0x1cfe584af3db05c7f39d60e458a87a8b2f6b5d8c6125631984ec489f1d13553b" },
      { label: "USDT0/MaticX", marketId: "0x41e537c46cc0e2f82aa69107cd72573f585602d8c33c9b440e08eaba5e8fded1" },
    ],
  },
  56: {
    // BSC — Lista Lending ("Moolah"), a Morpho-Blue-interface fork. Market
    // IDs sourced from Lista's own official API (api.lista.org/api/moolah/
    // borrow/marketList), ranked by on-chain totalSupplyAssets, cross-checked
    // via idToMarketParams() (collateralToken for the slisBNB markets matches
    // Lista's own liquid-staking token address exactly, per DefiLlama's
    // synclub-staked-bnb adapter). NOT independently live-wallet-tested
    // (BSC's public RPCs uniformly rate-limit/reject eth_getLogs today,
    // blocking the "find a real position via events" step) — but the exact
    // same code path (idToMarketParams/market/position decode) is already
    // proven correct end-to-end against real positions on 6 other chains,
    // so this is a data-sourcing gap, not a code-correctness one.
    morphoAddress: "0x8F73b65B4caAf64FBA2aF91cC5D4a2A1318E5D8C",
    markets: [
      { label: "slisBNB/lisUSD", marketId: "0x7fe248d8459a88e50e8582c71219edbce1079437e58190aeab41ac503694f0a5" },
      { label: "sUSDe/USD1", marketId: "0x212d0a36fccb86ff79994d6094271c21149c6a65e97e5ed797429ee56f44ce64" },
      { label: "slisBNB/U", marketId: "0x896579c1926092cc9daee46137dd94ee10a7c56331cf0521bdc5af93aca85d17" },
      { label: "BTCB/USD1", marketId: "0x8de2e1f3e3935024a2667d8203983bdff70a1aee0c91665760e02c257d53032f" },
    ],
  },

  146: {
    // Sonic. Market IDs discovered via a direct CreateMarket() event log
    // scan against the singleton (rpc.soniclabs.com supports eth_getLogs
    // fine, unlike several other chains this session) — cross-checked via
    // idToMarketParams() + on-chain symbol() for every token, 2026-07-04.
    // 3 markets with loanToken/collateralToken == 0x0 (idle/placeholder
    // markets, no real borrow side) excluded.
    morphoAddress: "0xd6c916eB7542D0Ad3f18AEd0FCBD50C582cfa95f",
    markets: [
      { label: "aSonUSDC/wS #1", marketId: "0xe55f0a338fda76918dfdb9c510410fb5057c9777a430f40eb56eaa7e8ea36fbe" },
      { label: "aSonUSDC/wS #2", marketId: "0x3dd95ac7290849f602bc09bb7ac45b614bb18a328ef24bad0aef1f7650986a7a" },
      { label: "USDC/PT-aSonUSDC-14AUG2025", marketId: "0xa00a44710817d0ef1a421e4501d7fd7f13b37b7d552809f20e635d8d6cd34448" },
      { label: "USDC/aSonUSDC", marketId: "0x1f8ae48c94b1fb7a9062061591bcd9932bd4f904da6d2ae07f8c41b63b78686e" },
      { label: "USDC/wAmpedLP #1", marketId: "0x38ecb55beb95810d45a3dd4d397114bf6e93c00fedeb87321bd023b42aea2170" },
      { label: "USDC/wAmpedLP #2", marketId: "0x64e67ce491cfee3ec5f25342c4cd2ab642eb0688797da6dfedfb977aab6ca902" },
      { label: "USDC/wAmpedLP #3", marketId: "0xf9e84f426017675fc1bdbedd9c5cd180aacc79d003c8e61b34e3b4f406fe3259" },
      { label: "USDC/AmpedMVP-01 #1", marketId: "0x270111e06255b267a8e76873c60727a67020cdaa34119dbb550b7ce79686135a" },
      { label: "USDC/AmpedMVP-01 #2", marketId: "0x2211719616addecaedacabb16d104cf668d3fc23ee70edda3d00a57f3bb5d71b" },
    ],
  },
  1329: {
    // Sei. Confirmed genuine Morpho Blue deployment (same 31,166-byte
    // singleton bytecode as every other chain here), resolving the earlier
    // "Morpho's API rejects Sei" gap. Market IDs sourced from DefiLlama's OWN
    // morpho-blue adapter source — Sei's own RPCs don't support reliable
    // eth_getLogs either (DefiLlama had to hardcode these same IDs rather
    // than log-scan, `onlyUseExistingCache: true`), so this is the only
    // available discovery route; each ID cross-checked via idToMarketParams()
    // + on-chain symbol(), 2026-07-04. 2 markets excluded as obvious test
    // markets ("fakeUSDC3"/"fakeBTC" token symbols).
    morphoAddress: "0xc9cDAc20FCeAAF616f7EB0bb6Cd2c69dcfa9094c",
    markets: [
      { label: "PYUSD0/USDY", marketId: "0x583da8629bb612169bb4d5753d94d66bffa4390b4f16833a210b75944172f811" },
      { label: "PYUSD0/wsrUSD", marketId: "0xbb3ef4b802087585438dc6ee178e295f404d133996880db5e23405d1d73f1d27" },
      { label: "PYUSD0/sfrxUSD", marketId: "0xc56578519e8fb30628d3b8d459193017e776ce8477c0bbf0f2c8de82bd8dccc9" },
      { label: "PYUSD0/WBTC", marketId: "0xd2fa0b94b6f04615c9472bb25bcb755f5ad5a8f4c17fc04837a31046f0ba5c60" },
      { label: "PYUSD0/WETH", marketId: "0x7d754479f40d06180fa1ee66ce1bf0cd97fc156c8f8458e27a18a95b9d1ad46a" },
      { label: "USDC/wsrUSD", marketId: "0xd8a344e69e7a2adfb31f5e148f99f231e7738019125aef993a760f680f38795b" },
      { label: "USDC/fastUSD", marketId: "0xf0a664c8c553278fccbb9bf7a0b6ff79984e1a3fbd28e6e13870c96ceb9befbf" },
    ],
  },

  // ── Honest gaps (NOT populated — do not guess-fill) ──────────────────────
  // - Every chain here only has a subset of markets seeded — Morpho Blue has
  //   permissionless market creation, so there is always a long tail of
  //   smaller/newer markets not covered. Base in particular has many more
  //   markets beyond the top 4 (including several near-duplicate "HERMES"
  //   markets seen in the API results, each ~$27M).
};

/** Returns the configured Morpho Blue setup for a chain, or `null` if none
 *  is set up yet (the adapter treats this as "no Morpho Blue positions
 *  scanned on this chain", not an error). */
export function getMorphoBlueConfig(chainId: number): MorphoBlueChainConfig | null {
  return MORPHO_BLUE_CONFIG[chainId] ?? null;
}
