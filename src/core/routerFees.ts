import type { ChainConfig, FeeResolutionContext, RouterConfig } from "../types.js";
import { getProtocolFeeBps, normalizeProtocolFeeBps } from "./fees.js";
import {
  isPairTypeFeesEnabled,
  isStableToken,
  normalizePairTypeConfig,
  resolvePairTypeFeeForConfig,
  resolveTieredFeeBps,
} from "./feeTiers.js";

export type FeeResolver = (
  feeContext?: FeeResolutionContext,
  tokenIn?: string,
  tokenOut?: string,
) => bigint;

export function createFeeResolver(config: RouterConfig, chainConfig: ChainConfig): FeeResolver {
  const instanceProtocolFeeBps = config.protocolFeeBps == null
    ? undefined
    : normalizeProtocolFeeBps(config.protocolFeeBps);
  const instancePairTypeFees = config.pairTypeFees === false
    ? null
    : config.pairTypeFees
      ? normalizePairTypeConfig(config.pairTypeFees)
      : undefined;

  return (feeContext, tokenIn, tokenOut) => {
    const useInstancePair = instancePairTypeFees != null;
    const useGlobalPair = !useInstancePair
      && instanceProtocolFeeBps === undefined
      && instancePairTypeFees !== null
      && isPairTypeFeesEnabled();

    if (!useInstancePair && !useGlobalPair) {
      return instanceProtocolFeeBps ?? BigInt(getProtocolFeeBps());
    }

    const ctx = feeContext ?? {};
    const effectiveCtx: FeeResolutionContext =
      ctx.pairType !== undefined
      || (ctx.tokenInIsStable !== undefined && ctx.tokenOutIsStable !== undefined)
      || ctx.isStablePair !== undefined
        ? ctx
        : {
            ...ctx,
            tokenInIsStable: ctx.tokenInIsStable ?? (tokenIn ? isStableToken(tokenIn, chainConfig) : undefined),
            tokenOutIsStable: ctx.tokenOutIsStable ?? (tokenOut ? isStableToken(tokenOut, chainConfig) : undefined),
          };

    if (useInstancePair) {
      const resolved = resolvePairTypeFeeForConfig(instancePairTypeFees, effectiveCtx);
      if (resolved !== null) return BigInt(resolved);
    }

    if (instanceProtocolFeeBps !== undefined) {
      return instanceProtocolFeeBps;
    }

    if (useGlobalPair) {
      const resolved = resolveTieredFeeBps(effectiveCtx);
      if (resolved !== null) return BigInt(resolved);
    }

    return BigInt(getProtocolFeeBps());
  };
}
