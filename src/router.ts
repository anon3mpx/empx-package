// ─── Router Factory ───────────────────────────────────────────────────────────
import {
  AbstractSigner,
  FallbackProvider,
  Interface,
  JsonRpcProvider,
  formatUnits,
  type Provider,
  type Signer,
} from "ethers";
import type {
  EmpxRouter, ChainInfo, TradeInfo, PathResult, AllowanceResult,
  CalldataResult, SwapResult, AffiliateConfig,
  AffiliateEarning, RouterConfig, FeeResolutionContext, ProviderInput,
  BatchRouterConfig, SplitSwapOptions, SplitSwapResult,
} from "./types.js";
import { ERROR_CODES } from "./types.js";
import { getChainConfig, getSupportedChainIds, stripRouterAbi } from "./chains/index.js";
import { findBestPath } from "./core/pathfinder.js";
import {
  applyProtocolFee as applyFee,
  calculateAffiliateAmount,
  affiliateAbsoluteBps,
} from "./core/fees.js";
import { createFeeResolver } from "./core/routerFees.js";
import {
  getSwapCalldata, getSwapFromNativeCalldata, getSwapToNativeCalldata,
  getSwapWithPermitCalldata, getSwapToNativeWithPermitCalldata,
  getAffiliateSwapCalldata, getAffiliateSwapFromNativeCalldata,
  getAffiliateSwapToNativeCalldata,
  getWrapCalldata, getUnwrapCalldata, getApprovalCalldata,
  getApprovalCalldataForAmount,
} from "./core/calldata.js";
import {
  getTokenPriceUSD, getQuoteUSD, getMultipleTokenPricesUSD,
  getTokenDecimals, getTokenSymbol,
} from "./core/quotes.js";
import { EmpxError } from "./core/errors.js";
import {
  assertSplitRoutingMode,
  splitDisabledError,
  toSingleSplitQuote,
} from "./core/splitStubs.js";
import {
  validateTradeParams,
  validateAffiliateConfig,
  assertQuoteNotExpired,
  assertNativeSwapsSupported,
  isValidAddress,
} from "./core/validators.js";
import { SDK_VERSION } from "./version.js";

const QUOTE_TTL_MS = 60_000;
const INTEGRATOR_ID_RE = /^0x[0-9a-fA-F]{64}$/;
const ERC20_ALLOWANCE_IFACE = new Interface([
  "function allowance(address owner, address spender) view returns (uint256)",
]);

// ─── Helpers ───────────────────────────────────────────────────────────────────

function hasTokenCycle(path: string[]): boolean {
  const seen = new Set<string>();
  for (const token of path) {
    const normalized = token.toLowerCase();
    if (seen.has(normalized)) return true;
    seen.add(normalized);
  }
  return false;
}

function validateIntegratorId(integratorId: string): void {
  if (typeof integratorId !== "string" || !INTEGRATOR_ID_RE.test(integratorId)) {
    throw new EmpxError(
      ERROR_CODES.INVALID_INPUT,
      `integratorId must be a bytes32 hex string, got: ${integratorId}`,
      false,
      { integratorId },
    );
  }
}

function isSignerLike(value: unknown): value is Signer {
  if (value instanceof AbstractSigner) return true;
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.getAddress === "function" && typeof candidate.sendTransaction === "function";
}

function createStaticRpcProvider(url: string, chainId: number): JsonRpcProvider {
  return new JsonRpcProvider(url, chainId, { staticNetwork: true });
}

function resolveProviderInput(
  chainId: number,
  defaultRpcUrl: string,
  provider?: ProviderInput,
): { provider: Provider; signer?: Signer } {
  if (!provider) {
    return { provider: createStaticRpcProvider(defaultRpcUrl, chainId) };
  }

  if (Array.isArray(provider)) {
    if (provider.length === 0) {
      throw new EmpxError(
        ERROR_CODES.INVALID_INPUT,
        "RPC URL fallback array must contain at least one URL",
        false,
        { chainId },
      );
    }

    const configs = provider.map((url, index) => ({
      provider: createStaticRpcProvider(url, chainId),
      priority: index + 1,
      stallTimeout: 1_000,
      weight: 1,
    }));

    return {
      provider: new FallbackProvider(configs, chainId, { quorum: 1 }),
    };
  }

  if (typeof provider === "string") {
    return { provider: createStaticRpcProvider(provider, chainId) };
  }

  if (isSignerLike(provider)) {
    const resolvedProvider = provider.provider ?? createStaticRpcProvider(defaultRpcUrl, chainId);
    const hasCustomSend = Object.prototype.hasOwnProperty.call(provider, "sendTransaction");
    const connectedSigner = !provider.provider && !hasCustomSend && typeof provider.connect === "function"
      ? provider.connect(resolvedProvider)
      : provider;
    return {
      signer: connectedSigner,
      provider: resolvedProvider,
    };
  }

  return { provider: provider as Provider };
}

function validateBatchRouterInput(chainIds: number[], config: BatchRouterConfig): void {
  if (!Array.isArray(chainIds) || chainIds.length === 0) {
    throw new EmpxError(
      ERROR_CODES.INVALID_INPUT,
      "createRouters requires at least one chain ID",
      false,
      { chainIds },
    );
  }

  const seen = new Set<number>();
  const duplicates: number[] = [];
  for (const chainId of chainIds) {
    if (!Number.isInteger(chainId)) {
      throw new EmpxError(
        ERROR_CODES.INVALID_INPUT,
        `chainId must be an integer, got: ${chainId}`,
        false,
        { chainId },
      );
    }
    if (seen.has(chainId)) duplicates.push(chainId);
    seen.add(chainId);
  }

  if (duplicates.length > 0) {
    throw new EmpxError(
      ERROR_CODES.INVALID_INPUT,
      `createRouters received duplicate chain IDs: ${duplicates.join(", ")}`,
      false,
      { duplicates },
    );
  }

  for (const key of Object.keys(config.providers ?? {})) {
    const providerChainId = Number(key);
    if (!Number.isInteger(providerChainId) || !seen.has(providerChainId)) {
      throw new EmpxError(
        ERROR_CODES.INVALID_INPUT,
        `Provider override chainId ${key} is not included in createRouters chainIds`,
        false,
        { chainIds, providerChainId: key },
      );
    }
  }
}

// ─── createRouter ──────────────────────────────────────────────────────────────

export function createRouter(
  chainId: number,
  provider?: ProviderInput,
  config: RouterConfig = {},
): EmpxRouter {
  if (config.integratorId !== undefined) {
    validateIntegratorId(config.integratorId);
  }
  if (config.affiliate !== undefined) {
    validateAffiliateConfig(config.affiliate);
  }

  const chainConfig = getChainConfig(chainId, config.integratorId);
  const chainInfo: ChainInfo = stripRouterAbi(chainConfig);
  const integratorId: string | undefined = config.integratorId;
  const affiliateConfig: AffiliateConfig | undefined = config.affiliate;
  const resolveFeeBps = createFeeResolver(config, chainConfig);

  const resolvedProvider = resolveProviderInput(chainId, chainConfig.rpcUrl, provider);
  const _provider = resolvedProvider.provider;
  const _signer = resolvedProvider.signer;

  // ─── Internal helpers ─────────────────────────────────────────────────────────

  async function findBestPathPreferAcyclic(
    amountIn: string | bigint, tokenIn: string, tokenOut: string, maxSteps: number,
  ): Promise<PathResult> {
    try {
      const primary = await findBestPath(_provider, chainConfig, amountIn, tokenIn, tokenOut, maxSteps);
      if (!hasTokenCycle(primary.path)) return primary;

      for (let steps = maxSteps - 1; steps >= 1; steps--) {
        try {
          const candidate = await findBestPath(_provider, chainConfig, amountIn, tokenIn, tokenOut, steps);
          if (!hasTokenCycle(candidate.path)) return candidate;
        } catch (retryErr) {
          if (retryErr instanceof EmpxError) throw retryErr;
        }
      }
      return primary;
    } catch (err) {
      if (err instanceof EmpxError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new EmpxError(ERROR_CODES.NO_ROUTE_FOUND, msg, true, { tokenIn, tokenOut, maxSteps });
    }
  }

  function buildTradeInfo(
    pathResult: PathResult, slippageBps: number,
    protocolFeeBps: bigint, originalAmountIn: string | bigint,
  ): TradeInfo {
    if (!pathResult.amounts || pathResult.amounts.length < 2) {
      throw new EmpxError(
        ERROR_CODES.NO_ROUTE_FOUND,
        "On-chain router returned an empty swap path",
        true,
        { path: pathResult.path, amounts: pathResult.amounts },
      );
    }

    const rawAmountOut = BigInt(pathResult.amounts[pathResult.amounts.length - 1]);
    if (rawAmountOut <= 0n) {
      throw new EmpxError(
        ERROR_CODES.INSUFFICIENT_LIQUIDITY,
        "On-chain router returned zero output amount",
        true,
        { path: pathResult.path, amounts: pathResult.amounts },
      );
    }

    const amountOut = (rawAmountOut * BigInt(10_000 - slippageBps)) / 10_000n;
    const affiliateFeeBps = affiliateConfig
      ? affiliateAbsoluteBps(protocolFeeBps, affiliateConfig.feeBps)
      : 0;

    const now = Date.now();
    const ti: TradeInfo = {
      amountIn: originalAmountIn.toString(),
      amountOut: amountOut.toString(),
      fee: protocolFeeBps.toString(),
      affiliateFee: affiliateFeeBps.toString(),
      totalFeeBps: protocolFeeBps.toString(),
      amounts: pathResult.amounts,
      path: pathResult.path,
      adapters: pathResult.adapters,
      gasEstimate: pathResult.gasEstimate,
      quoteId: crypto.randomUUID(),
      timestamp: now,
      validUntil: now + QUOTE_TTL_MS,
      sdkVersion: SDK_VERSION,
    };
    if (integratorId) ti.integratorId = integratorId;
    return ti;
  }

  function buildWrapTradeInfo(amountIn: string | bigint, path: string[]): TradeInfo {
    const now = Date.now();
    const amountStr = amountIn.toString();
    const ti: TradeInfo = {
      amountIn: amountStr,
      amountOut: amountStr,
      fee: "0",
      affiliateFee: "0",
      totalFeeBps: "0",
      amounts: [amountStr, amountStr],
      path,
      adapters: [],
      gasEstimate: "0",
      quoteId: crypto.randomUUID(),
      timestamp: now,
      validUntil: now + QUOTE_TTL_MS,
      sdkVersion: SDK_VERSION,
    };
    if (integratorId) ti.integratorId = integratorId;
    return ti;
  }

  async function checkAllowanceInternal(
    tokenAddress: string,
    ownerAddress: string,
    requiredAmount: string | bigint,
    spenderAddress = chainConfig.ROUTER_ADDRESS,
  ): Promise<AllowanceResult> {
    const data = ERC20_ALLOWANCE_IFACE.encodeFunctionData("allowance", [ownerAddress, spenderAddress]);
    const raw = await _provider.call({ to: tokenAddress, data });
    const [allowance] = ERC20_ALLOWANCE_IFACE.decodeFunctionResult("allowance", raw);
    const allowanceBigInt = BigInt(allowance);
    return {
      approved: allowanceBigInt >= BigInt(requiredAmount),
      allowance: allowanceBigInt.toString(),
    };
  }

  function buildSwapCalldata(tradeInfo: TradeInfo, toAddress: string): CalldataResult {
    assertQuoteNotExpired(tradeInfo);
    return integratorId
      ? getAffiliateSwapCalldata(tradeInfo, toAddress, integratorId, chainConfig, tradeInfo.fee)
      : getSwapCalldata(tradeInfo, toAddress, chainConfig, tradeInfo.fee);
  }

  function buildSwapFromNativeCalldata(tradeInfo: TradeInfo, toAddress: string): CalldataResult {
    assertQuoteNotExpired(tradeInfo);
    return integratorId
      ? getAffiliateSwapFromNativeCalldata(tradeInfo, toAddress, integratorId, chainConfig, tradeInfo.fee)
      : getSwapFromNativeCalldata(tradeInfo, toAddress, chainConfig, tradeInfo.fee);
  }

  function buildSwapToNativeCalldata(tradeInfo: TradeInfo, toAddress: string): CalldataResult {
    assertQuoteNotExpired(tradeInfo);
    return integratorId
      ? getAffiliateSwapToNativeCalldata(tradeInfo, toAddress, integratorId, chainConfig, tradeInfo.fee)
      : getSwapToNativeCalldata(tradeInfo, toAddress, chainConfig, tradeInfo.fee);
  }

  async function getTradeInfoValidated(
    amountIn: string | bigint,
    tokenIn: string,
    tokenOut: string,
    maxSteps: number,
    slippageBps: number,
    feeContext?: FeeResolutionContext,
  ): Promise<TradeInfo> {
    const feeBps = resolveFeeBps(feeContext, tokenIn, tokenOut);
    const effectiveAmountIn = applyFee(amountIn, feeBps);

    if (effectiveAmountIn <= 0n) {
      throw new EmpxError(
        ERROR_CODES.AMOUNT_TOO_SMALL,
        "amountIn is too small after protocol fee deduction",
        false,
        { amountIn: amountIn.toString(), fee: feeBps.toString() },
      );
    }

    const pathResult = await findBestPathPreferAcyclic(effectiveAmountIn, tokenIn, tokenOut, maxSteps);
    return buildTradeInfo(pathResult, slippageBps, feeBps, amountIn);
  }

  // ─── Public API ───────────────────────────────────────────────────────────────

  const router: EmpxRouter = {
    chain: chainInfo,
    provider: _provider,
    affiliate: affiliateConfig,
    integratorId,

    isSplitAvailable() {
      return false;
    },

    findBestPath(amountIn, tokenIn, tokenOut, maxSteps = 3) {
      return findBestPath(_provider, chainConfig, amountIn, tokenIn, tokenOut, maxSteps);
    },

    async getTradeInfo(amountIn, tokenIn, tokenOut, maxSteps = 3, slippageBps = 200, feeContext) {
      validateTradeParams({
        amountIn, tokenIn, tokenOut, maxSteps, slippageBps,
        nativeAddress: chainConfig.NATIVE_ADDRESS,
      });
      return getTradeInfoValidated(amountIn, tokenIn, tokenOut, maxSteps, slippageBps, feeContext);
    },

    checkAllowance(tokenAddress, ownerAddress, requiredAmount) {
      return checkAllowanceInternal(tokenAddress, ownerAddress, requiredAmount);
    },

    getSwapCalldata(tradeInfo, toAddress) {
      return buildSwapCalldata(tradeInfo, toAddress);
    },

    getSwapFromNativeCalldata(tradeInfo, toAddress) {
      return buildSwapFromNativeCalldata(tradeInfo, toAddress);
    },

    getSwapToNativeCalldata(tradeInfo, toAddress) {
      return buildSwapToNativeCalldata(tradeInfo, toAddress);
    },

    getSwapWithPermitCalldata(tradeInfo, toAddress, permit) {
      assertQuoteNotExpired(tradeInfo);
      if (integratorId) {
        throw new EmpxError(
          ERROR_CODES.INVALID_INPUT,
          "Permit calldata is not available for integrator-router swaps yet.",
          false,
          { integratorId },
        );
      }
      return getSwapWithPermitCalldata(tradeInfo, toAddress, chainConfig, tradeInfo.fee, permit);
    },

    getSwapToNativeWithPermitCalldata(tradeInfo, toAddress, permit) {
      assertQuoteNotExpired(tradeInfo);
      if (integratorId) {
        throw new EmpxError(
          ERROR_CODES.INVALID_INPUT,
          "Permit calldata is not available for integrator-router swaps yet.",
          false,
          { integratorId },
        );
      }
      return getSwapToNativeWithPermitCalldata(tradeInfo, toAddress, chainConfig, tradeInfo.fee, permit);
    },

    getWrapCalldata(tradeInfo) {
      assertNativeSwapsSupported(chainConfig);
      return getWrapCalldata(tradeInfo, chainConfig.WRAPPED_NATIVE);
    },

    getUnwrapCalldata(tradeInfo) {
      assertNativeSwapsSupported(chainConfig);
      return getUnwrapCalldata(tradeInfo, chainConfig.WRAPPED_NATIVE);
    },

    getApprovalCalldata(tokenAddress, amount) {
      return getApprovalCalldata(tokenAddress, chainConfig.ROUTER_ADDRESS, amount);
    },

    getApprovalCalldataForAmount(tokenAddress, options) {
      return getApprovalCalldataForAmount(tokenAddress, chainConfig.ROUTER_ADDRESS, options);
    },

    async splitSwap(
      amountIn: string | bigint,
      tokenIn: string,
      tokenOut: string,
      toAddress: string,
      options: SplitSwapOptions = {},
    ) {
      assertSplitRoutingMode(options.routing, "splitSwap");
      const single = await router.swap(
        amountIn,
        tokenIn,
        tokenOut,
        toAddress,
        options.maxSteps ?? 3,
        options.slippageBps ?? 200,
        options.feeContext,
      );
      return { ...single, routing: "single" as const };
    },

    async quoteSplitSwap(
      amountIn: string | bigint,
      tokenIn: string,
      tokenOut: string,
      toAddress: string,
      options: SplitSwapOptions = {},
    ) {
      assertSplitRoutingMode(options.routing, "quoteSplitSwap");
      const single = await router.swap(
        amountIn,
        tokenIn,
        tokenOut,
        toAddress,
        options.maxSteps ?? 3,
        options.slippageBps ?? 200,
        options.feeContext,
      );
      return toSingleSplitQuote(single);
    },

    async validateSplitSwap(_prepared: SplitSwapResult, _sender: string) {
      throw splitDisabledError("validateSplitSwap");
    },

    async checkSplitAllowance() {
      throw splitDisabledError("checkSplitAllowance");
    },

    getSplitApprovalCalldata() {
      throw splitDisabledError("getSplitApprovalCalldata");
    },

    getSplitApprovalCalldataForAmount() {
      throw splitDisabledError("getSplitApprovalCalldataForAmount");
    },

    async swap(amountIn, tokenIn, tokenOut, toAddress, maxSteps = 3, slippageBps = 200, feeContext) {
      validateTradeParams({
        amountIn, tokenIn, tokenOut, maxSteps, slippageBps,
        nativeAddress: chainConfig.NATIVE_ADDRESS,
      });
      if (!isValidAddress(toAddress)) {
        throw new EmpxError(
          ERROR_CODES.INVALID_ADDRESS,
          `toAddress is not a valid EVM address: ${String(toAddress)}`,
          false,
          { toAddress },
        );
      }

      const tokenInLower = tokenIn.toLowerCase();
      const tokenOutLower = tokenOut.toLowerCase();
      const nativeLower = chainConfig.NATIVE_ADDRESS.toLowerCase();
      const wrappedLower = chainConfig.WRAPPED_NATIVE.toLowerCase();
      const isNativeIn = tokenInLower === nativeLower;
      const isNativeOut = tokenOutLower === nativeLower;

      if (isNativeIn && tokenOutLower === wrappedLower) {
        const tradeInfo = buildWrapTradeInfo(amountIn, [chainConfig.NATIVE_ADDRESS, chainConfig.WRAPPED_NATIVE]);
        const calldata = getWrapCalldata({ amountIn: tradeInfo.amountIn }, chainConfig.WRAPPED_NATIVE);
        return { tradeInfo, calldata, swapType: "WrapNative" as const };
      }

      if (tokenInLower === wrappedLower && isNativeOut) {
        const tradeInfo = buildWrapTradeInfo(amountIn, [chainConfig.WRAPPED_NATIVE, chainConfig.NATIVE_ADDRESS]);
        const calldata = getUnwrapCalldata({ amountIn: tradeInfo.amountIn }, chainConfig.WRAPPED_NATIVE);
        return { tradeInfo, calldata, swapType: "UnwrapNative" as const };
      }

      const tradeInfo = await getTradeInfoValidated(amountIn, tokenIn, tokenOut, maxSteps, slippageBps, feeContext);

      let calldata: CalldataResult;
      let swapType: SwapResult["swapType"];

      if (isNativeIn && !isNativeOut) {
        calldata = buildSwapFromNativeCalldata(tradeInfo, toAddress);
        swapType = "NativeToERC20";
      } else if (!isNativeIn && isNativeOut) {
        calldata = buildSwapToNativeCalldata(tradeInfo, toAddress);
        swapType = "ERC20ToNative";
      } else {
        calldata = buildSwapCalldata(tradeInfo, toAddress);
        swapType = "ERC20ToERC20";
      }

      return { tradeInfo, calldata, swapType };
    },

    prepareSwap(amountIn, tokenIn, tokenOut, toAddress, maxSteps = 3, slippageBps = 200, feeContext) {
      return router.swap(amountIn, tokenIn, tokenOut, toAddress, maxSteps, slippageBps, feeContext);
    },

    async executeSwap(amountIn, tokenIn, tokenOut, toAddress, maxSteps = 3, slippageBps = 200, feeContext) {
      if (!_signer) {
        throw new EmpxError(
          ERROR_CODES.INVALID_INPUT,
          "executeSwap requires createRouter(..., signer). Use prepareSwap() or swap() for calldata-only flows.",
          false,
          { chainId },
        );
      }

      const prepared = await router.swap(amountIn, tokenIn, tokenOut, toAddress, maxSteps, slippageBps, feeContext);
      const tx = await _signer.sendTransaction(prepared.calldata);
      const receipt = await tx.wait();
      return { ...prepared, hash: tx.hash, receipt };
    },

    getTokenPriceUSD(tokenAddress, maxSteps = 3) {
      return getTokenPriceUSD(_provider, chainConfig, tokenAddress, maxSteps);
    },

    getQuoteUSD(tokenAddress, rawAmount, maxSteps = 3) {
      return getQuoteUSD(_provider, chainConfig, tokenAddress, rawAmount, maxSteps);
    },

    getMultipleTokenPricesUSD(tokenAddresses, maxSteps = 3) {
      return getMultipleTokenPricesUSD(_provider, chainConfig, tokenAddresses, maxSteps);
    },

    getTokenDecimals(tokenAddress) {
      return getTokenDecimals(_provider, chainConfig, tokenAddress);
    },

    getTokenSymbol(tokenAddress) {
      return getTokenSymbol(_provider, chainConfig, tokenAddress);
    },

    async estimateAffiliateEarning(
      tokenAddress: string, rawAmountIn: string | bigint,
    ): Promise<AffiliateEarning | null> {
      if (!affiliateConfig) return null;

      const feeBps = resolveFeeBps(undefined, tokenAddress, undefined);
      const affiliateRaw = calculateAffiliateAmount(rawAmountIn, feeBps, affiliateConfig);
      const decimals = await getTokenDecimals(_provider, chainConfig, tokenAddress);
      const affiliateHuman = Number(formatUnits(affiliateRaw, decimals));

      return {
        affiliateAddress: affiliateConfig.address,
        affiliateAmountRaw: affiliateRaw.toString(),
        affiliateAmountHuman: affiliateHuman,
        affiliateFeeBps: affiliateConfig.feeBps,
      };
    },
  };

  return router;
}

export function createRouters(
  chainIds: number[],
  config: BatchRouterConfig = {},
): Record<number, EmpxRouter> {
  validateBatchRouterInput(chainIds, config);

  const entries = chainIds.map((chainId) => {
    const provider = config.providers?.[chainId] ?? config.defaultProvider;
    const routerConfig: RouterConfig = {
      integratorId: config.integratorId,
      affiliate: config.affiliate,
      protocolFeeBps: config.protocolFeeBps,
      pairTypeFees: config.pairTypeFees,
    };
    return [chainId, createRouter(chainId, provider, routerConfig)] as const;
  });

  return Object.fromEntries(entries);
}

export function getAllChainRouters(
  config: BatchRouterConfig = {},
): Record<number, EmpxRouter> {
  return createRouters(getSupportedChainIds(), config);
}

/**
 * Convenience wrapper for V1 compat:
 * createAffiliateRouter(chainId, integratorId, provider?)
 */
export function createAffiliateRouter(
  chainId: number,
  integratorId: string,
  provider?: ProviderInput,
): EmpxRouter {
  return createRouter(chainId, provider, { integratorId });
}
