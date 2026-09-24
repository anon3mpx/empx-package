import { getAddress, Interface } from "ethers";
import type { Provider } from "ethers";
import {
  batchStaticCall,
  DEFAULT_MULTICALL3_ADDRESS,
  encodeCall,
  tryDecode,
} from "./multicall.js";
import { getAaveV3Pool } from "./aaveV3Pools.js";
import type { CandidateToken } from "./types.js";

const DATA_PROVIDER_IFACE = new Interface([
  "function getAllReservesTokens() view returns (tuple(string symbol, address tokenAddress)[])",
  "function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebt, uint256 currentVariableDebt, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 liquidityRate, uint256 stableBorrowRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)",
  "function getReserveTokensAddresses(address asset) view returns (address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress)",
]);

export interface DiscoverAaveV3UserTokensOptions {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  multicallAddress?: string | null;
  signal?: AbortSignal;
  /** Throw instead of returning [] when the configured ProtocolDataProvider
   *  cannot be read, so callers can surface a warning. Defaults to false. */
  throwOnFailure?: boolean;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new Error("Operation aborted");
}

function reserveAddress(row: unknown): string | null {
  if (row === null || row === undefined) return null;
  if (Array.isArray(row) && typeof row[1] === "string") return row[1];
  if (typeof row === "object" && "tokenAddress" in row) {
    const address = (row as { tokenAddress: unknown }).tokenAddress;
    if (typeof address === "string") return address;
  }
  return null;
}

function asBigint(value: unknown): bigint {
  return typeof value === "bigint" ? value : 0n;
}

function asAddress(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * Current Aave V3 aToken / debt-token balances for a wallet, discovered
 * from ProtocolDataProvider rather than Transfer logs. Failures return []
 * unless `throwOnFailure` is set; `getWalletPositions()` sets it and reports
 * the failure as a `PROTOCOL_DISCOVERY_FAILED` warning.
 */
export async function discoverAaveV3UserTokens(
  options: DiscoverAaveV3UserTokensOptions,
): Promise<CandidateToken[]> {
  const config = getAaveV3Pool(options.chainId);
  if (config === null) return [];

  const multicallAddress = options.multicallAddress === undefined
    ? DEFAULT_MULTICALL3_ADDRESS
    : options.multicallAddress;
  const walletAddress = getAddress(options.walletAddress);
  throwIfAborted(options.signal);

  const [reservesResult] = await batchStaticCall(
    options.provider,
    [{
      target: config.protocolDataProvider,
      allowFailure: true,
      callData: encodeCall(DATA_PROVIDER_IFACE, "getAllReservesTokens"),
    }],
    multicallAddress,
  );
  const reserves = tryDecode<unknown[]>(
    DATA_PROVIDER_IFACE,
    "getAllReservesTokens",
    reservesResult?.returnData ?? "0x",
    reservesResult?.success ?? false,
  );
  if (reserves === null) {
    if (options.throwOnFailure) {
      throw new Error(
        `Aave V3 ProtocolDataProvider ${config.protocolDataProvider} getAllReservesTokens() failed`,
      );
    }
    return [];
  }
  if (reserves.length === 0) return [];

  const assets: string[] = [];
  for (const row of reserves) {
    const address = reserveAddress(row);
    if (address === null) continue;
    try {
      assets.push(getAddress(address));
    } catch {
      // skip malformed reserve rows
    }
  }
  if (assets.length === 0) return [];

  const userCalls = assets.map((asset) => ({
    target: config.protocolDataProvider,
    allowFailure: true,
    callData: encodeCall(DATA_PROVIDER_IFACE, "getUserReserveData", [asset, walletAddress]),
  }));
  throwIfAborted(options.signal);
  const userResults = await batchStaticCall(options.provider, userCalls, multicallAddress);

  const active: Array<{
    asset: string;
    aTokenBalance: bigint;
    stableDebt: bigint;
    variableDebt: bigint;
  }> = [];
  for (let index = 0; index < assets.length; index++) {
    const decoded = tryDecode<unknown[]>(
      DATA_PROVIDER_IFACE,
      "getUserReserveData",
      userResults[index]?.returnData ?? "0x",
      userResults[index]?.success ?? false,
    );
    if (decoded === null) continue;
    const aTokenBalance = asBigint(decoded[0]);
    const stableDebt = asBigint(decoded[1]);
    const variableDebt = asBigint(decoded[2]);
    if (aTokenBalance === 0n && stableDebt === 0n && variableDebt === 0n) continue;
    active.push({ asset: assets[index], aTokenBalance, stableDebt, variableDebt });
  }
  if (active.length === 0) return [];

  const tokenCalls = active.map((entry) => ({
    target: config.protocolDataProvider,
    allowFailure: true,
    callData: encodeCall(DATA_PROVIDER_IFACE, "getReserveTokensAddresses", [entry.asset]),
  }));
  throwIfAborted(options.signal);
  const tokenResults = await batchStaticCall(options.provider, tokenCalls, multicallAddress);

  const candidates: CandidateToken[] = [];
  const seen = new Set<string>();
  function push(address: string | null, balanceRaw: bigint): void {
    if (address === null || balanceRaw <= 0n) return;
    try {
      const checksum = getAddress(address);
      const key = checksum.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push({ address: checksum, balanceRaw });
    } catch {
      // skip
    }
  }

  for (let index = 0; index < active.length; index++) {
    const decoded = tryDecode<unknown[]>(
      DATA_PROVIDER_IFACE,
      "getReserveTokensAddresses",
      tokenResults[index]?.returnData ?? "0x",
      tokenResults[index]?.success ?? false,
    );
    if (decoded === null) continue;
    push(asAddress(decoded[0]), active[index].aTokenBalance);
    push(asAddress(decoded[1]), active[index].stableDebt);
    push(asAddress(decoded[2]), active[index].variableDebt);
  }
  return candidates;
}
