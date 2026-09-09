// ─── Concentrated-liquidity NFT position adapter (Uniswap-V3 / Slipstream / Algebra / Algebra Integral / Ramses V3) ─
// Values CL positions held as NFTs. The read shapes differ BETWEEN CL families,
// so this module is parameterized by a `ClVariant` descriptor. Five variants
// ship today, all verified live + against official docs/source (2026-07-03):
//
//   - "uniswap-v3": pool key = fee (uint24); positions() 12 fields, key@4,
//     ticks@5/6; getPool(a,b,uint24 fee); slot0() (7-field). Covers Uniswap
//     V3 + interface-identical forks (PancakeSwap V3, SushiSwap V3, AlienBase V3).
//   - "slipstream": pool key = tickSpacing (int24); positions() 12 fields,
//     key@4, ticks@5/6; getPool(a,b,int24 tickSpacing); slot0() (6-field).
//     Covers Aerodrome/Velodrome Slipstream.
//   - "algebra": NO pool key; positions() 11 fields, ticks@4/5, liq@6,
//     owed@9/10; poolByPair(a,b); globalState() (read leading 2 fields only,
//     robust across Algebra V1/Integral). Covers Camelot V3, QuickSwap V3, THENA.
//   - "algebra-integral": NO pool key; positions() 12 fields (restores
//     leading nonce/operator + an always-zero key@4), ticks@5/6, liq@7,
//     owed@10/11; poolByPair(a,b); globalState(). Covers Hydrex Integral,
//     Kittenswap Algebra. Confirmed across 2 independent live deployments.
//   - "ramses-v3": pool key = tickSpacing (int24), SAME selector as
//     Slipstream's getPool — but positions() is only 10 fields, no leading
//     nonce/operator (token0,token1,tickSpacing,tickLower,tickUpper,liquidity,
//     feeGrowth0,feeGrowth1,owed0,owed1). Verified verbatim against
//     RamsesExchange/ramses-v3-contracts' and PharaohExchange/pharaoh-contracts'
//     own RamsesV3PositionManager.sol (byte-identical source). Covers Ramses V3
//     and Pharaoh V3 (Shadow Exchange is presumed same family, unconfirmed).
//
// AUTO-VARIANT-CLASSIFICATION: there is ONE seed list (`clPositionManagers.ts`)
// of {positionManager, factory} pairs per chain — NOT pre-sorted by variant.
// `classifyManager` probes each factory's pool-lookup selector via multicall.
// Two selectors are ambiguous on their own: `getPool(a,b,int24)` matches BOTH
// Slipstream and Ramses V3 (identical calldata, since Solidity selectors are
// derived from name+input-types only), and `poolByPair(a,b)` matches both
// Algebra V1 and Algebra Integral. For those, classifyManager additionally
// samples one real minted position (via ERC-721Enumerable) and checks the
// RAW WORD COUNT of positions()'s return data to disambiguate — 12 words vs
// 10 for the tickSpacing-key group, 11 vs 12 for the no-key group. The final
// classification is cached per factory, so this sampling runs once per
// process per factory regardless of how many wallets/managers are scanned.
//
// The generic core (`detectClPositions`) runs one loop; each variant supplies
// its `positions()` ABI + a `mapPosition` (tuple → normalized fields), its
// factory pool-lookup call, and its pool state getter. Tick math
// (`getAmountsForLiquidity`) is identical across all variants. Adding a CL
// family = one more `ClVariant` descriptor + (if its selector collides with
// an existing one) a word-count disambiguation branch.
//
// Discovery assumes ERC-721Enumerable (`balanceOf` + `tokenOfOwnerByIndex`);
// a non-enumerable fork yields zero (fail-safe). Log-scanning is a fast-follow.

import { Interface } from "ethers";
import type { Provider } from "ethers";
import { batchStaticCall, encodeCall, tryDecode, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
import { getClPositionManagers, type ClPositionManagerEntry } from "./clPositionManagers.js";
import { getAmountsForLiquidity } from "./tickMath.js";
import type { NftPosition, UnderlyingAmount } from "./types.js";

const ERC20_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

/** Normalized position fields — the common shape every variant maps into. */
interface NormPos {
  token0: string;
  token1: string;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
  /** Raw pool key for the factory lookup (fee or tickSpacing). Undefined for
   *  Algebra (poolByPair takes no key). */
  poolKeyRaw?: number;
  /** Display fields — exactly one is set per variant (or neither, for Algebra). */
  feeTierBps?: number;
  tickSpacing?: number;
}

interface ClVariant {
  kind: NftPosition["kind"];
  nfpmIface: Interface;       // balanceOf, tokenOfOwnerByIndex, positions
  factoryIface: Interface;    // getPool(a,b,key) OR poolByPair(a,b)
  poolLookupFn: string;       // "getPool" | "poolByPair"
  poolStateIface: Interface;  // slot0() | globalState() — reads leading (sqrtPriceX96, tick)
  poolStateFn: string;        // "slot0" | "globalState"
  /** Map a decoded positions() tuple → normalized fields (or null to skip). */
  mapPosition: (raw: unknown[]) => NormPos | null;
  /** Factory pool-lookup args for a normalized position. */
  poolLookupArgs: (p: NormPos) => unknown[];
  /** Dummy args for the classification probe — must encode to valid calldata
   *  for this variant's pool-lookup selector; the pair need not exist
   *  on-chain (a zero-address result still proves the selector matched). */
  classifyArgs: unknown[];
}

// ethers v6 decodes every Solidity int/uint (incl. int24/uint24) as bigint;
// small tick/key fields are Number()-converted (safe: |tick| ≤ 887272).
const n = (v: unknown) => Number(v as bigint);

// Placeholder addresses for the classification probe. These never need to be
// real tokens — a factory's pool-lookup getter is a pure mapping read that
// returns address(0) for an unknown pair; what we're testing is whether the
// FUNCTION SELECTOR matches (call succeeds at all), not whether a pool exists.
const DUMMY_TOKEN_A = "0x00000000000000000000000000000000000000A1";
const DUMMY_TOKEN_B = "0x00000000000000000000000000000000000000A2";

const UNISWAP_V3_VARIANT: ClVariant = {
  kind: "uniswap-v3-position",
  nfpmIface: new Interface([
    "function balanceOf(address owner) view returns (uint256)",
    "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256 tokenId)",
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
    "function balanceOf(address owner) view returns (uint256)",
    "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256 tokenId)",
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
    "function balanceOf(address owner) view returns (uint256)",
    "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256 tokenId)",
    // Algebra V1: 11 fields, uint88 nonce, NO fee/key; ticks@4/5, liq@6, owed@9/10.
    "function positions(uint256 tokenId) view returns (uint88 nonce, address operator, address token0, address token1, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  ]),
  factoryIface: new Interface(["function poolByPair(address tokenA, address tokenB) view returns (address pool)"]),
  poolLookupFn: "poolByPair",
  // Read only the leading (sqrtPriceX96, tick) — robust across Algebra V1/Integral.
  poolStateIface: new Interface(["function globalState() view returns (uint160 sqrtPriceX96, int24 tick)"]),
  poolStateFn: "globalState",
  mapPosition: (r) => ({
    token0: r[2] as string, token1: r[3] as string,
    tickLower: n(r[4]), tickUpper: n(r[5]), liquidity: r[6] as bigint,
    tokensOwed0: r[9] as bigint, tokensOwed1: r[10] as bigint,
    // no poolKeyRaw (poolByPair needs none), no fee/tickSpacing (dynamic fee)
  }),
  poolLookupArgs: (p) => [p.token0, p.token1],
  classifyArgs: [DUMMY_TOKEN_A, DUMMY_TOKEN_B],
};

const ALGEBRA_INTEGRAL_VARIANT: ClVariant = {
  kind: "algebra-integral-position",
  nfpmIface: new Interface([
    "function balanceOf(address owner) view returns (uint256)",
    "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256 tokenId)",
    // Algebra Integral: 12 fields (unlike V1's 11) — restores a leading
    // nonce/operator pair AND a key field@4 (always 0, poolByPair needs no
    // key — just padding), shifting ticks to 5/6, liq to 7, owed to 10/11.
    // Confirmed via raw word-count + field decode against 2 independent live
    // deployments (Hydrex/Base, Kittenswap/HyperEVM) that agreed byte-for-byte.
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
    "function balanceOf(address owner) view returns (uint256)",
    "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256 tokenId)",
    // Ramses V3 / Pharaoh V3: 10 fields, NO nonce/operator — verified verbatim
    // against RamsesV3PositionManager.sol in both RamsesExchange/ramses-v3-contracts
    // and PharaohExchange/pharaoh-contracts (byte-identical source).
    "function positions(uint256 tokenId) view returns (address token0, address token1, int24 tickSpacing, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  ]),
  factoryIface: new Interface(["function getPool(address tokenA, address tokenB, int24 tickSpacing) view returns (address pool)"]),
  poolLookupFn: "getPool",
  // RamsesV3Pool.slot0() is a 7-field struct (matches standard Uniswap V3's
  // shape, just declared with uint24 feeProtocol instead of uint8) — reading
  // only the leading 2 fields is robust regardless of that difference.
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

const VARIANTS: ClVariant[] = [UNISWAP_V3_VARIANT, SLIPSTREAM_VARIANT, ALGEBRA_VARIANT, ALGEBRA_INTEGRAL_VARIANT, RAMSES_V3_VARIANT];

/** Classification result cache, keyed by factory address (lowercase) — a
 *  factory's variant never changes, so this is safe to cache for the
 *  lifetime of the process across every wallet/chain scan. */
const classifyCache = new Map<string, ClVariant | null>();

/**
 * Probes a factory contract to determine which CL variant it implements.
 * Three DISTINCT selectors are tried: `getPool(a,b,uint24)` (Uniswap-V3-only),
 * `getPool(a,b,int24)` (Slipstream OR Ramses V3 — identical calldata), and
 * `poolByPair(a,b)` (Algebra V1 OR Algebra Integral — likewise identical).
 * The two ambiguous groups are resolved by sampling one real minted
 * position's `positions()` word count (see `samplePositionsWordCount`).
 */
async function classifyManager(
  provider: Provider,
  manager: ClPositionManagerEntry,
  multicallAddress: string | null,
): Promise<ClVariant | null> {
  const cacheKey = manager.factory.toLowerCase();
  if (classifyCache.has(cacheKey)) return classifyCache.get(cacheKey)!;
  const match = await classifyManagerUncached(provider, manager, multicallAddress);
  classifyCache.set(cacheKey, match);
  return match;
}

async function classifyManagerUncached(
  provider: Provider,
  manager: ClPositionManagerEntry,
  multicallAddress: string | null,
): Promise<ClVariant | null> {
  const { factory, positionManager } = manager;
  const calls = [
    { target: factory, allowFailure: true, callData: encodeCall(UNISWAP_V3_VARIANT.factoryIface, "getPool", UNISWAP_V3_VARIANT.classifyArgs) },
    { target: factory, allowFailure: true, callData: encodeCall(SLIPSTREAM_VARIANT.factoryIface, "getPool", SLIPSTREAM_VARIANT.classifyArgs) },
    { target: factory, allowFailure: true, callData: encodeCall(ALGEBRA_VARIANT.factoryIface, "poolByPair", ALGEBRA_VARIANT.classifyArgs) },
  ];
  const results = await batchStaticCall(provider, calls, multicallAddress);
  const uniV3Ok = tryDecode<string>(UNISWAP_V3_VARIANT.factoryIface, "getPool", results[0]?.returnData ?? "0x", results[0]?.success ?? false) !== null;
  const tickSpacingKeyOk = tryDecode<string>(SLIPSTREAM_VARIANT.factoryIface, "getPool", results[1]?.returnData ?? "0x", results[1]?.success ?? false) !== null;
  const noKeyOk = tryDecode<string>(ALGEBRA_VARIANT.factoryIface, "poolByPair", results[2]?.returnData ?? "0x", results[2]?.success ?? false) !== null;

  if (uniV3Ok) return UNISWAP_V3_VARIANT;
  if (!tickSpacingKeyOk && !noKeyOk) return null; // no known selector matched

  const words = await samplePositionsWordCount(provider, positionManager, multicallAddress);
  if (words === null) return null; // no minted positions to sample, or non-enumerable

  if (tickSpacingKeyOk) {
    if (words === 12) return SLIPSTREAM_VARIANT;
    if (words === 10) return RAMSES_V3_VARIANT;
    return null; // unrecognized tickSpacing-keyed shape
  }
  // noKeyOk
  if (words === 11) return ALGEBRA_VARIANT;
  if (words === 12) return ALGEBRA_INTEGRAL_VARIANT;
  return null; // unrecognized no-key shape
}

/** Samples one real minted position (via ERC-721Enumerable) and returns the
 *  raw word count of its `positions()` return data, used to disambiguate CL
 *  variants that share an identical factory pool-lookup selector. Returns
 *  `null` if the manager has no minted tokens or isn't enumerable. */
const SAMPLE_IFACE = new Interface([
  "function totalSupply() view returns (uint256)",
  "function tokenByIndex(uint256 index) view returns (uint256)",
  "function positions(uint256 tokenId)", // inputs only — used for encodeFunctionData, never decoded
]);

async function samplePositionsWordCount(
  provider: Provider,
  positionManager: string,
  multicallAddress: string | null,
): Promise<number | null> {
  const [totalResult] = await batchStaticCall(provider, [
    { target: positionManager, allowFailure: true, callData: encodeCall(SAMPLE_IFACE, "totalSupply") },
  ], multicallAddress);
  const total = tryDecode<bigint>(SAMPLE_IFACE, "totalSupply", totalResult.returnData, totalResult.success);
  if (total === null || total === 0n) return null;

  const [idxResult] = await batchStaticCall(provider, [
    { target: positionManager, allowFailure: true, callData: encodeCall(SAMPLE_IFACE, "tokenByIndex", [total - 1n]) },
  ], multicallAddress);
  const tokenId = tryDecode<bigint>(SAMPLE_IFACE, "tokenByIndex", idxResult.returnData, idxResult.success);
  if (tokenId === null) return null;

  const [posResult] = await batchStaticCall(provider, [
    { target: positionManager, allowFailure: true, callData: encodeCall(SAMPLE_IFACE, "positions", [tokenId]) },
  ], multicallAddress);
  if (!posResult.success || posResult.returnData === "0x") return null;
  return (posResult.returnData.length - 2) / 64;
}

export interface DetectClOptions {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  multicallAddress?: string | null;
  /** Cap NFTs scanned per position manager. Also chunks the positions()
   *  multicall so an oversized aggregate3 can't exceed a node's limit. */
  maxPositionsPerManager?: number;
}

/**
 * Detects concentrated-liquidity NFT positions across ALL classified CL
 * variants (Uniswap-V3 / Slipstream / Algebra) in one pass over the unified
 * `clPositionManagers.ts` seed list — each manager is auto-classified (see
 * `classifyManager`) rather than requiring pre-sorting into per-variant files.
 */
export async function detectClPositions(opts: DetectClOptions): Promise<NftPosition[]> {
  const { provider, chainId, walletAddress } = opts;
  const multicallAddress = opts.multicallAddress ?? DEFAULT_MULTICALL3_ADDRESS;
  const maxPer = opts.maxPositionsPerManager ?? 40;

  const managers = getClPositionManagers(chainId);
  if (managers.length === 0) return []; // no seed entries for this chain — graceful no-op

  const positions: NftPosition[] = [];

  for (const manager of managers) {
    const v = await classifyManager(provider, manager, multicallAddress);
    if (v === null) continue; // factory doesn't match any known CL variant — skip, don't guess

    // 1. NFT count for the wallet.
    const [balanceResult] = await batchStaticCall(provider, [
      { target: manager.positionManager, allowFailure: true, callData: encodeCall(v.nfpmIface, "balanceOf", [walletAddress]) },
    ], multicallAddress);
    const count = tryDecode<bigint>(v.nfpmIface, "balanceOf", balanceResult.returnData, balanceResult.success);
    if (count === null || count === 0n) continue;
    const total = Math.min(Number(count), maxPer);

    // 2. Enumerate tokenIds.
    const idxCalls = Array.from({ length: total }, (_, i) => ({
      target: manager.positionManager, allowFailure: true,
      callData: encodeCall(v.nfpmIface, "tokenOfOwnerByIndex", [walletAddress, i]),
    }));
    const idxResults = await batchStaticCall(provider, idxCalls, multicallAddress);
    const tokenIds = idxResults
      .map((r) => tryDecode<bigint>(v.nfpmIface, "tokenOfOwnerByIndex", r.returnData, r.success))
      .filter((id): id is bigint => id !== null);
    if (tokenIds.length === 0) continue;

    // 3. Read + normalize each position (chunked to keep the aggregate3 small).
    const posResults = await chunkedBatch(provider, tokenIds.map((id) => ({
      target: manager.positionManager, allowFailure: true, callData: encodeCall(v.nfpmIface, "positions", [id]),
    })), multicallAddress);

    const raw: (NormPos & { tokenId: bigint })[] = [];
    for (let i = 0; i < tokenIds.length; i++) {
      const decoded = tryDecode<unknown[]>(v.nfpmIface, "positions", posResults[i].returnData, posResults[i].success);
      if (decoded === null) continue;
      const mapped = v.mapPosition(decoded as unknown[]);
      if (mapped === null) continue;
      if (mapped.liquidity === 0n && mapped.tokensOwed0 === 0n && mapped.tokensOwed1 === 0n) continue; // closed
      raw.push({ ...mapped, tokenId: tokenIds[i] });
    }
    if (raw.length === 0) continue;

    // 4. Resolve pools, then read state (slot0/globalState).
    const poolResults = await chunkedBatch(provider, raw.map((p) => ({
      target: manager.factory, allowFailure: true, callData: encodeCall(v.factoryIface, v.poolLookupFn, v.poolLookupArgs(p)),
    })), multicallAddress);
    const poolAddresses = poolResults.map((r) => tryDecode<string>(v.factoryIface, v.poolLookupFn, r.returnData, r.success));

    const stateIndexMap: number[] = [];
    const stateCalls = poolAddresses.reduce<{ target: string; allowFailure: boolean; callData: string }[]>((calls, addr, i) => {
      if (addr) { stateIndexMap.push(i); calls.push({ target: addr, allowFailure: true, callData: encodeCall(v.poolStateIface, v.poolStateFn) }); }
      return calls;
    }, []);
    const stateResults = stateCalls.length > 0 ? await chunkedBatch(provider, stateCalls, multicallAddress) : [];
    const stateByPos = new Map<number, { success: boolean; returnData: string }>();
    stateIndexMap.forEach((rawIdx, callIdx) => stateByPos.set(rawIdx, stateResults[callIdx]));

    // 5. Token metadata (symbol/decimals), deduped.
    const tokenAddrs = [...new Set(raw.flatMap((p) => [p.token0, p.token1]))];
    const metaResults = await chunkedBatch(provider, tokenAddrs.flatMap((addr) => [
      { target: addr, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
      { target: addr, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
    ]), multicallAddress);
    const meta = new Map<string, { symbol: string; decimals: number }>();
    tokenAddrs.forEach((addr, i) => {
      const symbol = tryDecode<string>(ERC20_IFACE, "symbol", metaResults[i * 2].returnData, metaResults[i * 2].success) ?? "?";
      const dec = tryDecode<bigint>(ERC20_IFACE, "decimals", metaResults[i * 2 + 1].returnData, metaResults[i * 2 + 1].success);
      meta.set(addr, { symbol, decimals: dec !== null ? Number(dec) : 18 });
    });

    // 6. Assemble. State getter's leading 2 fields (sqrtPriceX96, tick) are
    //    common to slot0/globalState across all variants.
    for (let i = 0; i < raw.length; i++) {
      const p = raw[i];
      if (!poolAddresses[i]) continue;
      const st = stateByPos.get(i);
      if (!st) continue;
      const decoded = tryDecode<[bigint, bigint]>(v.poolStateIface, v.poolStateFn, st.returnData, st.success);
      if (decoded === null) continue;
      const [sqrtPriceX96, tickRaw] = decoded;
      const currentTick = Number(tickRaw);

      const m0 = meta.get(p.token0) ?? { symbol: "?", decimals: 18 };
      const m1 = meta.get(p.token1) ?? { symbol: "?", decimals: 18 };
      const { amount0, amount1 } = getAmountsForLiquidity(sqrtPriceX96, p.tickLower, p.tickUpper, p.liquidity);

      const mk = (addr: string, m: { symbol: string; decimals: number }, amt: bigint): UnderlyingAmount =>
        ({ tokenAddress: addr, symbol: m.symbol, decimals: m.decimals, amountRaw: amt, amount: Number(amt) / 10 ** m.decimals });

      positions.push({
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
        underlying: [mk(p.token0, m0, amount0), mk(p.token1, m1, amount1)],
        uncollectedFees: [mk(p.token0, m0, p.tokensOwed0), mk(p.token1, m1, p.tokensOwed1)],
      });
    }
  }

  return positions;
}

/** Chunk a batch of read calls so a single Multicall3 aggregate3 never gets so
 *  large it exceeds a node's response/gas limit (the false-empty trap). ~25/batch. */
async function chunkedBatch(
  provider: Provider,
  calls: { target: string; allowFailure: boolean; callData: string }[],
  multicallAddress: string | null,
  chunkSize = 25,
): Promise<{ success: boolean; returnData: string }[]> {
  if (calls.length <= chunkSize) return batchStaticCall(provider, calls, multicallAddress);
  const out: { success: boolean; returnData: string }[] = [];
  for (let i = 0; i < calls.length; i += chunkSize) {
    out.push(...(await batchStaticCall(provider, calls.slice(i, i + chunkSize), multicallAddress)));
  }
  return out;
}

// ─── Back-compat convenience wrappers ────────────────────────────────────────
// `detectClPositions` already auto-classifies and returns every variant in
// one pass; these filter its result by `kind` for callers that only want one
// family. Classification is cached per factory, so calling more than one of
// these (or `discoverPositions`, which no longer needs them — see below)
// costs at most one extra multicall per never-before-seen factory.

/** Uniswap-V3-style CL positions (Uniswap V3 + interface-identical forks). */
export async function detectUniV3Positions(opts: DetectClOptions): Promise<NftPosition[]> {
  return (await detectClPositions(opts)).filter((p) => p.kind === "uniswap-v3-position");
}

/** Slipstream-style CL positions (Aerodrome / Velodrome Slipstream). */
export async function detectSlipstreamPositions(opts: DetectClOptions): Promise<NftPosition[]> {
  return (await detectClPositions(opts)).filter((p) => p.kind === "slipstream-position");
}

/** Algebra-style CL positions (Camelot V3 + Algebra forks). */
export async function detectAlgebraPositions(opts: DetectClOptions): Promise<NftPosition[]> {
  return (await detectClPositions(opts)).filter((p) => p.kind === "algebra-position");
}

/** Ramses-V3-style CL positions (Ramses V3, Pharaoh V3). */
export async function detectRamsesV3Positions(opts: DetectClOptions): Promise<NftPosition[]> {
  return (await detectClPositions(opts)).filter((p) => p.kind === "ramses-v3-position");
}

/** Algebra-Integral-style CL positions (Hydrex Integral, Kittenswap Algebra). */
export async function detectAlgebraIntegralPositions(opts: DetectClOptions): Promise<NftPosition[]> {
  return (await detectClPositions(opts)).filter((p) => p.kind === "algebra-integral-position");
}
