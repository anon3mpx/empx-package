// ─── Sovryn Dex adapter (Bancor-fork AMM — "Converter" + pool-token model) ──────
// Sovryn's DEX (sovryn-swap-network, a fork of Bancor's oracle-based-amm) is
// architecturally unlike every other AMM this SDK covers: reserves live in a
// per-pool "Converter" contract (not a shared vault), and the LP receipt is
// looked up via an ownership chain rather than embedded in the pool itself.
// Confirmed on-chain (2026-07-04) against Sovryn's own ConverterRegistry
// (0x31A0F8400c75d52FdB413372233F28E3bdFB1c06, from Sovryn-subgraph's own
// RSK.mainnet.json config) that BOTH of these shapes coexist among its 14 pools:
//
//   1. PLAIN pools (e.g. "(WR)BTC/SOV"): the "anchor" IS the LP token itself
//      (a SmartToken, standard ERC20). `anchor.owner()` = the Converter
//      directly. Proportional multi-token claim, like a Uniswap-V2 pair but
//      with N reserves: `share = balance / totalSupply`, applied to every
//      `connectorTokens(i)` / `reserveBalance(token)` pair.
//   2. MULTI-ASSET pools (e.g. "sUSDrBTC"): the "anchor" is a non-ERC20
//      PoolTokensContainer holding SEPARATE per-reserve pool tokens
//      (`container.poolTokens()`). Each pool token is a SINGLE-SIDED claim
//      on only ITS OWN reserve — `poolToken.owner()` = the container (not
//      the Converter); `container.owner()` = the Converter. The pool token's
//      index in `poolTokens()` matches its reserve's index in the
//      Converter's `connectorTokens()` (verified: idx 0 = WRBTC pool token
//      <-> connectorTokens(0) = WRBTC; idx 1 = DOC pool token <->
//      connectorTokens(1) = DOC, for the sUSDrBTC pool).
//
// Detection: a candidate is a Sovryn LP token if `owner()` resolves to
// something that is EITHER a Converter (has `connectorTokenCount()` and its
// own `anchor()` round-trips back to the candidate) OR a PoolTokensContainer
// (has `poolTokens()` that includes the candidate, and ITS `owner()` is the
// real Converter). Zero seed list — probes any candidate ERC-20 balance.

import { Interface } from "ethers";
import type { Provider } from "ethers";
import { batchStaticCall, encodeCall, tryDecode, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
import type { CandidateToken, FungiblePosition, UnderlyingAmount } from "./types.js";

const OWNED_IFACE = new Interface(["function owner() view returns (address)"]);
const ERC20_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
]);
const CONVERTER_IFACE = new Interface([
  "function anchor() view returns (address)",
  "function connectorTokenCount() view returns (uint16)",
  "function connectorTokens(uint256) view returns (address)",
  "function reserveBalance(address) view returns (uint256)",
]);
const CONTAINER_IFACE = new Interface(["function poolTokens() view returns (address[])"]);

export interface DetectSovrynDexOptions {
  provider: Provider;
  chainId: number;
  candidates: CandidateToken[];
  multicallAddress?: string | null;
}

export async function detectSovrynDexPositions(
  opts: DetectSovrynDexOptions,
): Promise<FungiblePosition[]> {
  const { provider, chainId, candidates } = opts;
  const multicallAddress = opts.multicallAddress ?? DEFAULT_MULTICALL3_ADDRESS;
  if (candidates.length === 0) return [];

  // Round 1: probe owner() for every candidate.
  const ownerCalls = candidates.map((c) => ({
    target: c.address, allowFailure: true, callData: encodeCall(OWNED_IFACE, "owner"),
  }));
  const ownerResults = await batchStaticCall(provider, ownerCalls, multicallAddress);
  const owners = ownerResults.map((r) => tryDecode<string>(OWNED_IFACE, "owner", r.returnData, r.success));

  const withOwner = candidates
    .map((c, i) => ({ candidate: c, owner: owners[i] }))
    .filter((x): x is { candidate: CandidateToken; owner: string } => x.owner !== null);
  if (withOwner.length === 0) return [];

  // Round 2: probe the owner as BOTH a plain Converter (anchor + connectorTokenCount)
  // and a PoolTokensContainer (poolTokens + its own owner) — exactly one path resolves.
  const round2Calls = withOwner.flatMap((x) => [
    { target: x.owner, allowFailure: true, callData: encodeCall(CONVERTER_IFACE, "anchor") },
    { target: x.owner, allowFailure: true, callData: encodeCall(CONVERTER_IFACE, "connectorTokenCount") },
    { target: x.owner, allowFailure: true, callData: encodeCall(CONTAINER_IFACE, "poolTokens") },
    { target: x.owner, allowFailure: true, callData: encodeCall(OWNED_IFACE, "owner") },
  ]);
  const round2Results = await batchStaticCall(provider, round2Calls, multicallAddress);

  interface Resolved { candidate: CandidateToken; converterAddress: string; reserveIndex: number | null }
  const resolved: Resolved[] = [];
  for (let i = 0; i < withOwner.length; i++) {
    const base = i * 4;
    const { candidate, owner } = withOwner[i];
    const anchorAddr = tryDecode<string>(CONVERTER_IFACE, "anchor", round2Results[base].returnData, round2Results[base].success);
    const connectorCount = tryDecode<bigint>(CONVERTER_IFACE, "connectorTokenCount", round2Results[base + 1].returnData, round2Results[base + 1].success);
    const poolTokens = tryDecode<string[]>(CONTAINER_IFACE, "poolTokens", round2Results[base + 2].returnData, round2Results[base + 2].success);
    const containerOwner = tryDecode<string>(OWNED_IFACE, "owner", round2Results[base + 3].returnData, round2Results[base + 3].success);

    if (anchorAddr !== null && connectorCount !== null && anchorAddr.toLowerCase() === candidate.address.toLowerCase()) {
      // Plain pool: owner IS the Converter.
      resolved.push({ candidate, converterAddress: owner, reserveIndex: null });
    } else if (poolTokens !== null && containerOwner !== null) {
      const idx = poolTokens.findIndex((t) => t.toLowerCase() === candidate.address.toLowerCase());
      if (idx >= 0) resolved.push({ candidate, converterAddress: containerOwner, reserveIndex: idx });
    }
  }
  if (resolved.length === 0) return [];

  // Round 3: for plain pools, enumerate every reserve; for multi-asset pools,
  // fetch only the one reserve this pool token maps to.
  const plainPools = resolved.filter((r) => r.reserveIndex === null);
  const countCalls = plainPools.map((r) => ({
    target: r.converterAddress, allowFailure: true, callData: encodeCall(CONVERTER_IFACE, "connectorTokenCount"),
  }));
  const countResults = plainPools.length > 0 ? await batchStaticCall(provider, countCalls, multicallAddress) : [];
  const plainCounts = countResults.map((r) => tryDecode<bigint>(CONVERTER_IFACE, "connectorTokenCount", r.returnData, r.success));

  interface ReserveTask { resolved: Resolved; indices: number[] }
  const tasks: ReserveTask[] = [];
  for (let i = 0; i < plainPools.length; i++) {
    const count = plainCounts[i];
    if (count === null) continue;
    tasks.push({ resolved: plainPools[i], indices: Array.from({ length: Number(count) }, (_, k) => k) });
  }
  for (const r of resolved) {
    if (r.reserveIndex !== null) tasks.push({ resolved: r, indices: [r.reserveIndex] });
  }
  if (tasks.length === 0) return [];

  const connectorTokenCalls = tasks.flatMap((t) =>
    t.indices.map((idx) => ({
      target: t.resolved.converterAddress, allowFailure: true,
      callData: encodeCall(CONVERTER_IFACE, "connectorTokens", [idx]),
    })),
  );
  const connectorTokenResults = await batchStaticCall(provider, connectorTokenCalls, multicallAddress);

  let cursor = 0;
  const reserveTokensByTask: string[][] = [];
  for (const t of tasks) {
    const tokens: string[] = [];
    for (let k = 0; k < t.indices.length; k++) {
      const token = tryDecode<string>(CONVERTER_IFACE, "connectorTokens", connectorTokenResults[cursor].returnData, connectorTokenResults[cursor].success);
      cursor += 1;
      if (token !== null) tokens.push(token);
    }
    reserveTokensByTask.push(tokens);
  }

  // Round 4: reserveBalance(token) per reserve, plus candidate's own totalSupply/symbol.
  const reserveBalanceCalls = tasks.flatMap((t, ti) =>
    reserveTokensByTask[ti].map((token) => ({
      target: t.resolved.converterAddress, allowFailure: true,
      callData: encodeCall(CONVERTER_IFACE, "reserveBalance", [token]),
    })),
  );
  const supplyCalls = tasks.flatMap((t) => [
    { target: t.resolved.candidate.address, allowFailure: true, callData: encodeCall(ERC20_IFACE, "totalSupply") },
    { target: t.resolved.candidate.address, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
  ]);
  const [reserveBalanceResults, supplyResults] = await Promise.all([
    batchStaticCall(provider, reserveBalanceCalls, multicallAddress),
    batchStaticCall(provider, supplyCalls, multicallAddress),
  ]);

  cursor = 0;
  const reserveBalancesByTask: bigint[][] = [];
  for (const tokens of reserveTokensByTask) {
    const balances: bigint[] = [];
    for (let k = 0; k < tokens.length; k++) {
      const bal = tryDecode<bigint>(CONVERTER_IFACE, "reserveBalance", reserveBalanceResults[cursor].returnData, reserveBalanceResults[cursor].success);
      cursor += 1;
      balances.push(bal ?? 0n);
    }
    reserveBalancesByTask.push(balances);
  }

  // Round 5: underlying token metadata (symbol/decimals) for every distinct reserve token.
  const allReserveTokens = Array.from(new Set(reserveTokensByTask.flat().map((t) => t.toLowerCase())));
  const metaCalls = allReserveTokens.flatMap((t) => [
    { target: t, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
    { target: t, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
  ]);
  const metaResults = await batchStaticCall(provider, metaCalls, multicallAddress);
  const metaByToken = new Map<string, { symbol: string | null; decimals: number | null }>();
  for (let i = 0; i < allReserveTokens.length; i++) {
    const symbol = tryDecode<string>(ERC20_IFACE, "symbol", metaResults[i * 2].returnData, metaResults[i * 2].success);
    const decimalsRaw = tryDecode<bigint>(ERC20_IFACE, "decimals", metaResults[i * 2 + 1].returnData, metaResults[i * 2 + 1].success);
    metaByToken.set(allReserveTokens[i], { symbol, decimals: decimalsRaw !== null ? Number(decimalsRaw) : null });
  }

  const positions: FungiblePosition[] = [];
  for (let ti = 0; ti < tasks.length; ti++) {
    const { candidate } = tasks[ti].resolved;
    const totalSupply = tryDecode<bigint>(ERC20_IFACE, "totalSupply", supplyResults[ti * 2].returnData, supplyResults[ti * 2].success);
    const lpSymbol = tryDecode<string>(ERC20_IFACE, "symbol", supplyResults[ti * 2 + 1].returnData, supplyResults[ti * 2 + 1].success);
    if (totalSupply === null || totalSupply === 0n) continue;

    const underlying: UnderlyingAmount[] = [];
    for (let k = 0; k < reserveTokensByTask[ti].length; k++) {
      const token = reserveTokensByTask[ti][k].toLowerCase();
      const reserveBalance = reserveBalancesByTask[ti][k];
      const meta = metaByToken.get(token);
      if (!meta || meta.decimals === null) continue;
      const amountRaw = (reserveBalance * candidate.balanceRaw) / totalSupply;
      underlying.push({
        tokenAddress: token, symbol: meta.symbol ?? "?", decimals: meta.decimals,
        amountRaw, amount: Number(amountRaw) / 10 ** meta.decimals,
      });
    }
    if (underlying.length === 0) continue;

    positions.push({
      type: "fungible",
      kind: "sovryn-dex-pool-token",
      chainId,
      positionTokenAddress: candidate.address,
      positionTokenSymbol: lpSymbol ?? "?",
      positionTokenDecimals: 18, // Sovryn pool tokens conventionally use 18 decimals
      balanceRaw: candidate.balanceRaw,
      balance: Number(candidate.balanceRaw) / 10 ** 18,
      underlying,
    });
  }

  return positions;
}
