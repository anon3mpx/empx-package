// ─── Curve-style stableswap adapter ─────────────────────────────────────────────
// Auto-detects + values Curve Finance pools and their widely-forked stableswap
// design. Zero seed list, same "probe any candidate ERC-20" pattern as the
// ERC-4626/Aave/UniV2-LP adapters — Curve pools are commonly self-referential
// (the pool contract IS the LP token, an ERC-20 you hold directly), verified
// live against EmpX's own integrated Curve pools (2026-07-02).
//
// Interface note: Curve has two historical coin-index ABI variants —
// `coins(uint256)` (newer factory/stableswap-ng pools) and `coins(int128)`
// (older Vyper pools). We try uint256 first, fall back to int128. There is
// no reliable `N_COINS()` getter across all variants, so we probe `coins(0..7)`
// in one Multicall (Curve's historical max pool size) and stop collecting at
// the first revert — this IS the detection signal (a non-Curve token will fail
// at i=0 already).
//
// Valuation: pro-rata share of each underlying balance — `balances(i) *
// userBalance / totalSupply` — the same technique as the V2-LP adapter.
// HONEST CAVEAT #1: this is an approximation for a StableSwap-invariant pool
// (exact only when the pool sits at its peg/equilibrium; a Curve pool that's
// skewed away from balance will have per-coin amounts that this slightly
// misrepresents). Fine for portfolio display, NOT for redemption/execution
// math — same class of tradeoff as the V3 tick-math approximation.
// HONEST CAVEAT #2 (metapools): a Curve METAPOOL's "coin" can itself be
// another Curve pool's LP token (e.g. a USD metapool holding "2CRV," the
// base 2pool's LP token) rather than a plain stablecoin. This adapter
// reports that nested LP token as a named underlying but does NOT
// recursively unwrap it into ITS OWN underlying assets. Verified live
// (2026-07-02): Arbitrum's "Curve.fi Factory USD Metapool: MIM" pool holds
// MIM + 2CRV — 2CRV shows up as-is, not decomposed further. Fast-follow:
// feed any underlying that itself passes `probeCoins()` back through this
// same detector recursively.

import { Interface } from "ethers";
import type { Provider } from "ethers";
import { batchStaticCall, encodeCall, tryDecode, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
import type { CandidateToken, FungiblePosition, UnderlyingAmount } from "./types.js";

const MAX_COINS_PROBED = 8; // Curve's historical max pool size (e.g. some older metapools)

const POOL_IFACE_U256 = new Interface([
  "function coins(uint256) view returns (address)",
  "function balances(uint256) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function symbol() view returns (string)",
]);
const POOL_IFACE_I128 = new Interface([
  "function coins(int128) view returns (address)",
  "function balances(int128) view returns (uint256)",
]);
const ERC20_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

export interface DetectCurveOptions {
  provider: Provider;
  chainId: number;
  candidates: CandidateToken[];
  multicallAddress?: string | null;
}

interface CoinIndexVariant { iface: Interface; indexType: "uint256" | "int128"; }

async function probeCoins(
  provider: Provider,
  address: string,
  multicallAddress: string | null,
): Promise<{ variant: CoinIndexVariant; coins: string[] } | null> {
  for (const variant of [
    { iface: POOL_IFACE_U256, indexType: "uint256" as const },
    { iface: POOL_IFACE_I128, indexType: "int128" as const },
  ]) {
    const calls = Array.from({ length: MAX_COINS_PROBED }, (_, i) => ({
      target: address,
      allowFailure: true,
      callData: encodeCall(variant.iface, "coins", [i]),
    }));
    const results = await batchStaticCall(provider, calls, multicallAddress);
    const coins: string[] = [];
    for (let i = 0; i < MAX_COINS_PROBED; i++) {
      const coin = tryDecode<string>(
        variant.iface,
        "coins",
        results[i]?.returnData ?? "0x",
        results[i]?.success ?? false,
      );
      if (coin === null) break; // first revert = end of coin list (or wrong variant if i===0)
      coins.push(coin);
    }
    if (coins.length >= 2) return { variant, coins }; // a real pool has >=2 coins
  }
  return null;
}

export async function detectCurvePositions(
  opts: DetectCurveOptions,
): Promise<FungiblePosition[]> {
  const { provider, chainId, candidates } = opts;
  const multicallAddress = opts.multicallAddress ?? DEFAULT_MULTICALL3_ADDRESS;
  if (candidates.length === 0) return [];

  const positions: FungiblePosition[] = [];

  for (const candidate of candidates) {
    const probed = await probeCoins(provider, candidate.address, multicallAddress);
    if (probed === null) continue; // not a Curve-style pool

    const { variant, coins } = probed;
    const balCalls = coins.map((_, i) => ({
      target: candidate.address, allowFailure: true,
      callData: encodeCall(variant.iface, "balances", [i]),
    }));
    const tsCall = { target: candidate.address, allowFailure: true, callData: encodeCall(POOL_IFACE_U256, "totalSupply") };
    const symCall = { target: candidate.address, allowFailure: true, callData: encodeCall(POOL_IFACE_U256, "symbol") };
    const metaCalls = coins.flatMap((addr) => [
      { target: addr, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
      { target: addr, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
    ]);

    const results = await batchStaticCall(provider, [...balCalls, tsCall, symCall, ...metaCalls], multicallAddress);
    const balances = coins.map((_, i) => tryDecode<bigint>(variant.iface, "balances", results[i].returnData, results[i].success));
    const totalSupply = tryDecode<bigint>(POOL_IFACE_U256, "totalSupply", results[coins.length].returnData, results[coins.length].success);
    const poolSymbol = tryDecode<string>(POOL_IFACE_U256, "symbol", results[coins.length + 1].returnData, results[coins.length + 1].success);

    if (totalSupply === null || totalSupply === 0n || balances.some((b) => b === null)) continue;

    const metaBase = coins.length + 2;
    const underlying: UnderlyingAmount[] = coins.map((addr, i) => {
      const symbol = tryDecode<string>(ERC20_IFACE, "symbol", results[metaBase + i * 2].returnData, results[metaBase + i * 2].success) ?? "?";
      const decimalsRaw = tryDecode<bigint>(ERC20_IFACE, "decimals", results[metaBase + i * 2 + 1].returnData, results[metaBase + i * 2 + 1].success);
      const decimals = decimalsRaw !== null ? Number(decimalsRaw) : 18;
      const shareRaw = (balances[i]! * candidate.balanceRaw) / totalSupply!;
      return { tokenAddress: addr, symbol, decimals, amountRaw: shareRaw, amount: Number(shareRaw) / 10 ** decimals };
    });

    positions.push({
      type: "fungible",
      kind: "curve-pool",
      chainId,
      positionTokenAddress: candidate.address,
      positionTokenSymbol: poolSymbol ?? `Curve ${underlying.map((u) => u.symbol).join("/")}`,
      positionTokenDecimals: 18,
      balanceRaw: candidate.balanceRaw,
      balance: Number(candidate.balanceRaw) / 10 ** 18,
      underlying,
    });
  }

  return positions;
}
