// ─── Compound-III ("Comet") adapter ──────────────────────────────────────────────
// Values Compound V3 positions. Despite the name, Comet's architecture is
// NOT an extension of Compound V2 — it's one contract per base asset (not a
// Comptroller + many cTokens), so compoundV2Adapter.ts's interface probe
// (exchangeRateStored/underlying) never matches it; this needs its own
// adapter and seed list (compoundV3Markets.ts).
//
// Verified against compound-finance/comet's own CometCore.sol/CometStorage.sol
// (2026-07-03): a wallet's base-asset position is a single signed `principal`
// (positive = supplying, negative = borrowing, mutually exclusive) exposed
// via `balanceOf()` (supply side) / `borrowBalanceOf()` (borrow side, one of
// which is always zero); collateral is tracked per-asset in a
// `userCollateral(user, asset)` mapping, with the full list of supported
// collateral assets enumerable via `numAssets()` + `getAssetInfo(i)` — no
// per-collateral seed entries needed, the market is fully self-describing.

import { Interface } from "ethers";
import type { Provider } from "ethers";
import { batchStaticCall, encodeCall, tryDecode, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
import { getCompoundV3Markets } from "./compoundV3Markets.js";
import type { CompoundV3Position, UnderlyingAmount } from "./types.js";

const COMET_IFACE = new Interface([
  "function balanceOf(address owner) view returns (uint256)",
  "function borrowBalanceOf(address account) view returns (uint256)",
  "function baseToken() view returns (address)",
  "function numAssets() view returns (uint8)",
  "function getAssetInfo(uint8 i) view returns (tuple(uint8 offset, address asset, address priceFeed, uint64 scale, uint64 borrowCollateralFactor, uint64 liquidateCollateralFactor, uint64 liquidationFactor, uint128 supplyCap))",
  "function userCollateral(address, address) view returns (uint128 balance, uint128 _reserved)",
]);
const ERC20_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

export interface DetectCompoundV3Options {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  multicallAddress?: string | null;
}

/**
 * Discovers and values Compound V3 (Comet) positions across all seeded
 * markets on a chain. Each market's collateral asset list is fetched
 * on-chain (numAssets/getAssetInfo) — no per-collateral seeding needed.
 */
export async function detectCompoundV3Positions(opts: DetectCompoundV3Options): Promise<CompoundV3Position[]> {
  const { provider, chainId, walletAddress } = opts;
  const multicallAddress = opts.multicallAddress ?? DEFAULT_MULTICALL3_ADDRESS;

  const markets = getCompoundV3Markets(chainId);
  if (markets.length === 0) return [];

  // 1. Cheap gate: supply + borrow balance for every seeded market.
  const balanceCalls = markets.flatMap((m) => [
    { target: m.cometAddress, allowFailure: true, callData: encodeCall(COMET_IFACE, "balanceOf", [walletAddress]) },
    { target: m.cometAddress, allowFailure: true, callData: encodeCall(COMET_IFACE, "borrowBalanceOf", [walletAddress]) },
  ]);
  const balanceResults = await batchStaticCall(provider, balanceCalls, multicallAddress);

  const candidates: { market: typeof markets[number]; supplyRaw: bigint; borrowRaw: bigint }[] = [];
  for (let i = 0; i < markets.length; i++) {
    const supplyRaw = tryDecode<bigint>(COMET_IFACE, "balanceOf", balanceResults[i * 2].returnData, balanceResults[i * 2].success) ?? 0n;
    const borrowRaw = tryDecode<bigint>(COMET_IFACE, "borrowBalanceOf", balanceResults[i * 2 + 1].returnData, balanceResults[i * 2 + 1].success) ?? 0n;
    candidates.push({ market: markets[i], supplyRaw, borrowRaw });
  }

  // 2. For markets with any activity (supply/borrow) OR just to check
  //    collateral, we still need numAssets/getAssetInfo/baseToken per market
  //    that's plausibly in use — cheapest to just do it for every seeded
  //    market once (numAssets is tiny, ~5-15 collateral slots).
  const metaCalls = markets.flatMap((m) => [
    { target: m.cometAddress, allowFailure: true, callData: encodeCall(COMET_IFACE, "baseToken") },
    { target: m.cometAddress, allowFailure: true, callData: encodeCall(COMET_IFACE, "numAssets") },
  ]);
  const metaResults = await batchStaticCall(provider, metaCalls, multicallAddress);
  const marketMeta = markets.map((m, i) => ({
    baseToken: tryDecode<string>(COMET_IFACE, "baseToken", metaResults[i * 2].returnData, metaResults[i * 2].success),
    numAssets: tryDecode<bigint>(COMET_IFACE, "numAssets", metaResults[i * 2 + 1].returnData, metaResults[i * 2 + 1].success),
  }));

  // 3. Collateral asset addresses per market (getAssetInfo(i) for i < numAssets).
  const assetInfoCalls: { target: string; allowFailure: boolean; callData: string }[] = [];
  const assetInfoMarketIdx: number[] = [];
  markets.forEach((m, mi) => {
    const n = marketMeta[mi].numAssets;
    if (n === null) return;
    for (let i = 0; i < Number(n); i++) {
      assetInfoCalls.push({ target: m.cometAddress, allowFailure: true, callData: encodeCall(COMET_IFACE, "getAssetInfo", [i]) });
      assetInfoMarketIdx.push(mi);
    }
  });
  const assetInfoResults = assetInfoCalls.length > 0 ? await batchStaticCall(provider, assetInfoCalls, multicallAddress) : [];
  const collateralAssetsByMarket = new Map<number, string[]>();
  assetInfoResults.forEach((r, i) => {
    const info = tryDecode<[number, string]>(COMET_IFACE, "getAssetInfo", r.returnData, r.success);
    if (info === null) return;
    const mi = assetInfoMarketIdx[i];
    const list = collateralAssetsByMarket.get(mi) ?? [];
    list.push(info[1]); // asset address
    collateralAssetsByMarket.set(mi, list);
  });

  // 4. userCollateral(wallet, asset) for every (market, collateral-asset) pair.
  const collCalls: { target: string; allowFailure: boolean; callData: string }[] = [];
  const collIndexMap: { mi: number; asset: string }[] = [];
  markets.forEach((m, mi) => {
    for (const asset of collateralAssetsByMarket.get(mi) ?? []) {
      collCalls.push({ target: m.cometAddress, allowFailure: true, callData: encodeCall(COMET_IFACE, "userCollateral", [walletAddress, asset]) });
      collIndexMap.push({ mi, asset });
    }
  });
  const collResults = collCalls.length > 0 ? await batchStaticCall(provider, collCalls, multicallAddress) : [];
  const collateralByMarket = new Map<number, { asset: string; balance: bigint }[]>();
  collResults.forEach((r, i) => {
    const decoded = tryDecode<[bigint, bigint]>(COMET_IFACE, "userCollateral", r.returnData, r.success);
    if (decoded === null || decoded[0] === 0n) return;
    const { mi, asset } = collIndexMap[i];
    const list = collateralByMarket.get(mi) ?? [];
    list.push({ asset, balance: decoded[0] });
    collateralByMarket.set(mi, list);
  });

  // 5. Only keep markets with SOME activity (supply, borrow, or collateral).
  const activeIdx = markets.map((_, mi) => mi).filter((mi) =>
    candidates[mi].supplyRaw > 0n || candidates[mi].borrowRaw > 0n || (collateralByMarket.get(mi)?.length ?? 0) > 0);
  if (activeIdx.length === 0) return [];

  // 6. Token metadata for base tokens + every distinct collateral asset used.
  const tokenAddrs = [...new Set(activeIdx.flatMap((mi) => [
    marketMeta[mi].baseToken,
    ...(collateralByMarket.get(mi)?.map((c) => c.asset) ?? []),
  ].filter((a): a is string => a !== null)))];
  const tokenMetaCalls = tokenAddrs.flatMap((addr) => [
    { target: addr, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
    { target: addr, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
  ]);
  const tokenMetaResults = tokenMetaCalls.length > 0 ? await batchStaticCall(provider, tokenMetaCalls, multicallAddress) : [];
  const tokenMeta = new Map<string, { symbol: string; decimals: number }>();
  tokenAddrs.forEach((addr, i) => {
    const symbol = tryDecode<string>(ERC20_IFACE, "symbol", tokenMetaResults[i * 2].returnData, tokenMetaResults[i * 2].success) ?? "?";
    const dec = tryDecode<bigint>(ERC20_IFACE, "decimals", tokenMetaResults[i * 2 + 1].returnData, tokenMetaResults[i * 2 + 1].success);
    tokenMeta.set(addr, { symbol, decimals: dec !== null ? Number(dec) : 18 });
  });

  const mk = (addr: string, amt: bigint): UnderlyingAmount => {
    const m = tokenMeta.get(addr) ?? { symbol: "?", decimals: 18 };
    return { tokenAddress: addr, symbol: m.symbol, decimals: m.decimals, amountRaw: amt, amount: Number(amt) / 10 ** m.decimals };
  };

  const positions: CompoundV3Position[] = [];
  for (const mi of activeIdx) {
    const baseToken = marketMeta[mi].baseToken;
    if (baseToken === null) continue;
    const { supplyRaw, borrowRaw } = candidates[mi];
    const collList = collateralByMarket.get(mi) ?? [];

    positions.push({
      type: "compound-v3",
      kind: "compound-v3-comet",
      chainId,
      cometAddress: markets[mi].cometAddress,
      cometLabel: markets[mi].label,
      supplied: supplyRaw > 0n ? mk(baseToken, supplyRaw) : undefined,
      debt: borrowRaw > 0n ? mk(baseToken, borrowRaw) : undefined,
      collateral: collList.map((c) => mk(c.asset, c.balance)),
    });
  }

  return positions;
}
