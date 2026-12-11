// ─── Balancer-style Vault adapter (V2 and V3 forks) ─────────────────────────────
import { Interface, type Provider } from "ethers";
import { batchStaticCall, encodeCall, resolveMulticallAddress, tryDecode } from "./multicall.js";
import { ERC20_IFACE, fetchTokenMetadata, toHumanAmount, toUnderlyingAmount } from "./shared.js";
import { getBalancerConfig } from "./balancerConfig.js";
import type { CandidateToken, FungiblePosition, UnderlyingAmount } from "./types.js";

const BPT_IFACE = new Interface(["function getPoolId() view returns (bytes32)"]);
const VAULT_V2_IFACE = new Interface([
  "function getPoolTokens(bytes32 poolId) view returns (address[] tokens, uint256[] balances, uint256 lastChangeBlock)",
]);
const VAULT_V3_IFACE = new Interface([
  "function getPoolTokenInfo(address pool) view returns (address[] tokens, tuple(uint8 tokenType, address rateProvider, bool paysYieldFees)[] tokenInfo, uint256[] balancesRaw, uint256[] lastBalancesLiveScaled18)",
]);

const POOL_ID_DATA = encodeCall(BPT_IFACE, "getPoolId");
const TOTAL_SUPPLY_DATA = encodeCall(ERC20_IFACE, "totalSupply");
const SYMBOL_DATA = encodeCall(ERC20_IFACE, "symbol");

export interface DetectBalancerOptions {
  provider: Provider;
  chainId: number;
  candidates: CandidateToken[];
  multicallAddress?: string | null;
  signal?: AbortSignal;
}

export async function detectBalancerPositions(
  opts: DetectBalancerOptions,
): Promise<FungiblePosition[]> {
  const { provider, chainId, candidates, signal } = opts;
  const multicallAddress = resolveMulticallAddress(opts.multicallAddress);
  const vaults = getBalancerConfig(chainId);
  if (candidates.length === 0 || vaults.length === 0) return [];

  const v2Vaults = vaults.filter((v) => v.version === "v2");
  const v3Vaults = vaults.filter((v) => v.version === "v3");

  // Step 1: single merged probe (V2 getPoolId + V3 getPoolTokenInfo).
  const v2ProbeCount = v2Vaults.length > 0 ? candidates.length : 0;
  const probeCalls = [
    ...(v2Vaults.length > 0
      ? candidates.map((c) => ({ target: c.address, allowFailure: true, callData: POOL_ID_DATA }))
      : []),
    ...candidates.flatMap((c) =>
      v3Vaults.map((v) => ({
        target: v.vaultAddress,
        allowFailure: true,
        callData: encodeCall(VAULT_V3_IFACE, "getPoolTokenInfo", [c.address]),
      })),
    ),
  ];
  const probeResults = await batchStaticCall(provider, probeCalls, multicallAddress, { signal });

  interface V2Candidate { candidate: CandidateToken; poolId: string }
  interface V3Candidate { candidate: CandidateToken; tokens: string[]; balances: bigint[] }
  const v2Candidates: V2Candidate[] = [];
  const v3Candidates: V3Candidate[] = [];

  for (let i = 0; i < candidates.length; i++) {
    if (v2Vaults.length > 0) {
      const poolId = tryDecode<string>(
        BPT_IFACE, "getPoolId", probeResults[i].returnData, probeResults[i].success,
      );
      if (poolId !== null && `0x${poolId.slice(2, 42)}`.toLowerCase() === candidates[i].address.toLowerCase()) {
        v2Candidates.push({ candidate: candidates[i], poolId });
      }
    }

    for (let vIdx = 0; vIdx < v3Vaults.length; vIdx++) {
      const res = probeResults[v2ProbeCount + i * v3Vaults.length + vIdx];
      const decoded = tryDecode<[string[], unknown, bigint[], bigint[]]>(
        VAULT_V3_IFACE, "getPoolTokenInfo", res.returnData, res.success,
      );
      if (decoded !== null) {
        v3Candidates.push({ candidate: candidates[i], tokens: decoded[0], balances: decoded[2] });
        break;
      }
    }
  }
  if (v2Candidates.length === 0 && v3Candidates.length === 0) return [];

  // Step 2: fetch V2 getPoolTokens + BPT totalSupply/symbol in 1 merged batch.
  const v2Calls = v2Candidates.flatMap((c) =>
    v2Vaults.map((v) => ({
      target: v.vaultAddress,
      allowFailure: true,
      callData: encodeCall(VAULT_V2_IFACE, "getPoolTokens", [c.poolId]),
    })),
  );
  const allMatchedCandidates = [
    ...v2Candidates.map((c) => c.candidate),
    ...v3Candidates.map((c) => c.candidate),
  ];
  const supplyCalls = allMatchedCandidates.flatMap((c) => [
    { target: c.address, allowFailure: true, callData: TOTAL_SUPPLY_DATA },
    { target: c.address, allowFailure: true, callData: SYMBOL_DATA },
  ]);

  const step2Results = await batchStaticCall(
    provider,
    [...v2Calls, ...supplyCalls],
    multicallAddress,
    { signal },
  );

  interface ResolvedPool {
    candidate: CandidateToken;
    totalSupply: bigint;
    bptSymbol: string | null;
    tokens: string[];
    balances: bigint[];
  }
  const allResolved: ResolvedPool[] = [];
  const supplyBase = v2Calls.length;

  for (let i = 0; i < v2Candidates.length; i++) {
    const sIdx = supplyBase + i * 2;
    const totalSupply = tryDecode<bigint>(
      ERC20_IFACE, "totalSupply", step2Results[sIdx].returnData, step2Results[sIdx].success,
    );
    const bptSymbol = tryDecode<string>(
      ERC20_IFACE, "symbol", step2Results[sIdx + 1].returnData, step2Results[sIdx + 1].success,
    );
    if (totalSupply === null || totalSupply === 0n) continue;

    for (let vIdx = 0; vIdx < v2Vaults.length; vIdx++) {
      const res = step2Results[i * v2Vaults.length + vIdx];
      const decoded = tryDecode<[string[], bigint[], bigint]>(
        VAULT_V2_IFACE, "getPoolTokens", res.returnData, res.success,
      );
      if (decoded !== null) {
        allResolved.push({
          candidate: v2Candidates[i].candidate,
          totalSupply,
          bptSymbol,
          tokens: decoded[0],
          balances: decoded[1],
        });
        break;
      }
    }
  }

  for (let i = 0; i < v3Candidates.length; i++) {
    const sIdx = supplyBase + (v2Candidates.length + i) * 2;
    const totalSupply = tryDecode<bigint>(
      ERC20_IFACE, "totalSupply", step2Results[sIdx].returnData, step2Results[sIdx].success,
    );
    const bptSymbol = tryDecode<string>(
      ERC20_IFACE, "symbol", step2Results[sIdx + 1].returnData, step2Results[sIdx + 1].success,
    );
    if (totalSupply === null || totalSupply === 0n) continue;
    allResolved.push({
      candidate: v3Candidates[i].candidate,
      totalSupply,
      bptSymbol,
      tokens: v3Candidates[i].tokens,
      balances: v3Candidates[i].balances,
    });
  }
  if (allResolved.length === 0) return [];

  // Step 3: deduplicated/cached token metadata (skipping BPT self-reference).
  const constituentAddrs = allResolved.flatMap((r) =>
    r.tokens.filter((t) => t.toLowerCase() !== r.candidate.address.toLowerCase()),
  );
  const metaMap = await fetchTokenMetadata(provider, chainId, constituentAddrs, multicallAddress, signal);

  const positions: FungiblePosition[] = [];
  for (const r of allResolved) {
    const bptLower = r.candidate.address.toLowerCase();
    const selfIdx = r.tokens.findIndex((t) => t.toLowerCase() === bptLower);
    const effectiveSupply = selfIdx >= 0 ? r.totalSupply - r.balances[selfIdx] : r.totalSupply;
    if (effectiveSupply <= 0n) continue;

    const underlying: UnderlyingAmount[] = [];
    for (let t = 0; t < r.tokens.length; t++) {
      const tokenLower = r.tokens[t].toLowerCase();
      if (tokenLower === bptLower) continue;
      const meta = metaMap.get(tokenLower);
      if (!meta || meta.decimals === null) continue;
      const amountRaw = (r.balances[t] * r.candidate.balanceRaw) / effectiveSupply;
      underlying.push(toUnderlyingAmount(r.tokens[t], meta.symbol, meta.decimals, amountRaw));
    }
    if (underlying.length === 0) continue;

    positions.push({
      type: "fungible",
      kind: "balancer-bpt",
      chainId,
      positionTokenAddress: r.candidate.address,
      positionTokenSymbol: r.bptSymbol ?? "BPT",
      positionTokenDecimals: 18,
      balanceRaw: r.candidate.balanceRaw,
      balance: toHumanAmount(r.candidate.balanceRaw, 18),
      underlying,
    });
  }

  return positions;
}
