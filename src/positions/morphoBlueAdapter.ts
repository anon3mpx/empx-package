// ─── Morpho Blue raw-market adapter ──────────────────────────────────────────────
import { Interface, ZeroAddress, type Provider } from "ethers";
import { batchStaticCall, encodeCall, resolveMulticallAddress, tryDecode } from "./multicall.js";
import { fetchTokenMetadata, toUnderlyingAmount } from "./shared.js";
import { getMorphoBlueConfig } from "./morphoBlueMarkets.js";
import type { MorphoBluePosition, UnderlyingAmount } from "./types.js";

const MORPHO_IFACE = new Interface([
  "function position(bytes32 id, address user) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)",
  "function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)",
  "function idToMarketParams(bytes32 id) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)",
]);

export interface DetectMorphoBlueOptions {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  multicallAddress?: string | null;
  signal?: AbortSignal;
}

export async function detectMorphoBluePositions(opts: DetectMorphoBlueOptions): Promise<MorphoBluePosition[]> {
  const { provider, chainId, walletAddress, signal } = opts;
  const multicallAddress = resolveMulticallAddress(opts.multicallAddress);

  const config = getMorphoBlueConfig(chainId);
  if (config === null || config.markets.length === 0) return [];

  // 1. Cheap gate: position() for every seeded market in 1 batch.
  const positionResults = await batchStaticCall(
    provider,
    config.markets.map((m) => ({
      target: config.morphoAddress,
      allowFailure: true,
      callData: encodeCall(MORPHO_IFACE, "position", [m.marketId, walletAddress]),
    })),
    multicallAddress,
    { signal },
  );

  const active: Array<{
    market: typeof config.markets[number];
    supplyShares: bigint;
    borrowShares: bigint;
    collateral: bigint;
  }> = [];
  for (let i = 0; i < config.markets.length; i++) {
    const decoded = tryDecode<[bigint, bigint, bigint]>(
      MORPHO_IFACE, "position", positionResults[i].returnData, positionResults[i].success,
    );
    if (decoded === null) continue;
    const [supplyShares, borrowShares, collateral] = decoded;
    if (supplyShares === 0n && borrowShares === 0n && collateral === 0n) continue;
    active.push({ market: config.markets[i], supplyShares, borrowShares, collateral });
  }
  if (active.length === 0) return [];

  // 2. Merged single batch for market() + idToMarketParams().
  const marketAndParamsCalls = active.flatMap((a) => [
    { target: config.morphoAddress, allowFailure: true, callData: encodeCall(MORPHO_IFACE, "market", [a.market.marketId]) },
    { target: config.morphoAddress, allowFailure: true, callData: encodeCall(MORPHO_IFACE, "idToMarketParams", [a.market.marketId]) },
  ]);
  const marketAndParamsResults = await batchStaticCall(provider, marketAndParamsCalls, multicallAddress, { signal });

  const enriched: Array<{
    market: typeof config.markets[number];
    supplyShares: bigint;
    borrowShares: bigint;
    collateral: bigint;
    totalSupplyAssets: bigint;
    totalSupplyShares: bigint;
    totalBorrowAssets: bigint;
    totalBorrowShares: bigint;
    loanToken: string;
    collateralToken: string;
  }> = [];
  for (let i = 0; i < active.length; i++) {
    const mkt = tryDecode<[bigint, bigint, bigint, bigint, bigint, bigint]>(
      MORPHO_IFACE, "market", marketAndParamsResults[i * 2].returnData, marketAndParamsResults[i * 2].success,
    );
    const params = tryDecode<[string, string, string, string, bigint]>(
      MORPHO_IFACE, "idToMarketParams", marketAndParamsResults[i * 2 + 1].returnData, marketAndParamsResults[i * 2 + 1].success,
    );
    if (mkt === null || params === null) continue;
    enriched.push({
      ...active[i],
      totalSupplyAssets: mkt[0], totalSupplyShares: mkt[1],
      totalBorrowAssets: mkt[2], totalBorrowShares: mkt[3],
      loanToken: params[0], collateralToken: params[1],
    });
  }
  if (enriched.length === 0) return [];

  // 3. Deduplicated/cached token metadata (fetchTokenMetadata skips ZeroAddress idle markets).
  const metaMap = await fetchTokenMetadata(
    provider,
    chainId,
    enriched.flatMap((e) => [e.loanToken, e.collateralToken]),
    multicallAddress,
    signal,
  );

  const mk = (addr: string, amt: bigint): UnderlyingAmount | undefined => {
    if (addr.toLowerCase() === ZeroAddress) return undefined;
    const m = metaMap.get(addr.toLowerCase());
    if (!m || m.decimals === null) return undefined;
    return toUnderlyingAmount(addr, m.symbol, m.decimals, amt);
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
    if (!supplied && !debt && !collateral) continue;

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
