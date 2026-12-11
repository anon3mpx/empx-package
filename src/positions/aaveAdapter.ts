// ─── Aave-V3-style aToken & debt-token adapter ──────────────────────────────────
import { Interface, type Provider } from "ethers";
import { batchStaticCall, encodeCall, resolveMulticallAddress, tryDecode } from "./multicall.js";
import { ERC20_IFACE, fetchTokenMetadata, toHumanAmount, toUnderlyingAmount } from "./shared.js";
import type { CandidateToken, FungiblePosition } from "./types.js";

const ATOKEN_IFACE = new Interface([
  "function UNDERLYING_ASSET_ADDRESS() view returns (address)",
  "function DEBT_TOKEN_REVISION() view returns (uint256)",
]);
const UNDERLYING_DATA = encodeCall(ATOKEN_IFACE, "UNDERLYING_ASSET_ADDRESS");
const DEBT_REVISION_DATA = encodeCall(ATOKEN_IFACE, "DEBT_TOKEN_REVISION");
const SYMBOL_DATA = encodeCall(ERC20_IFACE, "symbol");

export interface DetectAaveOptions {
  provider: Provider;
  chainId: number;
  candidates: CandidateToken[];
  multicallAddress?: string | null;
  signal?: AbortSignal;
}

export async function detectAaveAtokenPositions(
  opts: DetectAaveOptions,
): Promise<FungiblePosition[]> {
  const { provider, chainId, candidates, signal } = opts;
  const multicallAddress = resolveMulticallAddress(opts.multicallAddress);
  if (candidates.length === 0) return [];

  const underlyingResults = await batchStaticCall(
    provider,
    candidates.map((c) => ({ target: c.address, allowFailure: true, callData: UNDERLYING_DATA })),
    multicallAddress,
    { signal },
  );

  const aTokenCandidates: Array<{ candidate: CandidateToken; underlyingAddress: string }> = [];
  for (let i = 0; i < candidates.length; i++) {
    const underlyingAddress = tryDecode<string>(
      ATOKEN_IFACE, "UNDERLYING_ASSET_ADDRESS", underlyingResults[i].returnData, underlyingResults[i].success,
    );
    if (underlyingAddress !== null) {
      aTokenCandidates.push({ candidate: candidates[i], underlyingAddress });
    }
  }
  if (aTokenCandidates.length === 0) return [];

  const receiptCalls = aTokenCandidates.flatMap((a) => [
    { target: a.candidate.address, allowFailure: true, callData: SYMBOL_DATA },
    { target: a.candidate.address, allowFailure: true, callData: DEBT_REVISION_DATA },
  ]);

  const [receiptResults, underlyingMeta] = await Promise.all([
    batchStaticCall(provider, receiptCalls, multicallAddress, { signal }),
    fetchTokenMetadata(
      provider,
      chainId,
      aTokenCandidates.map((a) => a.underlyingAddress),
      multicallAddress,
      signal,
    ),
  ]);

  const positions: FungiblePosition[] = [];
  for (let i = 0; i < aTokenCandidates.length; i++) {
    const { candidate, underlyingAddress } = aTokenCandidates[i];
    const aTokenSymbol = tryDecode<string>(
      ERC20_IFACE, "symbol", receiptResults[i * 2].returnData, receiptResults[i * 2].success,
    );
    const debtRevision = tryDecode<bigint>(
      ATOKEN_IFACE, "DEBT_TOKEN_REVISION", receiptResults[i * 2 + 1].returnData, receiptResults[i * 2 + 1].success,
    );
    const uMeta = underlyingMeta.get(underlyingAddress.toLowerCase());
    if (!uMeta || uMeta.decimals === null) continue;

    const decimals = uMeta.decimals;
    positions.push({
      type: "fungible",
      kind: "aave-atoken",
      chainId,
      positionTokenAddress: candidate.address,
      positionTokenSymbol: aTokenSymbol ?? "?",
      positionTokenDecimals: decimals,
      balanceRaw: candidate.balanceRaw,
      balance: toHumanAmount(candidate.balanceRaw, decimals),
      ...(debtRevision !== null ? { isDebt: true } : {}),
      underlying: [toUnderlyingAmount(underlyingAddress, uMeta.symbol, decimals, candidate.balanceRaw)],
    });
  }

  return positions;
}
