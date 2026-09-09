// ─── Morpho Blue raw-market adapter ──────────────────────────────────────────────
// Values Morpho Blue isolated-market positions — raw entries in the
// singleton Morpho contract's `position(marketId, user)` mapping, NOT
// tokenized (MetaMorpho vault shares ARE ERC-4626 and already covered by
// erc4626Adapter.ts; this adapter is for the underlying raw markets those
// vaults deposit into, plus any wallet interacting with a market directly).
//
// Verified against morpho-org/morpho-blue's own IMorpho.sol (2026-07-03):
//   Position { supplyShares, borrowShares, collateral } — supplyShares/
//   borrowShares are share-based (convert via the market's total
//   assets/shares, same share-math pattern as an LP token); collateral is a
//   RAW amount (not shares) since Morpho Blue collateral isn't shared pro-
//   rata across depositors the way supply/borrow liquidity is.
//   Market { totalSupplyAssets, totalSupplyShares, totalBorrowAssets,
//   totalBorrowShares, lastUpdate, fee } — used purely for the shares→assets
//   conversion; NOT re-accrued here (matches the interface's own doc
//   comment: these fields exclude interest accrued since lastUpdate — fine
//   for portfolio display, not for execution).

import { Interface } from "ethers";
import type { Provider } from "ethers";
import { batchStaticCall, encodeCall, tryDecode, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
import { getMorphoBlueConfig } from "./morphoBlueMarkets.js";
import type { MorphoBluePosition, UnderlyingAmount } from "./types.js";

const MORPHO_IFACE = new Interface([
  "function position(bytes32 id, address user) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)",
  "function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)",
  "function idToMarketParams(bytes32 id) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)",
]);
const ERC20_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

export interface DetectMorphoBlueOptions {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  multicallAddress?: string | null;
}

/**
 * Discovers and values Morpho Blue raw-market positions across all seeded
 * markets on a chain. One `position()` call per seeded market — scales with
 * the number of seeded markets, not with a wallet's balance list.
 */
export async function detectMorphoBluePositions(opts: DetectMorphoBlueOptions): Promise<MorphoBluePosition[]> {
  const { provider, chainId, walletAddress } = opts;
  const multicallAddress = opts.multicallAddress ?? DEFAULT_MULTICALL3_ADDRESS;

  const config = getMorphoBlueConfig(chainId);
  if (config === null || config.markets.length === 0) return [];

  // 1. Cheap gate: position() for every seeded market in one batch.
  const positionCalls = config.markets.map((m) => ({
    target: config.morphoAddress, allowFailure: true,
    callData: encodeCall(MORPHO_IFACE, "position", [m.marketId, walletAddress]),
  }));
  const positionResults = await batchStaticCall(provider, positionCalls, multicallAddress);

  const active: { market: typeof config.markets[number]; supplyShares: bigint; borrowShares: bigint; collateral: bigint }[] = [];
  for (let i = 0; i < config.markets.length; i++) {
    const decoded = tryDecode<[bigint, bigint, bigint]>(MORPHO_IFACE, "position", positionResults[i].returnData, positionResults[i].success);
    if (decoded === null) continue;
    const [supplyShares, borrowShares, collateral] = decoded;
    if (supplyShares === 0n && borrowShares === 0n && collateral === 0n) continue;
    active.push({ market: config.markets[i], supplyShares, borrowShares, collateral });
  }
  if (active.length === 0) return [];

  // 2. Market totals (for share→asset conversion) + market params (token addrs).
  const marketCalls = active.map((a) => ({
    target: config.morphoAddress, allowFailure: true, callData: encodeCall(MORPHO_IFACE, "market", [a.market.marketId]),
  }));
  const paramsCalls = active.map((a) => ({
    target: config.morphoAddress, allowFailure: true, callData: encodeCall(MORPHO_IFACE, "idToMarketParams", [a.market.marketId]),
  }));
  const [marketResults, paramsResults] = await Promise.all([
    batchStaticCall(provider, marketCalls, multicallAddress),
    batchStaticCall(provider, paramsCalls, multicallAddress),
  ]);

  const enriched: {
    market: typeof config.markets[number]; supplyShares: bigint; borrowShares: bigint; collateral: bigint;
    totalSupplyAssets: bigint; totalSupplyShares: bigint; totalBorrowAssets: bigint; totalBorrowShares: bigint;
    loanToken: string; collateralToken: string;
  }[] = [];
  for (let i = 0; i < active.length; i++) {
    const mkt = tryDecode<[bigint, bigint, bigint, bigint, bigint, bigint]>(MORPHO_IFACE, "market", marketResults[i].returnData, marketResults[i].success);
    const params = tryDecode<[string, string, string, string, bigint]>(MORPHO_IFACE, "idToMarketParams", paramsResults[i].returnData, paramsResults[i].success);
    if (mkt === null || params === null) continue;
    enriched.push({
      ...active[i],
      totalSupplyAssets: mkt[0], totalSupplyShares: mkt[1], totalBorrowAssets: mkt[2], totalBorrowShares: mkt[3],
      loanToken: params[0], collateralToken: params[1],
    });
  }
  if (enriched.length === 0) return [];

  // 3. Token metadata for every distinct loanToken/collateralToken, deduped.
  const tokenAddrs = [...new Set(enriched.flatMap((e) => [e.loanToken, e.collateralToken]))];
  const metaCalls = tokenAddrs.flatMap((addr) => [
    { target: addr, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
    { target: addr, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
  ]);
  const metaResults = await batchStaticCall(provider, metaCalls, multicallAddress);
  const meta = new Map<string, { symbol: string; decimals: number }>();
  tokenAddrs.forEach((addr, i) => {
    const symbol = tryDecode<string>(ERC20_IFACE, "symbol", metaResults[i * 2].returnData, metaResults[i * 2].success) ?? "?";
    const dec = tryDecode<bigint>(ERC20_IFACE, "decimals", metaResults[i * 2 + 1].returnData, metaResults[i * 2 + 1].success);
    meta.set(addr, { symbol, decimals: dec !== null ? Number(dec) : 18 });
  });

  const mk = (addr: string, amt: bigint): UnderlyingAmount => {
    const m = meta.get(addr) ?? { symbol: "?", decimals: 18 };
    return { tokenAddress: addr, symbol: m.symbol, decimals: m.decimals, amountRaw: amt, amount: Number(amt) / 10 ** m.decimals };
  };

  const positions: MorphoBluePosition[] = [];
  for (const e of enriched) {
    const supplied = e.supplyShares > 0n && e.totalSupplyShares > 0n
      ? mk(e.loanToken, (e.supplyShares * e.totalSupplyAssets) / e.totalSupplyShares)
      : undefined;
    const debt = e.borrowShares > 0n && e.totalBorrowShares > 0n
      ? mk(e.loanToken, (e.borrowShares * e.totalBorrowAssets) / e.totalBorrowShares)
      : undefined;
    const collateral = e.collateral > 0n ? mk(e.collateralToken, e.collateral) : undefined;

    positions.push({
      type: "morpho-blue",
      kind: "morpho-blue-market",
      chainId,
      morphoAddress: config.morphoAddress,
      marketId: e.market.marketId,
      marketLabel: e.market.label,
      supplied,
      collateral,
      debt,
    });
  }

  return positions;
}
