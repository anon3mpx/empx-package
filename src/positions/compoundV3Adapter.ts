// ─── Compound-III ("Comet") adapter ──────────────────────────────────────────────
// Uses `userBasic(wallet)` (principal + assetsIn collateral bitmask) as a
// single-round gate: wallets with 0 Comet activity finish in 1 RPC instead of 4.
// Static market config (baseToken + collateral asset list) is cached per market.

import { Interface, type Provider } from "ethers";
import { batchStaticCall, encodeCall, resolveMulticallAddress, tryDecode, unwrapProvider } from "./multicall.js";
import { fetchTokenMetadata, toUnderlyingAmount } from "./shared.js";
import { getCompoundV3Markets } from "./compoundV3Markets.js";
import type { CompoundV3Position, UnderlyingAmount } from "./types.js";

const COMET_IFACE = new Interface([
  "function userBasic(address account) view returns (int104 principal, uint64 baseTrackingIndex, uint64 baseTrackingAccrued, uint16 assetsIn, uint8 _reserved)",
  "function balanceOf(address owner) view returns (uint256)",
  "function borrowBalanceOf(address account) view returns (uint256)",
  "function baseToken() view returns (address)",
  "function numAssets() view returns (uint8)",
  "function getAssetInfo(uint8 i) view returns (tuple(uint8 offset, address asset, address priceFeed, uint64 scale, uint64 borrowCollateralFactor, uint64 liquidateCollateralFactor, uint64 liquidationFactor, uint128 supplyCap))",
  "function userCollateral(address, address) view returns (uint128 balance, uint128 _reserved)",
]);

interface CachedCometMarketMeta {
  baseToken: string;
  collateralAssets: string[];
}

const marketMetaCacheByProvider = new WeakMap<Provider, Map<string, CachedCometMarketMeta>>();

function getMarketMetaCache(provider: Provider): Map<string, CachedCometMarketMeta> {
  const keyProvider = unwrapProvider(provider);
  let map = marketMetaCacheByProvider.get(keyProvider);
  if (!map) {
    map = new Map<string, CachedCometMarketMeta>();
    marketMetaCacheByProvider.set(keyProvider, map);
  }
  return map;
}

export interface DetectCompoundV3Options {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  multicallAddress?: string | null;
  signal?: AbortSignal;
}

export async function detectCompoundV3Positions(opts: DetectCompoundV3Options): Promise<CompoundV3Position[]> {
  const { provider, chainId, walletAddress, signal } = opts;
  const multicallAddress = resolveMulticallAddress(opts.multicallAddress);
  const marketMetaCache = getMarketMetaCache(provider);

  const markets = getCompoundV3Markets(chainId);
  if (markets.length === 0) return [];

  // 1. Single-call gate per market via userBasic(wallet): tells us BOTH
  //    base principal (!= 0) AND whether any collateral bit is set (assetsIn != 0).
  const userBasicData = encodeCall(COMET_IFACE, "userBasic", [walletAddress]);
  const gateResults = await batchStaticCall(
    provider,
    markets.map((m) => ({ target: m.cometAddress, allowFailure: true, callData: userBasicData })),
    multicallAddress,
    { signal },
  );

  interface ActiveMarket {
    index: number;
    hasPrincipal: boolean;
    assetsIn: number;
  }
  const activeMarkets: ActiveMarket[] = [];
  for (let i = 0; i < markets.length; i++) {
    const basic = tryDecode<[bigint, bigint, bigint, bigint, bigint]>(
      COMET_IFACE, "userBasic", gateResults[i].returnData, gateResults[i].success,
    );
    if (basic === null) continue;
    const principal = basic[0];
    const assetsIn = Number(basic[3]);
    if (principal === 0n && assetsIn === 0) continue;
    activeMarkets.push({ index: i, hasPrincipal: principal !== 0n, assetsIn });
  }
  if (activeMarkets.length === 0) return [];

  // 2. Load static market metadata (baseToken + collateral assets) for active
  //    markets not yet in cache, in parallel with exact accrued balanceOf/borrowBalanceOf.
  const uncachedIndices = activeMarkets
    .map((a) => a.index)
    .filter((mi) => !marketMetaCache.has(`${chainId}:${markets[mi].cometAddress.toLowerCase()}`));

  const balanceCalls = activeMarkets.flatMap((a) => [
    { target: markets[a.index].cometAddress, allowFailure: true, callData: encodeCall(COMET_IFACE, "balanceOf", [walletAddress]) },
    { target: markets[a.index].cometAddress, allowFailure: true, callData: encodeCall(COMET_IFACE, "borrowBalanceOf", [walletAddress]) },
  ]);

  const uncachedMetaCalls = uncachedIndices.flatMap((mi) => [
    { target: markets[mi].cometAddress, allowFailure: true, callData: encodeCall(COMET_IFACE, "baseToken") },
    { target: markets[mi].cometAddress, allowFailure: true, callData: encodeCall(COMET_IFACE, "numAssets") },
  ]);

  const [balanceResults, uncachedMetaResults] = await Promise.all([
    batchStaticCall(provider, balanceCalls, multicallAddress, { signal }),
    uncachedMetaCalls.length > 0
      ? batchStaticCall(provider, uncachedMetaCalls, multicallAddress, { signal })
      : Promise.resolve([]),
  ]);

  if (uncachedIndices.length > 0) {
    const assetInfoCalls: Array<{ target: string; allowFailure: boolean; callData: string }> = [];
    const metaDrafts: Array<{ mi: number; baseToken: string; count: number; offset: number }> = [];
    for (let u = 0; u < uncachedIndices.length; u++) {
      const mi = uncachedIndices[u];
      const baseToken = tryDecode<string>(
        COMET_IFACE, "baseToken", uncachedMetaResults[u * 2].returnData, uncachedMetaResults[u * 2].success,
      );
      const numAssets = tryDecode<bigint>(
        COMET_IFACE, "numAssets", uncachedMetaResults[u * 2 + 1].returnData, uncachedMetaResults[u * 2 + 1].success,
      );
      if (baseToken === null || numAssets === null) continue;
      const count = Number(numAssets);
      metaDrafts.push({ mi, baseToken, count, offset: assetInfoCalls.length });
      for (let i = 0; i < count; i++) {
        assetInfoCalls.push({
          target: markets[mi].cometAddress,
          allowFailure: true,
          callData: encodeCall(COMET_IFACE, "getAssetInfo", [i]),
        });
      }
    }
    const assetInfoResults = assetInfoCalls.length > 0
      ? await batchStaticCall(provider, assetInfoCalls, multicallAddress, { signal })
      : [];
    for (const draft of metaDrafts) {
      const collateralAssets: string[] = [];
      for (let i = 0; i < draft.count; i++) {
        const res = assetInfoResults[draft.offset + i];
        const info = tryDecode<[number, string]>(COMET_IFACE, "getAssetInfo", res.returnData, res.success);
        if (info !== null) collateralAssets.push(info[1]);
      }
      marketMetaCache.set(`${chainId}:${markets[draft.mi].cometAddress.toLowerCase()}`, {
        baseToken: draft.baseToken,
        collateralAssets,
      });
    }
  }

  // 3. Query userCollateral ONLY for set bit offsets in `assetsIn`.
  const collCalls: Array<{ target: string; allowFailure: boolean; callData: string }> = [];
  const collMap: Array<{ activePos: number; asset: string }> = [];
  for (let aIdx = 0; aIdx < activeMarkets.length; aIdx++) {
    const a = activeMarkets[aIdx];
    const meta = marketMetaCache.get(`${chainId}:${markets[a.index].cometAddress.toLowerCase()}`);
    if (!meta || a.assetsIn === 0) continue;
    for (let bit = 0; bit < meta.collateralAssets.length; bit++) {
      if ((a.assetsIn & (1 << bit)) === 0) continue;
      const asset = meta.collateralAssets[bit];
      collCalls.push({
        target: markets[a.index].cometAddress,
        allowFailure: true,
        callData: encodeCall(COMET_IFACE, "userCollateral", [walletAddress, asset]),
      });
      collMap.push({ activePos: aIdx, asset });
    }
  }

  const collResults = collCalls.length > 0
    ? await batchStaticCall(provider, collCalls, multicallAddress, { signal })
    : [];
  const collateralByActive = new Map<number, Array<{ asset: string; balance: bigint }>>();
  for (let i = 0; i < collResults.length; i++) {
    const decoded = tryDecode<[bigint, bigint]>(
      COMET_IFACE, "userCollateral", collResults[i].returnData, collResults[i].success,
    );
    if (decoded === null || decoded[0] === 0n) continue;
    const { activePos, asset } = collMap[i];
    const list = collateralByActive.get(activePos) ?? [];
    list.push({ asset, balance: decoded[0] });
    collateralByActive.set(activePos, list);
  }

  // 4. Fetch deduplicated/cached token metadata for active markets.
  const tokenAddrs: string[] = [];
  for (let aIdx = 0; aIdx < activeMarkets.length; aIdx++) {
    const meta = marketMetaCache.get(`${chainId}:${markets[activeMarkets[aIdx].index].cometAddress.toLowerCase()}`);
    if (meta) tokenAddrs.push(meta.baseToken);
    for (const c of collateralByActive.get(aIdx) ?? []) tokenAddrs.push(c.asset);
  }
  const tokenMeta = await fetchTokenMetadata(provider, chainId, tokenAddrs, multicallAddress, signal);

  const buildAmount = (addr: string, amt: bigint): UnderlyingAmount | null => {
    const m = tokenMeta.get(addr.toLowerCase());
    if (!m || m.decimals === null) return null;
    return toUnderlyingAmount(addr, m.symbol, m.decimals, amt);
  };

  const positions: CompoundV3Position[] = [];
  for (let aIdx = 0; aIdx < activeMarkets.length; aIdx++) {
    const mi = activeMarkets[aIdx].index;
    const meta = marketMetaCache.get(`${chainId}:${markets[mi].cometAddress.toLowerCase()}`);
    if (!meta) continue;

    const supplyRaw = tryDecode<bigint>(
      COMET_IFACE, "balanceOf", balanceResults[aIdx * 2].returnData, balanceResults[aIdx * 2].success,
    ) ?? 0n;
    const borrowRaw = tryDecode<bigint>(
      COMET_IFACE, "borrowBalanceOf", balanceResults[aIdx * 2 + 1].returnData, balanceResults[aIdx * 2 + 1].success,
    ) ?? 0n;
    const collList = collateralByActive.get(aIdx) ?? [];
    if (supplyRaw === 0n && borrowRaw === 0n && collList.length === 0) continue;

    const supplied = supplyRaw > 0n ? buildAmount(meta.baseToken, supplyRaw) ?? undefined : undefined;
    const debt = borrowRaw > 0n ? buildAmount(meta.baseToken, borrowRaw) ?? undefined : undefined;
    const collateral = collList
      .map((c) => buildAmount(c.asset, c.balance))
      .filter((x): x is UnderlyingAmount => x !== null);
    if (!supplied && !debt && collateral.length === 0) continue;

    positions.push({
      type: "compound-v3",
      kind: "compound-v3-comet",
      chainId,
      cometAddress: markets[mi].cometAddress,
      cometLabel: markets[mi].label,
      supplied,
      debt,
      collateral,
    });
  }

  return positions;
}
