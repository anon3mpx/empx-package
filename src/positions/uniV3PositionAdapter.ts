// ─── Concentrated-liquidity NFT position adapter ──────────────────────────────
// Supports Uniswap V3, Aerodrome/Velodrome Slipstream, Algebra V1, Algebra
// Integral, and Ramses/Pharaoh V3 via auto-classification.
//
// Performance: batches `balanceOf(wallet)` across ALL managers for the chain
// FIRST in 1 Multicall3 round-trip. Managers with 0 NFTs are skipped without
// ever classifying factories or querying pools.

import { Interface, ZeroAddress, type Provider } from "ethers";
import { batchStaticCall, encodeCall, resolveMulticallAddress, tryDecode, unwrapProvider } from "./multicall.js";
import { ERC20_IFACE, fetchTokenMetadata, toUnderlyingAmount } from "./shared.js";
import { getClPositionManagers, type ClPositionManagerEntry } from "./clPositionManagers.js";
import { getAmountsForLiquidity } from "./tickMath.js";
import type { NftPosition } from "./types.js";

interface NormPos {
  token0: string;
  token1: string;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
  poolKeyRaw?: number;
  feeTierBps?: number;
  tickSpacing?: number;
}

interface ClVariant {
  kind: NftPosition["kind"];
  nfpmIface: Interface;
  factoryIface: Interface;
  poolLookupFn: string;
  poolStateIface: Interface;
  poolStateFn: string;
  mapPosition: (raw: unknown[]) => NormPos | null;
  poolLookupArgs: (p: NormPos) => unknown[];
  classifyArgs: unknown[];
}

const n = (v: unknown) => Number(v as bigint);
const DUMMY_TOKEN_A = "0x00000000000000000000000000000000000000A1";
const DUMMY_TOKEN_B = "0x00000000000000000000000000000000000000A2";

const ENUMERABLE_IFACE = new Interface([
  "function balanceOf(address owner) view returns (uint256)",
  "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256 tokenId)",
  "function totalSupply() view returns (uint256)",
  "function tokenByIndex(uint256 index) view returns (uint256)",
  "function positions(uint256 tokenId)",
]);

const UNISWAP_V3_VARIANT: ClVariant = {
  kind: "uniswap-v3-position",
  nfpmIface: new Interface([
    "function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  ]),
  factoryIface: new Interface(["function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)"]),
  poolLookupFn: "getPool",
  poolStateIface: new Interface(["function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)"]),
  poolStateFn: "slot0",
  mapPosition: (r) => ({
    token0: r[2] as string, token1: r[3] as string,
    poolKeyRaw: n(r[4]), feeTierBps: n(r[4]) / 100,
    tickLower: n(r[5]), tickUpper: n(r[6]), liquidity: r[7] as bigint,
    tokensOwed0: r[10] as bigint, tokensOwed1: r[11] as bigint,
  }),
  poolLookupArgs: (p) => [p.token0, p.token1, p.poolKeyRaw],
  classifyArgs: [DUMMY_TOKEN_A, DUMMY_TOKEN_B, 3000],
};

const SLIPSTREAM_VARIANT: ClVariant = {
  kind: "slipstream-position",
  nfpmIface: new Interface([
    "function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, int24 tickSpacing, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  ]),
  factoryIface: new Interface(["function getPool(address tokenA, address tokenB, int24 tickSpacing) view returns (address pool)"]),
  poolLookupFn: "getPool",
  poolStateIface: new Interface(["function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, bool unlocked)"]),
  poolStateFn: "slot0",
  mapPosition: (r) => ({
    token0: r[2] as string, token1: r[3] as string,
    poolKeyRaw: n(r[4]), tickSpacing: n(r[4]),
    tickLower: n(r[5]), tickUpper: n(r[6]), liquidity: r[7] as bigint,
    tokensOwed0: r[10] as bigint, tokensOwed1: r[11] as bigint,
  }),
  poolLookupArgs: (p) => [p.token0, p.token1, p.poolKeyRaw],
  classifyArgs: [DUMMY_TOKEN_A, DUMMY_TOKEN_B, 60],
};

const ALGEBRA_VARIANT: ClVariant = {
  kind: "algebra-position",
  nfpmIface: new Interface([
    "function positions(uint256 tokenId) view returns (uint88 nonce, address operator, address token0, address token1, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  ]),
  factoryIface: new Interface(["function poolByPair(address tokenA, address tokenB) view returns (address pool)"]),
  poolLookupFn: "poolByPair",
  poolStateIface: new Interface(["function globalState() view returns (uint160 sqrtPriceX96, int24 tick)"]),
  poolStateFn: "globalState",
  mapPosition: (r) => ({
    token0: r[2] as string, token1: r[3] as string,
    tickLower: n(r[4]), tickUpper: n(r[5]), liquidity: r[6] as bigint,
    tokensOwed0: r[9] as bigint, tokensOwed1: r[10] as bigint,
  }),
  poolLookupArgs: (p) => [p.token0, p.token1],
  classifyArgs: [DUMMY_TOKEN_A, DUMMY_TOKEN_B],
};

const ALGEBRA_INTEGRAL_VARIANT: ClVariant = {
  kind: "algebra-integral-position",
  nfpmIface: new Interface([
    "function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 key, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  ]),
  factoryIface: new Interface(["function poolByPair(address tokenA, address tokenB) view returns (address pool)"]),
  poolLookupFn: "poolByPair",
  poolStateIface: new Interface(["function globalState() view returns (uint160 sqrtPriceX96, int24 tick)"]),
  poolStateFn: "globalState",
  mapPosition: (r) => ({
    token0: r[2] as string, token1: r[3] as string,
    tickLower: n(r[5]), tickUpper: n(r[6]), liquidity: r[7] as bigint,
    tokensOwed0: r[10] as bigint, tokensOwed1: r[11] as bigint,
  }),
  poolLookupArgs: (p) => [p.token0, p.token1],
  classifyArgs: [DUMMY_TOKEN_A, DUMMY_TOKEN_B],
};

const RAMSES_V3_VARIANT: ClVariant = {
  kind: "ramses-v3-position",
  nfpmIface: new Interface([
    "function positions(uint256 tokenId) view returns (address token0, address token1, int24 tickSpacing, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  ]),
  factoryIface: new Interface(["function getPool(address tokenA, address tokenB, int24 tickSpacing) view returns (address pool)"]),
  poolLookupFn: "getPool",
  poolStateIface: new Interface(["function slot0() view returns (uint160 sqrtPriceX96, int24 tick)"]),
  poolStateFn: "slot0",
  mapPosition: (r) => ({
    token0: r[0] as string, token1: r[1] as string,
    poolKeyRaw: n(r[2]), tickSpacing: n(r[2]),
    tickLower: n(r[3]), tickUpper: n(r[4]), liquidity: r[5] as bigint,
    tokensOwed0: r[8] as bigint, tokensOwed1: r[9] as bigint,
  }),
  poolLookupArgs: (p) => [p.token0, p.token1, p.poolKeyRaw],
  classifyArgs: [DUMMY_TOKEN_A, DUMMY_TOKEN_B, 60],
};

const CLASSIFY_U24_DATA = encodeCall(UNISWAP_V3_VARIANT.factoryIface, "getPool", UNISWAP_V3_VARIANT.classifyArgs);
const CLASSIFY_I24_DATA = encodeCall(SLIPSTREAM_VARIANT.factoryIface, "getPool", SLIPSTREAM_VARIANT.classifyArgs);
const CLASSIFY_PAIR_DATA = encodeCall(ALGEBRA_VARIANT.factoryIface, "poolByPair", ALGEBRA_VARIANT.classifyArgs);

/** Positive-only cache scoped per underlying Provider & `${chainId}:${factory}`. */
const classifyCacheByProvider = new WeakMap<Provider, Map<string, ClVariant>>();

function getClassifyCache(provider: Provider): Map<string, ClVariant> {
  const keyProvider = unwrapProvider(provider);
  let map = classifyCacheByProvider.get(keyProvider);
  if (!map) {
    map = new Map<string, ClVariant>();
    classifyCacheByProvider.set(keyProvider, map);
  }
  return map;
}

async function classifyManager(
  provider: Provider,
  chainId: number,
  manager: ClPositionManagerEntry,
  sampleTokenId: bigint | null,
  multicallAddress: string | null,
  signal?: AbortSignal,
): Promise<ClVariant | null> {
  const classifyCache = getClassifyCache(provider);
  const cacheKey = `${chainId}:${manager.factory.toLowerCase()}`;
  const cached = classifyCache.get(cacheKey);
  if (cached) return cached;

  const calls = [
    { target: manager.factory, allowFailure: true, callData: CLASSIFY_U24_DATA },
    { target: manager.factory, allowFailure: true, callData: CLASSIFY_I24_DATA },
    { target: manager.factory, allowFailure: true, callData: CLASSIFY_PAIR_DATA },
    ...(sampleTokenId !== null
      ? [{
          target: manager.positionManager,
          allowFailure: true,
          callData: encodeCall(ENUMERABLE_IFACE, "positions", [sampleTokenId]),
        }]
      : []),
  ];
  const results = await batchStaticCall(provider, calls, multicallAddress, { signal });
  const uniV3Ok = tryDecode<string>(
    UNISWAP_V3_VARIANT.factoryIface, "getPool", results[0]?.returnData ?? "0x", results[0]?.success ?? false,
  ) !== null;
  const tickSpacingKeyOk = tryDecode<string>(
    SLIPSTREAM_VARIANT.factoryIface, "getPool", results[1]?.returnData ?? "0x", results[1]?.success ?? false,
  ) !== null;
  const noKeyOk = tryDecode<string>(
    ALGEBRA_VARIANT.factoryIface, "poolByPair", results[2]?.returnData ?? "0x", results[2]?.success ?? false,
  ) !== null;

  let match: ClVariant | null = null;
  if (uniV3Ok) {
    match = UNISWAP_V3_VARIANT;
  } else if (tickSpacingKeyOk || noKeyOk) {
    let words: number | null = null;
    if (sampleTokenId !== null && results[3]?.success && results[3].returnData !== "0x") {
      words = (results[3].returnData.length - 2) / 64;
    } else {
      words = await samplePositionsWordCount(provider, manager.positionManager, multicallAddress, signal);
    }

    if (words !== null) {
      if (tickSpacingKeyOk) {
        if (words === 12) match = SLIPSTREAM_VARIANT;
        else if (words === 10) match = RAMSES_V3_VARIANT;
      } else {
        if (words === 11) match = ALGEBRA_VARIANT;
        else if (words === 12) match = ALGEBRA_INTEGRAL_VARIANT;
      }
    }
  }

  if (match !== null) classifyCache.set(cacheKey, match);
  return match;
}

async function samplePositionsWordCount(
  provider: Provider,
  positionManager: string,
  multicallAddress: string | null,
  signal?: AbortSignal,
): Promise<number | null> {
  const [totalResult] = await batchStaticCall(provider, [
    { target: positionManager, allowFailure: true, callData: encodeCall(ENUMERABLE_IFACE, "totalSupply") },
  ], multicallAddress, { signal });
  const total = tryDecode<bigint>(ENUMERABLE_IFACE, "totalSupply", totalResult.returnData, totalResult.success);
  if (total === null || total === 0n) return null;

  const [idxResult] = await batchStaticCall(provider, [
    { target: positionManager, allowFailure: true, callData: encodeCall(ENUMERABLE_IFACE, "tokenByIndex", [total - 1n]) },
  ], multicallAddress, { signal });
  const tokenId = tryDecode<bigint>(ENUMERABLE_IFACE, "tokenByIndex", idxResult.returnData, idxResult.success);
  if (tokenId === null) return null;

  const [posResult] = await batchStaticCall(provider, [
    { target: positionManager, allowFailure: true, callData: encodeCall(ENUMERABLE_IFACE, "positions", [tokenId]) },
  ], multicallAddress, { signal });
  if (!posResult.success || posResult.returnData === "0x") return null;
  return (posResult.returnData.length - 2) / 64;
}

export interface DetectClOptions {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  multicallAddress?: string | null;
  maxPositionsPerManager?: number;
  signal?: AbortSignal;
}

async function detectClPositionsInternal(
  opts: DetectClOptions,
  filterKind?: NftPosition["kind"],
): Promise<NftPosition[]> {
  const { provider, chainId, walletAddress, signal } = opts;
  const multicallAddress = resolveMulticallAddress(opts.multicallAddress);
  const maxPer = opts.maxPositionsPerManager ?? 40;

  const managers = getClPositionManagers(chainId);
  if (managers.length === 0) return [];

  // 1. Cheap gate: batch balanceOf(wallet) across ALL managers in 1 RPC.
  const balanceCallData = encodeCall(ERC20_IFACE, "balanceOf", [walletAddress]);
  const balanceCalls = managers.map((m) => ({
    target: m.positionManager,
    allowFailure: true,
    callData: balanceCallData,
  }));
  const balanceResults = await batchStaticCall(provider, balanceCalls, multicallAddress, { signal });

  const ownedManagers: Array<{ manager: ClPositionManagerEntry; total: number }> = [];
  for (let i = 0; i < managers.length; i++) {
    const count = tryDecode<bigint>(
      ERC20_IFACE, "balanceOf", balanceResults[i].returnData, balanceResults[i].success,
    );
    if (count !== null && count > 0n) {
      ownedManagers.push({ manager: managers[i], total: Math.min(Number(count), maxPer) });
    }
  }
  if (ownedManagers.length === 0) return [];

  // 2. Enumerate tokenIds across ALL owned managers in 1 batch.
  const idxCalls: Array<{ target: string; allowFailure: boolean; callData: string }> = [];
  const idxSlices: Array<{ start: number; len: number }> = [];
  for (const { manager, total } of ownedManagers) {
    idxSlices.push({ start: idxCalls.length, len: total });
    for (let i = 0; i < total; i++) {
      idxCalls.push({
        target: manager.positionManager,
        allowFailure: true,
        callData: encodeCall(ENUMERABLE_IFACE, "tokenOfOwnerByIndex", [walletAddress, i]),
      });
    }
  }
  const idxResults = await batchStaticCall(provider, idxCalls, multicallAddress, { signal });

  const managerTokenIds = ownedManagers.map((entry, mIdx) => {
    const slice = idxSlices[mIdx];
    const ids: bigint[] = [];
    for (let k = 0; k < slice.len; k++) {
      const r = idxResults[slice.start + k];
      const id = tryDecode<bigint>(ENUMERABLE_IFACE, "tokenOfOwnerByIndex", r.returnData, r.success);
      if (id !== null) ids.push(id);
    }
    return { manager: entry.manager, tokenIds: ids };
  }).filter((m) => m.tokenIds.length > 0);
  if (managerTokenIds.length === 0) return [];

  // 3. Classify only managers with owned NFTs (reusing owned tokenIds[0] to
  //    disambiguate word count in 0 extra RPCs!) and read positions in parallel.
  const positions: NftPosition[] = [];
  const perManagerResults = await Promise.all(
    managerTokenIds.map(async ({ manager, tokenIds }): Promise<NftPosition[]> => {
      const v = await classifyManager(
        provider, chainId, manager, tokenIds[0] ?? null, multicallAddress, signal,
      );
      if (v === null) return [];
      if (filterKind !== undefined && v.kind !== filterKind) return [];

      const posResults = await batchStaticCall(
        provider,
        tokenIds.map((id) => ({
          target: manager.positionManager,
          allowFailure: true,
          callData: encodeCall(v.nfpmIface, "positions", [id]),
        })),
        multicallAddress,
        { chunkSize: 25, signal },
      );

      const raw: Array<NormPos & { tokenId: bigint }> = [];
      for (let i = 0; i < tokenIds.length; i++) {
        const decoded = tryDecode<unknown[]>(
          v.nfpmIface, "positions", posResults[i].returnData, posResults[i].success,
        );
        if (decoded === null) continue;
        const mapped = v.mapPosition(decoded);
        if (mapped === null) continue;
        if (mapped.liquidity === 0n && mapped.tokensOwed0 === 0n && mapped.tokensOwed1 === 0n) continue;
        raw.push({ ...mapped, tokenId: tokenIds[i] });
      }
      if (raw.length === 0) return [];

      // 4. Deduplicate pool lookups AND fetch token metadata in parallel!
      const uniquePoolKeys = new Map<string, { args: unknown[] }>();
      const posPoolKey = raw.map((p) => {
        const key = `${p.token0.toLowerCase()}:${p.token1.toLowerCase()}:${p.poolKeyRaw ?? ""}`;
        if (!uniquePoolKeys.has(key)) uniquePoolKeys.set(key, { args: v.poolLookupArgs(p) });
        return key;
      });
      const poolKeyList = [...uniquePoolKeys.keys()];
      const poolCalls = poolKeyList.map((k) => ({
        target: manager.factory,
        allowFailure: true,
        callData: encodeCall(v.factoryIface, v.poolLookupFn, uniquePoolKeys.get(k)!.args),
      }));
      const tokenAddrs = raw.flatMap((p) => [p.token0, p.token1]);

      const [poolResults, metaMap] = await Promise.all([
        batchStaticCall(provider, poolCalls, multicallAddress, { chunkSize: 50, signal }),
        fetchTokenMetadata(provider, chainId, tokenAddrs, multicallAddress, signal),
      ]);

      const poolByKey = new Map<string, string>();
      const uniquePoolAddrs = new Set<string>();
      for (let i = 0; i < poolKeyList.length; i++) {
        const addr = tryDecode<string>(
          v.factoryIface, v.poolLookupFn, poolResults[i].returnData, poolResults[i].success,
        );
        if (addr && addr.toLowerCase() !== ZeroAddress) {
          poolByKey.set(poolKeyList[i], addr);
          uniquePoolAddrs.add(addr);
        }
      }
      if (uniquePoolAddrs.size === 0) return [];

      // 5. Deduplicated pool state reads (slot0 / globalState).
      const poolAddrList = [...uniquePoolAddrs];
      const stateCallData = encodeCall(v.poolStateIface, v.poolStateFn);
      const stateResults = await batchStaticCall(
        provider,
        poolAddrList.map((addr) => ({ target: addr, allowFailure: true, callData: stateCallData })),
        multicallAddress,
        { chunkSize: 50, signal },
      );
      const stateByPool = new Map<string, [bigint, bigint]>();
      for (let i = 0; i < poolAddrList.length; i++) {
        const decoded = tryDecode<[bigint, bigint]>(
          v.poolStateIface, v.poolStateFn, stateResults[i].returnData, stateResults[i].success,
        );
        if (decoded !== null) stateByPool.set(poolAddrList[i], decoded);
      }

      const out: NftPosition[] = [];
      for (let i = 0; i < raw.length; i++) {
        const p = raw[i];
        const poolAddr = poolByKey.get(posPoolKey[i]);
        if (!poolAddr) continue;
        const state = stateByPool.get(poolAddr);
        if (!state) continue;

        const m0 = metaMap.get(p.token0.toLowerCase());
        const m1 = metaMap.get(p.token1.toLowerCase());
        if (!m0 || m0.decimals === null || !m1 || m1.decimals === null) continue;

        const [sqrtPriceX96, tickRaw] = state;
        const currentTick = Number(tickRaw);
        const { amount0, amount1 } = getAmountsForLiquidity(sqrtPriceX96, p.tickLower, p.tickUpper, p.liquidity);

        out.push({
          type: "nft",
          kind: v.kind,
          chainId,
          positionManagerAddress: manager.positionManager,
          positionManagerLabel: manager.label,
          tokenId: p.tokenId,
          ...(p.feeTierBps !== undefined ? { feeTierBps: p.feeTierBps } : {}),
          ...(p.tickSpacing !== undefined ? { tickSpacing: p.tickSpacing } : {}),
          tickLower: p.tickLower,
          tickUpper: p.tickUpper,
          inRange: currentTick >= p.tickLower && currentTick < p.tickUpper,
          underlying: [
            toUnderlyingAmount(p.token0, m0.symbol, m0.decimals, amount0),
            toUnderlyingAmount(p.token1, m1.symbol, m1.decimals, amount1),
          ],
          uncollectedFees: [
            toUnderlyingAmount(p.token0, m0.symbol, m0.decimals, p.tokensOwed0),
            toUnderlyingAmount(p.token1, m1.symbol, m1.decimals, p.tokensOwed1),
          ],
        });
      }
      return out;
    }),
  );

  for (const list of perManagerResults) positions.push(...list);
  return positions;
}

export async function detectClPositions(opts: DetectClOptions): Promise<NftPosition[]> {
  return detectClPositionsInternal(opts);
}

export async function detectUniV3Positions(opts: DetectClOptions): Promise<NftPosition[]> {
  return detectClPositionsInternal(opts, "uniswap-v3-position");
}

export async function detectSlipstreamPositions(opts: DetectClOptions): Promise<NftPosition[]> {
  return detectClPositionsInternal(opts, "slipstream-position");
}

export async function detectAlgebraPositions(opts: DetectClOptions): Promise<NftPosition[]> {
  return detectClPositionsInternal(opts, "algebra-position");
}

export async function detectRamsesV3Positions(opts: DetectClOptions): Promise<NftPosition[]> {
  return detectClPositionsInternal(opts, "ramses-v3-position");
}

export async function detectAlgebraIntegralPositions(opts: DetectClOptions): Promise<NftPosition[]> {
  return detectClPositionsInternal(opts, "algebra-integral-position");
}
