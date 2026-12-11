import { getAddress, Interface, type Provider } from "ethers";
import {
  batchStaticCall,
  encodeCall,
  resolveMulticallAddress,
  tryDecode,
  unwrapProvider,
} from "./multicall.js";
import { throwIfAborted } from "./shared.js";
import { getAaveV3Pool } from "./aaveV3Pools.js";
import type { CandidateToken } from "./types.js";

const DATA_PROVIDER_IFACE = new Interface([
  "function getAllReservesTokens() view returns (tuple(string symbol, address tokenAddress)[])",
  "function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebt, uint256 currentVariableDebt, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 liquidityRate, uint256 stableBorrowRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)",
  "function getReserveTokensAddresses(address asset) view returns (address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress)",
]);

const RESERVES_CACHE_TTL_MS = 10 * 60_000;
const reservesCache = new WeakMap<Provider, Map<string, { assets: string[]; expiresAt: number }>>();
const reserveTokensCache = new WeakMap<Provider, Map<string, [string | null, string | null, string | null]>>();

export interface DiscoverAaveV3UserTokensOptions {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  multicallAddress?: string | null;
  signal?: AbortSignal;
  throwOnFailure?: boolean;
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

export async function discoverAaveV3UserTokens(
  options: DiscoverAaveV3UserTokensOptions,
): Promise<CandidateToken[]> {
  const config = getAaveV3Pool(options.chainId);
  if (config === null) return [];

  const multicallAddress = resolveMulticallAddress(options.multicallAddress);
  const walletAddress = getAddress(options.walletAddress);
  throwIfAborted(options.signal);

  const baseProvider = unwrapProvider(options.provider);
  const providerKey = `${options.chainId}:${config.protocolDataProvider.toLowerCase()}`;
  let pReservesCache = reservesCache.get(baseProvider);
  const cachedReserves = pReservesCache?.get(providerKey);
  let assets: string[];

  if (cachedReserves && Date.now() < cachedReserves.expiresAt) {
    assets = cachedReserves.assets;
  } else {
    const [reservesResult] = await batchStaticCall(
      options.provider,
      [{
        target: config.protocolDataProvider,
        allowFailure: true,
        callData: encodeCall(DATA_PROVIDER_IFACE, "getAllReservesTokens"),
      }],
      multicallAddress,
      { signal: options.signal },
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

    assets = [];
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

    if (!pReservesCache) {
      pReservesCache = new Map();
      reservesCache.set(baseProvider, pReservesCache);
    }
    pReservesCache.set(providerKey, { assets, expiresAt: Date.now() + RESERVES_CACHE_TTL_MS });
  }

  const userCalls = assets.map((asset) => ({
    target: config.protocolDataProvider,
    allowFailure: true,
    callData: encodeCall(DATA_PROVIDER_IFACE, "getUserReserveData", [asset, walletAddress]),
  }));
  throwIfAborted(options.signal);
  const userResults = await batchStaticCall(
    options.provider,
    userCalls,
    multicallAddress,
    { signal: options.signal },
  );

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

  let pTokensCache = reserveTokensCache.get(baseProvider);
  if (!pTokensCache) {
    pTokensCache = new Map();
    reserveTokensCache.set(baseProvider, pTokensCache);
  }

  const uncachedActive = active.filter(
    (entry) => !pTokensCache!.has(`${providerKey}:${entry.asset.toLowerCase()}`),
  );
  if (uncachedActive.length > 0) {
    throwIfAborted(options.signal);
    const tokenResults = await batchStaticCall(
      options.provider,
      uncachedActive.map((entry) => ({
        target: config.protocolDataProvider,
        allowFailure: true,
        callData: encodeCall(DATA_PROVIDER_IFACE, "getReserveTokensAddresses", [entry.asset]),
      })),
      multicallAddress,
      { signal: options.signal },
    );
    for (let i = 0; i < uncachedActive.length; i++) {
      const decoded = tryDecode<unknown[]>(
        DATA_PROVIDER_IFACE,
        "getReserveTokensAddresses",
        tokenResults[i]?.returnData ?? "0x",
        tokenResults[i]?.success ?? false,
      );
      if (decoded !== null) {
        pTokensCache.set(`${providerKey}:${uncachedActive[i].asset.toLowerCase()}`, [
          asAddress(decoded[0]),
          asAddress(decoded[1]),
          asAddress(decoded[2]),
        ]);
      }
    }
  }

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

  for (const entry of active) {
    const tokens = pTokensCache.get(`${providerKey}:${entry.asset.toLowerCase()}`);
    if (!tokens) continue;
    push(tokens[0], entry.aTokenBalance);
    push(tokens[1], entry.stableDebt);
    push(tokens[2], entry.variableDebt);
  }
  return candidates;
}
