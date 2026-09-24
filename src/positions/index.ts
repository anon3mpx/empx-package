// ─── empx-swap-sdk/positions — public entry point ───────────────────────────────
//
// WIRING (additive — add to src/index.ts if you want these at the package
// root; not required, this subpath already works standalone):
//
//   export {
//     discoverPositions,
//     detectErc4626Positions,
//     detectAaveAtokenPositions,
//     detectUniV2LpPositions,
//     detectCurvePositions,
//     detectUniV3Positions,
//     getClPositionManagers,
//   } from "./positions/index.js";
//   export type {
//     DetectedPosition, FungiblePosition, NftPosition, UnderlyingAmount, CandidateToken,
//   } from "./positions/types.js";
//
// Or import directly from "empx-swap-sdk/positions" (declared in package.json
// `exports`, mirroring the "./wallet" and "./agent" subpaths).

export { discoverPositions } from "./discoverPositions.js";
export type { DiscoverPositionsOptions } from "./discoverPositions.js";

export { detectErc4626Positions } from "./erc4626Adapter.js";
export {
  BASE_CSUSDC_VAULT,
  ERC4626_VAULTS,
  getErc4626VaultAddresses,
  getErc4626Vaults,
} from "./erc4626Vaults.js";
export type { Erc4626VaultEntry } from "./erc4626Vaults.js";
export { detectAaveAtokenPositions } from "./aaveAdapter.js";
export { discoverAaveV3UserTokens } from "./aaveV3Discovery.js";
export type { DiscoverAaveV3UserTokensOptions } from "./aaveV3Discovery.js";
export { getAaveV3Pool, AAVE_V3_POOLS } from "./aaveV3Pools.js";
export type { AaveV3ChainConfig } from "./aaveV3Pools.js";
export { detectCompoundV2Positions } from "./compoundV2Adapter.js";
export { detectUniV2LpPositions } from "./uniV2LpAdapter.js";
export { detectCurvePositions } from "./curveAdapter.js";
export {
  detectClPositions,
  detectUniV3Positions,
  detectSlipstreamPositions,
  detectAlgebraPositions,
  detectRamsesV3Positions,
  detectAlgebraIntegralPositions,
} from "./uniV3PositionAdapter.js";
export type { DetectClOptions } from "./uniV3PositionAdapter.js";

export { getClPositionManagers, CL_POSITION_MANAGERS } from "./clPositionManagers.js";
export type { ClPositionManagerEntry } from "./clPositionManagers.js";

export { detectLiquityPositions } from "./liquityAdapter.js";
export type { DetectLiquityOptions } from "./liquityAdapter.js";
export { getLiquityRegistries, LIQUITY_REGISTRIES } from "./liquityRegistries.js";
export type { LiquityRegistryEntry } from "./liquityRegistries.js";

export { detectMorphoBluePositions } from "./morphoBlueAdapter.js";
export type { DetectMorphoBlueOptions } from "./morphoBlueAdapter.js";
export { getMorphoBlueConfig, MORPHO_BLUE_CONFIG } from "./morphoBlueMarkets.js";
export type { MorphoBlueMarketEntry, MorphoBlueChainConfig } from "./morphoBlueMarkets.js";

export { detectCompoundV3Positions } from "./compoundV3Adapter.js";
export type { DetectCompoundV3Options } from "./compoundV3Adapter.js";
export { getCompoundV3Markets, COMPOUND_V3_MARKETS } from "./compoundV3Markets.js";
export type { CompoundV3MarketEntry } from "./compoundV3Markets.js";

export { detectCdpVaultPositions } from "./cdpVaultAdapter.js";
export type { DetectCdpVaultOptions } from "./cdpVaultAdapter.js";
export { getCdpVaultConfig, CDP_VAULT_CONFIG } from "./cdpVaultConfig.js";
export type { CdpVaultChainConfig } from "./cdpVaultConfig.js";

export { detectLiquityV1Positions } from "./liquityV1Adapter.js";
export type { DetectLiquityV1Options } from "./liquityV1Adapter.js";
export { getLiquityV1Config, LIQUITY_V1_CONFIG } from "./liquityV1Config.js";
export type { LiquityV1ChainConfig } from "./liquityV1Config.js";

export { detectBalancerPositions } from "./balancerAdapter.js";
export type { DetectBalancerOptions } from "./balancerAdapter.js";
export { getBalancerConfig, BALANCER_CONFIG } from "./balancerConfig.js";
export type { BalancerVaultConfig } from "./balancerConfig.js";

export { detectSovrynLoanTokenPositions } from "./sovrynLoanTokenAdapter.js";
export type { DetectSovrynLoanTokenOptions } from "./sovrynLoanTokenAdapter.js";

export { detectLayerBankPositions } from "./layerBankAdapter.js";
export type { DetectLayerBankOptions } from "./layerBankAdapter.js";

export { detectSovrynDexPositions } from "./sovrynDexAdapter.js";
export type { DetectSovrynDexOptions } from "./sovrynDexAdapter.js";

export { discoverWalletTokens } from "./walletTokenDiscovery.js";
export type { DiscoverWalletTokensOptions } from "./walletTokenDiscovery.js";

export {
  getIncrementalFromBlock,
  isAnchoredAtHistoryStart,
  mergeDiscoveryState,
  normalizeDiscoveryState,
  pruneZeroBalanceAddresses,
} from "./discovery/state.js";
export type { DiscoveryStateUpdate } from "./discovery/state.js";
export { DEFAULT_MAX_TIP_BLOCKS, withRpcTipCoverage } from "./discovery/tipCoverage.js";
export type { RpcTipCoverageOptions } from "./discovery/tipCoverage.js";
export {
  createMemoryDiscoveryStore,
  discoveryStateKey,
} from "./discovery/store.js";
export type { WalletDiscoveryStore } from "./discovery/store.js";
export {
  assertProviderChain,
  resolveCandidateBalances,
} from "./discovery/resolveBalances.js";
export type {
  ResolveCandidateBalancesOptions,
  ResolveCandidateBalancesResult,
} from "./discovery/resolveBalances.js";
export { RpcTransferDiscoverySource, TRANSFER_TOPIC } from "./discovery/rpcTransferSource.js";
export type { RpcTransferDiscoveryOptions } from "./discovery/rpcTransferSource.js";
export { discoverWalletTokensDetailed } from "./discovery/discoverWalletTokensDetailed.js";
export type {
  DiscoverWalletTokensDetailedOptions,
  DiscoverWalletTokensDetailedResult,
} from "./discovery/discoverWalletTokensDetailed.js";
export type {
  DiscoveryWarning,
  DiscoveryWarningCode,
  WalletDiscoveryState,
  WalletNftDiscoveryRequest,
  WalletNftDiscoverySource,
  WalletNftTokenIdDiscoveryResult,
  WalletTokenAddressDiscoveryResult,
  WalletTokenDiscoveryRequest,
  WalletTokenDiscoverySource,
} from "./discovery/types.js";

export { getAmountsForLiquidity, getSqrtRatioAtTick } from "./tickMath.js";
export { batchStaticCall, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
export type { BatchStaticCallOptions, Call3, Call3Result } from "./multicall.js";

export type {
  DetectedPosition,
  FungiblePosition,
  NftPosition,
  TrovePosition,
  MorphoBluePosition,
  CompoundV3Position,
  CdpVaultPosition,
  LiquityV1Position,
  UnderlyingAmount,
  CandidateToken,
} from "./types.js";
