// ─── Chain Registry ───────────────────────────────────────────────────────────
import type { ChainConfig, ChainInfo } from "../types.js";
import { ETH_ROUTER_ABI, PLS_ROUTER_ABI } from "../core/abi.js";
import { EmpxError } from "../core/errors.js";
import { ERROR_CODES } from "../types.js";
import { applyAffiliateChainOverrides } from "../affiliate/chains.js";
import { CHAIN_IDS, type SupportedChainId } from "./ids.js";

export { CHAIN_IDS, type SupportedChainId };

const rawChainData = require("./all_chains.json") as Record<string, Record<string, unknown>>;

export const CHAINS: Record<number, ChainConfig> = {};
for (const raw of Object.values(rawChainData)) {
  const { usesPLS, ...info } = raw;
  const cfg: ChainConfig = {
    ...(info as unknown as ChainInfo),
    routerAbi: usesPLS ? PLS_ROUTER_ABI : ETH_ROUTER_ABI,
  };
  Object.freeze(cfg.nativeCurrency);
  Object.freeze(cfg.nativeSwapFns);
  Object.freeze(cfg.STABLE_TOKENS);
  Object.freeze(cfg.TRUSTED_TOKENS);
  Object.freeze(cfg.ADAPTERS);
  if (cfg.SPLIT_ADAPTERS) Object.freeze(cfg.SPLIT_ADAPTERS);
  if (cfg.SPLIT_BRIDGE_TOKENS) Object.freeze(cfg.SPLIT_BRIDGE_TOKENS);
  CHAINS[cfg.chainId] = Object.freeze(cfg);
}

const SUPPORTED_CHAIN_IDS: readonly number[] = Object.freeze(Object.keys(CHAINS).map(Number));
const ALL_CHAINS: readonly ChainConfig[] = Object.freeze(Object.values(CHAINS));

export function getChainConfig(chainId: number, integratorId?: string): ChainConfig {
  const config = CHAINS[chainId];
  if (!config) {
    throw new EmpxError(
      ERROR_CODES.INVALID_CHAIN,
      `Unsupported chainId: ${chainId}. Supported: ${SUPPORTED_CHAIN_IDS.join(", ")}`,
      false,
      { chainId, supported: [...SUPPORTED_CHAIN_IDS] },
    );
  }
  return integratorId ? applyAffiliateChainOverrides(config) : config;
}

export function getAllChains(): ChainConfig[] {
  return [...ALL_CHAINS];
}

export function getSupportedChainIds(): number[] {
  return [...SUPPORTED_CHAIN_IDS];
}

export function stripRouterAbi(cfg: ChainConfig): ChainInfo {
  const { routerAbi: _abi, ...info } = cfg;
  return info as ChainInfo;
}
