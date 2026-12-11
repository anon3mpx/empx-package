// ─── Curve-style stableswap adapter ─────────────────────────────────────────────
// Batched across ALL candidates in 1 Step-1 probe (coins(uint256 0) + coins(int128 0))
// instead of 2*N sequential per-candidate multicalls.

import { Interface, type Provider } from "ethers";
import { batchStaticCall, encodeCall, resolveMulticallAddress, tryDecode } from "./multicall.js";
import { ERC20_IFACE, fetchTokenMetadata, toHumanAmount, toUnderlyingAmount } from "./shared.js";
import type { CandidateToken, FungiblePosition, UnderlyingAmount } from "./types.js";

const MAX_COINS_PROBED = 8;

const POOL_IFACE_U256 = new Interface([
  "function coins(uint256) view returns (address)",
  "function balances(uint256) view returns (uint256)",
]);
const POOL_IFACE_I128 = new Interface([
  "function coins(int128) view returns (address)",
  "function balances(int128) view returns (uint256)",
]);

const COINS_U256_0 = encodeCall(POOL_IFACE_U256, "coins", [0]);
const COINS_I128_0 = encodeCall(POOL_IFACE_I128, "coins", [0]);
const TOTAL_SUPPLY_DATA = encodeCall(ERC20_IFACE, "totalSupply");
const SYMBOL_DATA = encodeCall(ERC20_IFACE, "symbol");

export interface DetectCurveOptions {
  provider: Provider;
  chainId: number;
  candidates: CandidateToken[];
  multicallAddress?: string | null;
  signal?: AbortSignal;
}

export async function detectCurvePositions(
  opts: DetectCurveOptions,
): Promise<FungiblePosition[]> {
  const { provider, chainId, candidates, signal } = opts;
  const multicallAddress = resolveMulticallAddress(opts.multicallAddress);
  if (candidates.length === 0) return [];

  // Round 1: probe coins(0) for both ABI variants across ALL candidates in 1 batch.
  const probeCalls = candidates.flatMap((c) => [
    { target: c.address, allowFailure: true, callData: COINS_U256_0 },
    { target: c.address, allowFailure: true, callData: COINS_I128_0 },
  ]);
  const probeResults = await batchStaticCall(provider, probeCalls, multicallAddress, { signal });

  interface MatchedPool {
    candidate: CandidateToken;
    iface: Interface;
    coin0: string;
  }
  const matched: MatchedPool[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const u256Coin = tryDecode<string>(
      POOL_IFACE_U256, "coins", probeResults[i * 2].returnData, probeResults[i * 2].success,
    );
    if (u256Coin !== null) {
      matched.push({ candidate: candidates[i], iface: POOL_IFACE_U256, coin0: u256Coin });
      continue;
    }
    const i128Coin = tryDecode<string>(
      POOL_IFACE_I128, "coins", probeResults[i * 2 + 1].returnData, probeResults[i * 2 + 1].success,
    );
    if (i128Coin !== null) {
      matched.push({ candidate: candidates[i], iface: POOL_IFACE_I128, coin0: i128Coin });
    }
  }
  if (matched.length === 0) return [];

  // Round 2: for matched pools only, fetch coins(1..7) + totalSupply + symbol in 1 batch.
  const stride = (MAX_COINS_PROBED - 1) + 2;
  const round2Calls = matched.flatMap((m) => [
    ...Array.from({ length: MAX_COINS_PROBED - 1 }, (_, k) => ({
      target: m.candidate.address,
      allowFailure: true,
      callData: encodeCall(m.iface, "coins", [k + 1]),
    })),
    { target: m.candidate.address, allowFailure: true, callData: TOTAL_SUPPLY_DATA },
    { target: m.candidate.address, allowFailure: true, callData: SYMBOL_DATA },
  ]);
  const round2Results = await batchStaticCall(provider, round2Calls, multicallAddress, { signal });

  interface PoolWithCoins {
    candidate: CandidateToken;
    iface: Interface;
    coins: string[];
    totalSupply: bigint;
    poolSymbol: string | null;
  }
  const pools: PoolWithCoins[] = [];
  for (let i = 0; i < matched.length; i++) {
    const base = i * stride;
    const m = matched[i];
    const coins = [m.coin0];
    for (let k = 0; k < MAX_COINS_PROBED - 1; k++) {
      const coin = tryDecode<string>(
        m.iface, "coins", round2Results[base + k].returnData, round2Results[base + k].success,
      );
      if (coin === null) break;
      coins.push(coin);
    }
    if (coins.length < 2) continue;

    const tsRes = round2Results[base + MAX_COINS_PROBED - 1];
    const symRes = round2Results[base + MAX_COINS_PROBED];
    const totalSupply = tryDecode<bigint>(ERC20_IFACE, "totalSupply", tsRes.returnData, tsRes.success);
    if (totalSupply === null || totalSupply === 0n) continue;
    const poolSymbol = tryDecode<string>(ERC20_IFACE, "symbol", symRes.returnData, symRes.success);
    pools.push({ candidate: m.candidate, iface: m.iface, coins, totalSupply, poolSymbol });
  }
  if (pools.length === 0) return [];

  // Round 3: fetch balances(0..k-1) + deduplicated/cached token metadata in parallel.
  const balCalls = pools.flatMap((p) =>
    p.coins.map((_, idx) => ({
      target: p.candidate.address,
      allowFailure: true,
      callData: encodeCall(p.iface, "balances", [idx]),
    })),
  );
  const allCoinAddrs = pools.flatMap((p) => p.coins);
  const [balResults, metaMap] = await Promise.all([
    batchStaticCall(provider, balCalls, multicallAddress, { signal }),
    fetchTokenMetadata(provider, chainId, allCoinAddrs, multicallAddress, signal),
  ]);

  const positions: FungiblePosition[] = [];
  let balCursor = 0;
  for (const pool of pools) {
    const balances: Array<bigint | null> = [];
    for (let k = 0; k < pool.coins.length; k++) {
      const res = balResults[balCursor++];
      balances.push(tryDecode<bigint>(pool.iface, "balances", res.returnData, res.success));
    }
    if (balances.some((b) => b === null)) continue;

    const underlying: UnderlyingAmount[] = [];
    let allDecimalsValid = true;
    for (let k = 0; k < pool.coins.length; k++) {
      const addr = pool.coins[k];
      const meta = metaMap.get(addr.toLowerCase());
      if (!meta || meta.decimals === null) {
        allDecimalsValid = false;
        break;
      }
      const shareRaw = (balances[k]! * pool.candidate.balanceRaw) / pool.totalSupply;
      underlying.push(toUnderlyingAmount(addr, meta.symbol, meta.decimals, shareRaw));
    }
    if (!allDecimalsValid || underlying.length === 0) continue;

    positions.push({
      type: "fungible",
      kind: "curve-pool",
      chainId,
      positionTokenAddress: pool.candidate.address,
      positionTokenSymbol: pool.poolSymbol ?? `Curve ${underlying.map((u) => u.symbol).join("/")}`,
      positionTokenDecimals: 18,
      balanceRaw: pool.candidate.balanceRaw,
      balance: toHumanAmount(pool.candidate.balanceRaw, 18),
      underlying,
    });
  }

  return positions;
}
