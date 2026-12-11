// ─── Liquity-V2-family CDP ("Trove") adapter ─────────────────────────────────────
import { Interface, ZeroAddress, type Provider } from "ethers";
import { batchStaticCall, encodeCall, resolveMulticallAddress, tryDecode, unwrapProvider } from "./multicall.js";
import { fetchTokenMetadata, toUnderlyingAmount } from "./shared.js";
import { RpcTransferDiscoverySource } from "./discovery/rpcTransferSource.js";
import type { WalletNftDiscoverySource } from "./discovery/types.js";
import { getLiquityRegistries } from "./liquityRegistries.js";
import type { TrovePosition } from "./types.js";

const REGISTRY_IFACE = new Interface([
  "function totalCollaterals() view returns (uint256)",
  "function getToken(uint256 index) view returns (address)",
  "function getTroveManager(uint256 index) view returns (address)",
]);

const TROVE_MANAGER_IFACE = new Interface([
  "function troveNFT() view returns (address)",
  "function activePool() view returns (address)",
  "function getTroveStatus(uint256 troveId) view returns (uint8)",
  "function getLatestTroveData(uint256 troveId) view returns (tuple(uint256 entireDebt, uint256 entireColl, uint256 redistBoldDebtGain, uint256 redistCollGain, uint256 accruedInterest, uint256 recordedDebt, uint256 annualInterestRate, uint256 weightedRecordedDebt, uint256 accruedBatchManagementFee, uint256 lastInterestRateAdjTime))",
]);

const TROVE_NFT_IFACE = new Interface([
  "function balanceOf(address owner) view returns (uint256)",
  "function ownerOf(uint256 tokenId) view returns (address)",
]);

const STABLECOIN_GETTER_NAMES = ["boldToken", "feUSDToken"] as const;
const ACTIVE_POOL_STABLE_IFACE = new Interface(
  STABLECOIN_GETTER_NAMES.map((fn) => `function ${fn}() view returns (address)`),
);
const STABLE_GETTER_CALLDATA = STABLECOIN_GETTER_NAMES.map((fn) => ({
  fn,
  callData: encodeCall(ACTIVE_POOL_STABLE_IFACE, fn),
}));

const TOTAL_COLLATERALS_DATA = encodeCall(REGISTRY_IFACE, "totalCollaterals");
const TROVE_NFT_DATA = encodeCall(TROVE_MANAGER_IFACE, "troveNFT");
const ACTIVE_POOL_DATA = encodeCall(TROVE_MANAGER_IFACE, "activePool");

const STATUS_ACTIVE = 1n;
const STATUS_ZOMBIE = 4n;

interface CachedBranch {
  collToken: string;
  troveManager: string;
  troveNft: string;
}

const registryBranchCache = new WeakMap<Provider, Map<string, CachedBranch[]>>();
const branchStablecoinCache = new WeakMap<Provider, Map<string, string>>();

export interface DetectLiquityOptions {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  multicallAddress?: string | null;
  nftDiscoverySource?: WalletNftDiscoverySource;
  logChunkBlocks?: number;
  maxLogChunks?: number;
  toBlock?: number;
  signal?: AbortSignal;
}

async function resolveRegistryBranches(
  provider: Provider,
  chainId: number,
  collateralRegistry: string,
  multicallAddress: string | null,
  signal?: AbortSignal,
): Promise<CachedBranch[]> {
  const baseProvider = unwrapProvider(provider);
  const key = `${chainId}:${collateralRegistry.toLowerCase()}`;
  let pCache = registryBranchCache.get(baseProvider);
  const cached = pCache?.get(key);
  if (cached) return cached;

  const [totalResult] = await batchStaticCall(
    provider,
    [{ target: collateralRegistry, allowFailure: true, callData: TOTAL_COLLATERALS_DATA }],
    multicallAddress,
    { signal },
  );
  const total = tryDecode<bigint>(
    REGISTRY_IFACE, "totalCollaterals", totalResult.returnData, totalResult.success,
  );
  if (total === null || total === 0n) return [];

  const branchCalls = Array.from({ length: Number(total) }, (_, i) => [
    { target: collateralRegistry, allowFailure: true, callData: encodeCall(REGISTRY_IFACE, "getToken", [i]) },
    { target: collateralRegistry, allowFailure: true, callData: encodeCall(REGISTRY_IFACE, "getTroveManager", [i]) },
  ]).flat();
  const branchResults = await batchStaticCall(provider, branchCalls, multicallAddress, { signal });

  const rawBranches: Array<{ collToken: string; troveManager: string }> = [];
  for (let i = 0; i < Number(total); i++) {
    const collToken = tryDecode<string>(
      REGISTRY_IFACE, "getToken", branchResults[i * 2].returnData, branchResults[i * 2].success,
    );
    const troveManager = tryDecode<string>(
      REGISTRY_IFACE, "getTroveManager", branchResults[i * 2 + 1].returnData, branchResults[i * 2 + 1].success,
    );
    if (collToken && troveManager) rawBranches.push({ collToken, troveManager });
  }
  if (rawBranches.length === 0) return [];

  const nftResults = await batchStaticCall(
    provider,
    rawBranches.map((b) => ({ target: b.troveManager, allowFailure: true, callData: TROVE_NFT_DATA })),
    multicallAddress,
    { signal },
  );

  const branches: CachedBranch[] = [];
  for (let i = 0; i < rawBranches.length; i++) {
    const troveNft = tryDecode<string>(
      TROVE_MANAGER_IFACE, "troveNFT", nftResults[i].returnData, nftResults[i].success,
    );
    if (troveNft) branches.push({ ...rawBranches[i], troveNft });
  }

  if (branches.length > 0) {
    if (!pCache) {
      pCache = new Map();
      registryBranchCache.set(baseProvider, pCache);
    }
    pCache.set(key, branches);
  }
  return branches;
}

async function resolveBranchStablecoin(
  provider: Provider,
  chainId: number,
  troveManager: string,
  multicallAddress: string | null,
  signal?: AbortSignal,
): Promise<string | null> {
  const baseProvider = unwrapProvider(provider);
  const key = `${chainId}:${troveManager.toLowerCase()}`;
  let pCache = branchStablecoinCache.get(baseProvider);
  const cached = pCache?.get(key);
  if (cached) return cached;

  const [activePoolResult] = await batchStaticCall(
    provider,
    [{ target: troveManager, allowFailure: true, callData: ACTIVE_POOL_DATA }],
    multicallAddress,
    { signal },
  );
  const activePool = tryDecode<string>(
    TROVE_MANAGER_IFACE, "activePool", activePoolResult.returnData, activePoolResult.success,
  );
  if (activePool === null) return null;

  // Probe all known stablecoin getter aliases in 1 single batch!
  const results = await batchStaticCall(
    provider,
    STABLE_GETTER_CALLDATA.map((g) => ({ target: activePool, allowFailure: true, callData: g.callData })),
    multicallAddress,
    { signal },
  );
  for (let i = 0; i < STABLE_GETTER_CALLDATA.length; i++) {
    const addr = tryDecode<string>(
      ACTIVE_POOL_STABLE_IFACE, STABLE_GETTER_CALLDATA[i].fn, results[i].returnData, results[i].success,
    );
    if (addr !== null) {
      if (!pCache) {
        pCache = new Map();
        branchStablecoinCache.set(baseProvider, pCache);
      }
      pCache.set(key, addr);
      return addr;
    }
  }
  return null;
}

export async function detectLiquityPositions(opts: DetectLiquityOptions): Promise<TrovePosition[]> {
  const { provider, chainId, walletAddress, signal } = opts;
  const multicallAddress = resolveMulticallAddress(opts.multicallAddress);
  const chunkBlocks = opts.logChunkBlocks ?? 10_000;
  const maxChunks = opts.maxLogChunks ?? 40;
  const nftDiscoverySource = opts.nftDiscoverySource ?? new RpcTransferDiscoverySource({
    providers: [provider],
    lookbackBlocks: chunkBlocks * maxChunks,
    chunkSize: chunkBlocks,
    minChunkSize: Math.min(100, chunkBlocks),
  });

  const registries = getLiquityRegistries(chainId);
  if (registries.length === 0) return [];

  const positions: TrovePosition[] = [];
  const balanceCallData = encodeCall(TROVE_NFT_IFACE, "balanceOf", [walletAddress]);

  for (const registry of registries) {
    const branches = await resolveRegistryBranches(
      provider, chainId, registry.collateralRegistry, multicallAddress, signal,
    );
    if (branches.length === 0) continue;

    // Cheap gate: balanceOf(wallet) across all branches in 1 batch.
    const balanceResults = await batchStaticCall(
      provider,
      branches.map((b) => ({ target: b.troveNft, allowFailure: true, callData: balanceCallData })),
      multicallAddress,
      { signal },
    );

    const activeBranches = branches.filter((_, i) => {
      const bal = tryDecode<bigint>(
        TROVE_NFT_IFACE, "balanceOf", balanceResults[i].returnData, balanceResults[i].success,
      );
      return bal !== null && bal > 0n;
    });
    if (activeBranches.length === 0) continue;

    for (const branch of activeBranches) {
      const discovery = await nftDiscoverySource.discoverReceivedTokenIds({
        chainId,
        walletAddress,
        contractAddress: branch.troveNft,
        ...(opts.toBlock !== undefined ? { toBlock: opts.toBlock } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
      const troveIds = discovery.tokenIds;
      if (troveIds.length === 0) continue;

      const ownerResults = await batchStaticCall(
        provider,
        troveIds.map((id) => ({
          target: branch.troveNft,
          allowFailure: true,
          callData: encodeCall(TROVE_NFT_IFACE, "ownerOf", [id]),
        })),
        multicallAddress,
        { signal },
      );
      const currentlyOwned = troveIds.filter((_, idx) => {
        const owner = tryDecode<string>(
          TROVE_NFT_IFACE, "ownerOf", ownerResults[idx].returnData, ownerResults[idx].success,
        );
        return owner?.toLowerCase() === walletAddress.toLowerCase();
      });
      if (currentlyOwned.length === 0) continue;

      // Merged single batch for getTroveStatus + getLatestTroveData, in parallel with stablecoin resolution!
      const troveCalls = currentlyOwned.flatMap((id) => [
        { target: branch.troveManager, allowFailure: true, callData: encodeCall(TROVE_MANAGER_IFACE, "getTroveStatus", [id]) },
        { target: branch.troveManager, allowFailure: true, callData: encodeCall(TROVE_MANAGER_IFACE, "getLatestTroveData", [id]) },
      ]);
      const [troveResults, stableAddr] = await Promise.all([
        batchStaticCall(provider, troveCalls, multicallAddress, { signal }),
        resolveBranchStablecoin(provider, chainId, branch.troveManager, multicallAddress, signal),
      ]);

      const openTroves: Array<{
        troveId: bigint;
        status: "active" | "zombie";
        entireDebt: bigint;
        entireColl: bigint;
        annualInterestRate: bigint;
      }> = [];
      for (let j = 0; j < currentlyOwned.length; j++) {
        const status = tryDecode<bigint>(
          TROVE_MANAGER_IFACE, "getTroveStatus", troveResults[j * 2].returnData, troveResults[j * 2].success,
        );
        if (status !== STATUS_ACTIVE && status !== STATUS_ZOMBIE) continue;
        const data = tryDecode<Record<string, bigint>>(
          TROVE_MANAGER_IFACE, "getLatestTroveData", troveResults[j * 2 + 1].returnData, troveResults[j * 2 + 1].success,
        );
        if (data === null) continue;
        openTroves.push({
          troveId: currentlyOwned[j],
          status: status === STATUS_ACTIVE ? "active" : "zombie",
          entireDebt: data.entireDebt,
          entireColl: data.entireColl,
          annualInterestRate: data.annualInterestRate,
        });
      }
      if (openTroves.length === 0) continue;

      const metaMap = await fetchTokenMetadata(
        provider,
        chainId,
        stableAddr ? [branch.collToken, stableAddr] : [branch.collToken],
        multicallAddress,
        signal,
      );
      const collMeta = metaMap.get(branch.collToken.toLowerCase());
      if (!collMeta || collMeta.decimals === null) continue;
      const stableMeta = stableAddr ? metaMap.get(stableAddr.toLowerCase()) : undefined;
      const stableDecimals = stableMeta?.decimals ?? (stableAddr ? null : 18);
      if (stableDecimals === null) continue;

      for (const t of openTroves) {
        positions.push({
          type: "trove",
          kind: "liquity-v2-trove",
          chainId,
          troveManagerAddress: branch.troveManager,
          troveManagerLabel: registry.label,
          troveId: t.troveId,
          status: t.status,
          collateral: toUnderlyingAmount(branch.collToken, collMeta.symbol, collMeta.decimals, t.entireColl),
          debt: toUnderlyingAmount(
            stableAddr ?? ZeroAddress,
            stableMeta?.symbol ?? "?",
            stableDecimals,
            t.entireDebt,
          ),
          annualInterestRateBps: Number(t.annualInterestRate) / 1e14,
        });
      }
    }
  }

  return positions;
}
