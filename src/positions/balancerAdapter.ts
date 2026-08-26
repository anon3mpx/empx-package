// ─── Balancer-style Vault adapter (V2 and V3 forks) ─────────────────────────────
// Discovers + values Balancer Pool Token (BPT) positions. Unlike the plain
// Uniswap-V2 LP adapter (2 tokens, reserves read straight off the pair), a
// Balancer-style pool's tokens/balances live in a separate singleton Vault
// contract and a pool can hold N tokens (weighted/stable/composable pools),
// so discovery needs the chain's seeded vault address(es) — see
// balancerConfig.ts — even though the pool (BPT) itself is still discovered
// by probing the wallet's own candidate ERC-20 balances (no pool seed list).
//
// V2 flow: candidate.getPoolId() -> vault.getPoolTokens(poolId).
// V3 flow: vault.getPoolTokenInfo(candidate) directly (no poolId).
// Both: pro-rata share = tokenBalance[i] * bptBalance / bpt.totalSupply()
// (same approximation the Uniswap-V2 LP adapter uses — fine for portfolio
// display, not settlement-grade for composable-stable pools with a
// pre-minted BPT supply quirk).

import { Interface } from "ethers";
import type { Provider } from "ethers";
import { batchStaticCall, encodeCall, tryDecode, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
import { getBalancerConfig } from "./balancerConfig.js";
import type { CandidateToken, FungiblePosition, UnderlyingAmount } from "./types.js";

const BPT_IFACE = new Interface([
  "function getPoolId() view returns (bytes32)",
  "function totalSupply() view returns (uint256)",
  "function symbol() view returns (string)",
]);
const VAULT_V2_IFACE = new Interface([
  "function getPoolTokens(bytes32 poolId) view returns (address[] tokens, uint256[] balances, uint256 lastChangeBlock)",
]);
const VAULT_V3_IFACE = new Interface([
  "function getPoolTokenInfo(address pool) view returns (address[] tokens, tuple(uint8 tokenType, address rateProvider, bool paysYieldFees)[] tokenInfo, uint256[] balancesRaw, uint256[] lastBalancesLiveScaled18)",
]);
const ERC20_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

export interface DetectBalancerOptions {
  provider: Provider;
  chainId: number;
  candidates: CandidateToken[];
  multicallAddress?: string | null;
}

export async function detectBalancerPositions(
  opts: DetectBalancerOptions,
): Promise<FungiblePosition[]> {
  const { provider, chainId, candidates } = opts;
  const multicallAddress = opts.multicallAddress ?? DEFAULT_MULTICALL3_ADDRESS;
  const vaults = getBalancerConfig(chainId);
  if (candidates.length === 0 || vaults.length === 0) return [];

  const v2Vaults = vaults.filter((v) => v.version === "v2");
  const v3Vaults = vaults.filter((v) => v.version === "v3");

  // Step 1: for every candidate, probe the BPT shape (getPoolId/totalSupply/symbol)
  // for V2, and probe every V3 vault's getPoolTokenInfo directly.
  const bptProbeCalls = candidates.flatMap((c) => [
    { target: c.address, allowFailure: true, callData: encodeCall(BPT_IFACE, "getPoolId") },
    { target: c.address, allowFailure: true, callData: encodeCall(BPT_IFACE, "totalSupply") },
    { target: c.address, allowFailure: true, callData: encodeCall(BPT_IFACE, "symbol") },
  ]);
  const v3ProbeCalls = candidates.flatMap((c) =>
    v3Vaults.map((v) => ({
      target: v.vaultAddress, allowFailure: true,
      callData: encodeCall(VAULT_V3_IFACE, "getPoolTokenInfo", [c.address]),
    })),
  );
  const [bptProbeResults, v3ProbeResults] = await Promise.all([
    batchStaticCall(provider, bptProbeCalls, multicallAddress),
    v3Vaults.length > 0 ? batchStaticCall(provider, v3ProbeCalls, multicallAddress) : Promise.resolve([]),
  ]);

  interface V2Candidate { candidate: CandidateToken; poolId: string; totalSupply: bigint; bptSymbol: string | null }
  interface V3Candidate { candidate: CandidateToken; vault: string; tokens: string[]; balances: bigint[]; totalSupply: bigint; bptSymbol: string | null }

  const v2Candidates: V2Candidate[] = [];
  const v3Candidates: V3Candidate[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const base = i * 3;
    const poolId = tryDecode<string>(BPT_IFACE, "getPoolId", bptProbeResults[base].returnData, bptProbeResults[base].success);
    const totalSupply = tryDecode<bigint>(BPT_IFACE, "totalSupply", bptProbeResults[base + 1].returnData, bptProbeResults[base + 1].success);
    const bptSymbol = tryDecode<string>(BPT_IFACE, "symbol", bptProbeResults[base + 2].returnData, bptProbeResults[base + 2].success);

    if (poolId !== null && totalSupply !== null && totalSupply > 0n && v2Vaults.length > 0) {
      // Sanity check: a genuine Balancer poolId's first 20 bytes equal the pool's own address.
      // poolId is "0x" + 64 hex chars (32 bytes); the first 20 bytes are hex chars [2, 42).
      const poolIdAddress = "0x" + poolId.slice(2, 42);
      if (poolIdAddress.toLowerCase() === candidates[i].address.toLowerCase()) {
        v2Candidates.push({ candidate: candidates[i], poolId, totalSupply, bptSymbol });
      }
    }

    for (let vIdx = 0; vIdx < v3Vaults.length; vIdx++) {
      const result = v3ProbeResults[i * v3Vaults.length + vIdx];
      const decoded = tryDecode<[string[], unknown, bigint[], bigint[]]>(
        VAULT_V3_IFACE, "getPoolTokenInfo", result.returnData, result.success,
      );
      if (decoded === null || totalSupply === null || totalSupply === 0n) continue;
      v3Candidates.push({
        candidate: candidates[i], vault: v3Vaults[vIdx].vaultAddress,
        tokens: decoded[0], balances: decoded[2], totalSupply, bptSymbol,
      });
      break; // a BPT belongs to exactly one vault; stop at the first match
    }
  }

  if (v2Candidates.length === 0 && v3Candidates.length === 0) return [];

  // Step 2: for V2 candidates, fetch getPoolTokens(poolId) from every configured
  // V2 vault (cheap — allowFailure; only the pool's real vault will succeed).
  const v2PoolTokensCalls = v2Candidates.flatMap((c) =>
    v2Vaults.map((v) => ({
      target: v.vaultAddress, allowFailure: true,
      callData: encodeCall(VAULT_V2_IFACE, "getPoolTokens", [c.poolId]),
    })),
  );
  const v2PoolTokensResults = v2Vaults.length > 0
    ? await batchStaticCall(provider, v2PoolTokensCalls, multicallAddress)
    : [];

  interface ResolvedV2 { v2: V2Candidate; tokens: string[]; balances: bigint[] }
  const resolvedV2: ResolvedV2[] = [];
  for (let i = 0; i < v2Candidates.length; i++) {
    for (let vIdx = 0; vIdx < v2Vaults.length; vIdx++) {
      const result = v2PoolTokensResults[i * v2Vaults.length + vIdx];
      const decoded = tryDecode<[string[], bigint[], bigint]>(
        VAULT_V2_IFACE, "getPoolTokens", result.returnData, result.success,
      );
      if (decoded === null) continue;
      resolvedV2.push({ v2: v2Candidates[i], tokens: decoded[0], balances: decoded[1] });
      break;
    }
  }

  // Step 3: fetch underlying-token metadata (symbol/decimals) for every
  // resolved pool's constituent tokens (excluding the BPT's own address, in
  // case a composable-stable pool self-references itself in the list).
  type Resolved = { candidate: CandidateToken; totalSupply: bigint; bptSymbol: string | null; tokens: string[]; balances: bigint[] };
  const allResolved: Resolved[] = [
    ...resolvedV2.map((r) => ({
      candidate: r.v2.candidate, totalSupply: r.v2.totalSupply, bptSymbol: r.v2.bptSymbol,
      tokens: r.tokens, balances: r.balances,
    })),
    ...v3Candidates.map((r) => ({
      candidate: r.candidate, totalSupply: r.totalSupply, bptSymbol: r.bptSymbol,
      tokens: r.tokens, balances: r.balances,
    })),
  ];
  if (allResolved.length === 0) return [];

  const metaCalls = allResolved.flatMap((r) =>
    r.tokens.flatMap((t) => [
      { target: t, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
      { target: t, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
    ]),
  );
  const metaResults = await batchStaticCall(provider, metaCalls, multicallAddress);

  const positions: FungiblePosition[] = [];
  let cursor = 0;
  for (const r of allResolved) {
    // Composable-stable-style pools list the BPT itself as one of the pool's
    // own "tokens", holding a huge pre-minted ("phantom") balance that never
    // circulates. totalSupply() includes that phantom amount, so dividing by
    // raw totalSupply() silently rounds every real holder's share to ~0
    // (confirmed live against a real PHUX Bridged Stable Pool holder — every
    // underlying amount came back 0 before this fix). Subtracting the
    // self-held balance recovers the true circulating supply; this is a
    // no-op for plain weighted pools (no self-reference token, nothing to
    // subtract).
    const selfHeldBalance = r.tokens.findIndex((t) => t.toLowerCase() === r.candidate.address.toLowerCase());
    const effectiveSupply = selfHeldBalance >= 0 ? r.totalSupply - r.balances[selfHeldBalance] : r.totalSupply;
    if (effectiveSupply <= 0n) continue;

    const underlying: UnderlyingAmount[] = [];
    for (let t = 0; t < r.tokens.length; t++) {
      const symResult = metaResults[cursor];
      const decResult = metaResults[cursor + 1];
      cursor += 2;
      if (r.tokens[t].toLowerCase() === r.candidate.address.toLowerCase()) continue; // skip BPT self-reference
      const symbol = tryDecode<string>(ERC20_IFACE, "symbol", symResult.returnData, symResult.success);
      const decimalsRaw = tryDecode<bigint>(ERC20_IFACE, "decimals", decResult.returnData, decResult.success);
      if (decimalsRaw === null) continue;
      const decimals = Number(decimalsRaw);
      const amountRaw = (r.balances[t] * r.candidate.balanceRaw) / effectiveSupply;
      underlying.push({
        tokenAddress: r.tokens[t], symbol: symbol ?? "?", decimals,
        amountRaw, amount: Number(amountRaw) / 10 ** decimals,
      });
    }
    if (underlying.length === 0) continue;

    positions.push({
      type: "fungible",
      kind: "balancer-bpt",
      chainId,
      positionTokenAddress: r.candidate.address,
      positionTokenSymbol: r.bptSymbol ?? "BPT",
      positionTokenDecimals: 18, // Balancer BPTs are conventionally 18 decimals
      balanceRaw: r.candidate.balanceRaw,
      balance: Number(r.candidate.balanceRaw) / 10 ** 18,
      underlying,
    });
  }

  return positions;
}
