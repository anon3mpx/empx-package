// ─── Pair-Type Protocol Fees ──────────────────────────────────────────────────
// Opt-in pair-type fee schedule:
//   Volatile ↔ Volatile  28 bps  |  Volatile ↔ Stable  15 bps  |  Stable ↔ Stable  9 bps

import { MIN_PROTOCOL_FEE_BPS } from "./fees.js";
import type { FeeResolutionContext } from "../types.js";

export type { FeeResolutionContext };

export type PairType = "V/V" | "V/S" | "S/S";

export interface PairTypeFeeConfig {
  volatileVolatileBps: number;
  volatileStableBps: number;
  stableStableBps: number;
}

export const DEFAULT_PAIR_TYPE_FEES: Readonly<PairTypeFeeConfig> = Object.freeze({
  volatileVolatileBps: 28,
  volatileStableBps: 15,
  stableStableBps: 9,
});

const MIN_FEE_NUM = Number(MIN_PROTOCOL_FEE_BPS);
const stableSetCache = new WeakMap<readonly string[], Set<string>>();

let _pairTypeConfig: PairTypeFeeConfig | null = null;

export function normalizePairTypeConfig(partial?: Partial<PairTypeFeeConfig>): PairTypeFeeConfig {
  const cfg: PairTypeFeeConfig = {
    volatileVolatileBps: partial?.volatileVolatileBps ?? DEFAULT_PAIR_TYPE_FEES.volatileVolatileBps,
    volatileStableBps: partial?.volatileStableBps ?? DEFAULT_PAIR_TYPE_FEES.volatileStableBps,
    stableStableBps: partial?.stableStableBps ?? DEFAULT_PAIR_TYPE_FEES.stableStableBps,
  };
  validatePairTypeConfig(cfg);
  return cfg;
}

export function enablePairTypeFees(partial?: Partial<PairTypeFeeConfig>): PairTypeFeeConfig {
  const cfg = normalizePairTypeConfig(partial);
  _pairTypeConfig = cfg;
  return { ...cfg };
}

export function disablePairTypeFees(): void {
  _pairTypeConfig = null;
}

export function getPairTypeConfig(): PairTypeFeeConfig | null {
  return _pairTypeConfig ? { ..._pairTypeConfig } : null;
}

export function isPairTypeFeesEnabled(): boolean {
  return _pairTypeConfig !== null;
}

export interface ChainStableInfo {
  STABLE_TOKENS?: readonly string[];
}

export function isStableToken(tokenAddress: string, chainConfig: ChainStableInfo): boolean {
  const stables = chainConfig.STABLE_TOKENS;
  if (!stables || stables.length === 0) return false;
  let set = stableSetCache.get(stables);
  if (!set) {
    set = new Set(stables.map((s) => s.toLowerCase()));
    stableSetCache.set(stables, set);
  }
  return set.has(tokenAddress.toLowerCase());
}

export function classifyPair(tokenInIsStable: boolean, tokenOutIsStable: boolean): PairType {
  if (tokenInIsStable && tokenOutIsStable) return "S/S";
  if (tokenInIsStable || tokenOutIsStable) return "V/S";
  return "V/V";
}

export function resolvePairTypeFeeForConfig(
  cfg: PairTypeFeeConfig,
  ctx: FeeResolutionContext,
): number | null {
  const pairType = derivePairType(ctx);
  if (pairType === null) return null;

  let fee: number;
  switch (pairType) {
    case "S/S": fee = cfg.stableStableBps; break;
    case "V/S": fee = cfg.volatileStableBps; break;
    case "V/V": fee = cfg.volatileVolatileBps; break;
    default: return null;
  }
  return Math.max(fee, MIN_FEE_NUM);
}

export function resolveTieredFeeBps(ctx: FeeResolutionContext): number | null {
  if (!_pairTypeConfig) return null;
  return resolvePairTypeFeeForConfig(_pairTypeConfig, ctx);
}

function derivePairType(ctx: FeeResolutionContext): PairType | null {
  if (ctx.pairType === "V/V" || ctx.pairType === "V/S" || ctx.pairType === "S/S") {
    return ctx.pairType;
  }
  if (ctx.tokenInIsStable !== undefined && ctx.tokenOutIsStable !== undefined) {
    return classifyPair(ctx.tokenInIsStable, ctx.tokenOutIsStable);
  }
  if (ctx.isStablePair === true) return "S/S";
  if (ctx.isStablePair === false) return "V/V";
  return null;
}

export function validatePairTypeConfig(cfg: PairTypeFeeConfig): void {
  const entries: Array<[string, number]> = [
    ["volatileVolatileBps", cfg.volatileVolatileBps],
    ["volatileStableBps", cfg.volatileStableBps],
    ["stableStableBps", cfg.stableStableBps],
  ];
  for (const [name, bps] of entries) {
    if (!Number.isFinite(bps) || !Number.isInteger(bps)) {
      throw new Error(`${name} must be a finite integer, got ${bps}`);
    }
    if (bps < MIN_FEE_NUM) {
      throw new Error(`${name} = ${bps} bps is below router min ${MIN_FEE_NUM} bps`);
    }
    if (bps > 10_000) {
      throw new Error(`${name} = ${bps} bps exceeds 100% (10000 bps)`);
    }
  }
}

// ─── Deprecated volume-tier aliases (backwards compatibility) ─────────────────

/** @deprecated Use `enablePairTypeFees()` instead. */
export interface FeeTier {
  upToUSD: number;
  feeBps: number;
}

/** @deprecated Use `DEFAULT_PAIR_TYPE_FEES` instead. */
export const DEFAULT_FEE_TIERS: FeeTier[] = [
  { upToUSD: Number.POSITIVE_INFINITY, feeBps: 28 },
];

/** @deprecated Stable discount is now folded into the pair-type rates. */
export const DEFAULT_STABLE_DISCOUNT_BPS = 0;

/** @deprecated Pair-type fees replace the volume-tier model. */
export interface TieredFeeConfig {
  tiers: FeeTier[];
  stableDiscountBps: number;
}

/** @deprecated Use `enablePairTypeFees()` instead. */
export function enableTieredFees(_partial?: Partial<TieredFeeConfig>): TieredFeeConfig {
  enablePairTypeFees();
  return { tiers: DEFAULT_FEE_TIERS, stableDiscountBps: 0 };
}

/** @deprecated Use `disablePairTypeFees()` instead. */
export function disableTieredFees(): void {
  disablePairTypeFees();
}

/** @deprecated Use `isPairTypeFeesEnabled()` instead. */
export function isTieredFeesEnabled(): boolean {
  return isPairTypeFeesEnabled();
}

/** @deprecated Use `getPairTypeConfig()` instead. */
export function getTieredFeeConfig(): TieredFeeConfig | null {
  return _pairTypeConfig ? { tiers: DEFAULT_FEE_TIERS, stableDiscountBps: 0 } : null;
}
