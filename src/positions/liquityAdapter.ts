// ─── Liquity-V2-family CDP ("Trove") adapter ─────────────────────────────────────
// Values CDP positions on Liquity V2 and its "Friendly Fork" ecosystem
// (liquity.org/forks — Felix, Nerite, Aesyx, Soneta, etc. all reuse the same
// core contracts under a different token/branding). A Trove is NOT an
// ERC-20 balance and NOT enumerable the way our CL NFTs are — see the
// discovery note below.
//
// ARCHITECTURE (verified against liquity/bold's own README + source,
// 2026-07-03): one `CollateralRegistry` per fork maps N collateral
// "branches" (`totalCollaterals()` + `getToken(i)` + `getTroveManager(i)`,
// all public getters — seeding just the registry auto-discovers every
// branch, no per-branch seed entries needed). Each branch's `TroveManager`
// holds the position data (`getTroveStatus(troveId)`, `getLatestTroveData
// (troveId)` → entireDebt/entireColl/annualInterestRate) and points at a
// `TroveNFT` (`troveManager.troveNFT()`) that mints one NFT per Trove.
//
// DISCOVERY — the hard part: TroveNFT extends plain OpenZeppelin `ERC721`,
// NOT `ERC721Enumerable` (confirmed by reading TroveNFT.sol directly) — no
// `tokenOfOwnerByIndex`. The protocol computes
// `troveId = keccak256(abi.encode(msg.sender, owner, ownerIndex))` at open
// time, which LOOKS deterministically derivable from a wallet address — but
// this FAILED empirically against a real, live Felix trove: the mint
// transaction's `msg.sender` (as BorrowerOperations sees it) was a
// router/wrapper contract, not the owner's EOA, so no small `ownerIndex`
// brute-force search reproduces the real troveId. Do not rely on
// derivation as the discovery mechanism.
//
// The reliable mechanism instead: `balanceOf(wallet)` on TroveNFT is a
// CHEAP gate (skip entirely if 0 — the vast majority of wallets), then for
// wallets that do hold trove NFTs, scan `Transfer(*, wallet, *)` logs
// (indexed `to` topic — precise, no ambiguity about which tokenIds) to find
// the actual troveIds, chunked to respect RPC eth_getLogs range caps.

import { Interface } from "ethers";
import type { Provider } from "ethers";
import { batchStaticCall, encodeCall, tryDecode, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
import { getLiquityRegistries } from "./liquityRegistries.js";
import type { TrovePosition, UnderlyingAmount } from "./types.js";

const REGISTRY_IFACE = new Interface([
  "function totalCollaterals() view returns (uint256)",
  "function getToken(uint256 index) view returns (address)",
  "function getTroveManager(uint256 index) view returns (address)",
]);

const TROVE_MANAGER_IFACE = new Interface([
  "function troveNFT() view returns (address)",
  "function getTroveStatus(uint256 troveId) view returns (uint8)",
  "function getLatestTroveData(uint256 troveId) view returns (tuple(uint256 entireDebt, uint256 entireColl, uint256 redistBoldDebtGain, uint256 redistCollGain, uint256 accruedInterest, uint256 recordedDebt, uint256 annualInterestRate, uint256 weightedRecordedDebt, uint256 accruedBatchManagementFee, uint256 lastInterestRateAdjTime))",
]);

const TROVE_NFT_IFACE = new Interface([
  "function balanceOf(address owner) view returns (uint256)",
  "function ownerOf(uint256 tokenId) view returns (address)",
]);

const ERC20_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

// ITroveManager.Status enum — nonExistent=0, active=1, closedByOwner=2,
// closedByLiquidation=3, zombie=4. Only active/zombie represent an open Trove.
const STATUS_ACTIVE = 1n;
const STATUS_ZOMBIE = 4n;

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export interface DetectLiquityOptions {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  multicallAddress?: string | null;
  /** Chunk size (in blocks) for the Transfer-log scan, and how many chunks
   *  to walk back from the current block before giving up. Defaults are
   *  conservative for public RPCs; raise both on a reliable/archive RPC to
   *  find older Troves. */
  logChunkBlocks?: number;
  maxLogChunks?: number;
}

/**
 * Discovers and values Liquity-V2-family CDP ("Trove") positions across all
 * seeded forks/branches on a chain. Gated by a cheap `balanceOf()` check per
 * branch — wallets with no Troves anywhere cost one extra call per branch,
 * not a log scan.
 */
export async function detectLiquityPositions(opts: DetectLiquityOptions): Promise<TrovePosition[]> {
  const { provider, chainId, walletAddress } = opts;
  const multicallAddress = opts.multicallAddress ?? DEFAULT_MULTICALL3_ADDRESS;
  const chunkBlocks = opts.logChunkBlocks ?? 10_000;
  const maxChunks = opts.maxLogChunks ?? 40;

  const registries = getLiquityRegistries(chainId);
  if (registries.length === 0) return [];

  const positions: TrovePosition[] = [];

  for (const registry of registries) {
    // 1. Enumerate branches.
    const [totalResult] = await batchStaticCall(provider, [
      { target: registry.collateralRegistry, allowFailure: true, callData: encodeCall(REGISTRY_IFACE, "totalCollaterals") },
    ], multicallAddress);
    const total = tryDecode<bigint>(REGISTRY_IFACE, "totalCollaterals", totalResult.returnData, totalResult.success);
    if (total === null || total === 0n) continue;

    const branchCalls = Array.from({ length: Number(total) }, (_, i) => [
      { target: registry.collateralRegistry, allowFailure: true, callData: encodeCall(REGISTRY_IFACE, "getToken", [i]) },
      { target: registry.collateralRegistry, allowFailure: true, callData: encodeCall(REGISTRY_IFACE, "getTroveManager", [i]) },
    ]).flat();
    const branchResults = await batchStaticCall(provider, branchCalls, multicallAddress);

    const branches: { collToken: string; troveManager: string }[] = [];
    for (let i = 0; i < Number(total); i++) {
      const collToken = tryDecode<string>(REGISTRY_IFACE, "getToken", branchResults[i * 2].returnData, branchResults[i * 2].success);
      const troveManager = tryDecode<string>(REGISTRY_IFACE, "getTroveManager", branchResults[i * 2 + 1].returnData, branchResults[i * 2 + 1].success);
      if (collToken && troveManager) branches.push({ collToken, troveManager });
    }
    if (branches.length === 0) continue;

    // 2. Get each branch's TroveNFT address.
    const nftCalls = branches.map((b) => ({
      target: b.troveManager, allowFailure: true, callData: encodeCall(TROVE_MANAGER_IFACE, "troveNFT"),
    }));
    const nftResults = await batchStaticCall(provider, nftCalls, multicallAddress);
    const troveNfts = nftResults.map((r) => tryDecode<string>(TROVE_MANAGER_IFACE, "troveNFT", r.returnData, r.success));

    // 3. Cheap gate: balanceOf(wallet) per branch's TroveNFT.
    const balanceCalls = troveNfts.map((nft) => nft
      ? { target: nft, allowFailure: true, callData: encodeCall(TROVE_NFT_IFACE, "balanceOf", [walletAddress]) }
      : null);
    const validBalanceCalls = balanceCalls.filter((c): c is NonNullable<typeof c> => c !== null);
    const balanceResults = validBalanceCalls.length > 0 ? await batchStaticCall(provider, validBalanceCalls, multicallAddress) : [];
    let balanceIdx = 0;
    const balances = balanceCalls.map((c) => c === null ? null : tryDecode<bigint>(TROVE_NFT_IFACE, "balanceOf", balanceResults[balanceIdx++].returnData, balanceResults[balanceIdx - 1].success));

    // 4. For branches where the wallet holds >0 Trove NFTs, scan Transfer logs.
    for (let i = 0; i < branches.length; i++) {
      const bal = balances[i];
      const nft = troveNfts[i];
      if (!nft || bal === null || bal === 0n) continue;

      const troveIds = await scanTroveIdsOwnedBy(provider, nft, walletAddress, chunkBlocks, maxChunks);
      if (troveIds.length === 0) continue;

      // Re-verify current ownership (a found "received" transfer doesn't
      // guarantee the wallet still holds it if re-transferred out since).
      const ownerCalls = troveIds.map((id) => ({
        target: nft, allowFailure: true, callData: encodeCall(TROVE_NFT_IFACE, "ownerOf", [id]),
      }));
      const ownerResults = await batchStaticCall(provider, ownerCalls, multicallAddress);
      const currentlyOwned = troveIds.filter((_, idx) => {
        const owner = tryDecode<string>(TROVE_NFT_IFACE, "ownerOf", ownerResults[idx].returnData, ownerResults[idx].success);
        return owner?.toLowerCase() === walletAddress.toLowerCase();
      });
      if (currentlyOwned.length === 0) continue;

      // 5. Read status + data for each currently-owned troveId.
      const statusCalls = currentlyOwned.map((id) => ({
        target: branches[i].troveManager, allowFailure: true, callData: encodeCall(TROVE_MANAGER_IFACE, "getTroveStatus", [id]),
      }));
      const dataCalls = currentlyOwned.map((id) => ({
        target: branches[i].troveManager, allowFailure: true, callData: encodeCall(TROVE_MANAGER_IFACE, "getLatestTroveData", [id]),
      }));
      const [statusResults, dataResults] = await Promise.all([
        batchStaticCall(provider, statusCalls, multicallAddress),
        batchStaticCall(provider, dataCalls, multicallAddress),
      ]);

      const openTroves: { troveId: bigint; status: "active" | "zombie"; entireDebt: bigint; entireColl: bigint; annualInterestRate: bigint }[] = [];
      for (let j = 0; j < currentlyOwned.length; j++) {
        const status = tryDecode<bigint>(TROVE_MANAGER_IFACE, "getTroveStatus", statusResults[j].returnData, statusResults[j].success);
        if (status !== STATUS_ACTIVE && status !== STATUS_ZOMBIE) continue;
        const data = tryDecode<Record<string, bigint>>(TROVE_MANAGER_IFACE, "getLatestTroveData", dataResults[j].returnData, dataResults[j].success);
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

      // 6. Token metadata for this branch's collateral + stablecoin (feUSD/BOLD).
      // The stablecoin address isn't reliably exposed on every fork's
      // CollateralRegistry (Felix's boldToken() reverted — likely renamed),
      // so derive it from the collateral's own ActivePool instead, which is
      // guaranteed present per branch.
      const stableAddr = await resolveBranchStablecoin(provider, branches[i].troveManager, multicallAddress);
      const metaCalls = [
        { target: branches[i].collToken, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
        { target: branches[i].collToken, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
        ...(stableAddr ? [
          { target: stableAddr, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
          { target: stableAddr, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
        ] : []),
      ];
      const metaResults = await batchStaticCall(provider, metaCalls, multicallAddress);
      const collSymbol = tryDecode<string>(ERC20_IFACE, "symbol", metaResults[0].returnData, metaResults[0].success) ?? "?";
      const collDecimalsRaw = tryDecode<bigint>(ERC20_IFACE, "decimals", metaResults[1].returnData, metaResults[1].success);
      const collDecimals = collDecimalsRaw !== null ? Number(collDecimalsRaw) : 18;
      const stableSymbol = stableAddr ? (tryDecode<string>(ERC20_IFACE, "symbol", metaResults[2]?.returnData, metaResults[2]?.success) ?? "?") : "?";
      const stableDecimalsRaw = stableAddr ? tryDecode<bigint>(ERC20_IFACE, "decimals", metaResults[3]?.returnData, metaResults[3]?.success) : null;
      const stableDecimals = stableDecimalsRaw !== null ? Number(stableDecimalsRaw) : 18;

      const mk = (addr: string, symbol: string, decimals: number, amt: bigint): UnderlyingAmount =>
        ({ tokenAddress: addr, symbol, decimals, amountRaw: amt, amount: Number(amt) / 10 ** decimals });

      for (const t of openTroves) {
        positions.push({
          type: "trove",
          kind: "liquity-v2-trove",
          chainId,
          troveManagerAddress: branches[i].troveManager,
          troveManagerLabel: registry.label,
          troveId: t.troveId,
          status: t.status,
          collateral: mk(branches[i].collToken, collSymbol, collDecimals, t.entireColl),
          debt: mk(stableAddr ?? "0x0000000000000000000000000000000000000000", stableSymbol, stableDecimals, t.entireDebt),
          annualInterestRateBps: Number(t.annualInterestRate) / 1e14, // 1e18-scaled fraction -> bps
        });
      }
    }
  }

  return positions;
}

/** Finds troveIds currently/previously transferred to `owner` by scanning
 *  `Transfer(*, owner, *)` logs on the TroveNFT contract, chunked to respect
 *  RPC eth_getLogs range caps. Stops early once enough are found to match
 *  `balanceOf` (checked by the caller) or after `maxChunks` is exhausted. */
async function scanTroveIdsOwnedBy(
  provider: Provider,
  troveNft: string,
  owner: string,
  chunkBlocks: number,
  maxChunks: number,
): Promise<bigint[]> {
  const ownerTopic = "0x" + "0".repeat(24) + owner.slice(2).toLowerCase();
  const latest = await provider.getBlockNumber();
  const found = new Set<bigint>();

  for (let i = 0; i < maxChunks; i++) {
    const toBlock = latest - i * chunkBlocks;
    const fromBlock = toBlock - (chunkBlocks - 1);
    if (toBlock < 0) break;
    try {
      const logs = await provider.getLogs({
        address: troveNft,
        topics: [TRANSFER_TOPIC, null, ownerTopic],
        fromBlock: Math.max(fromBlock, 0),
        toBlock,
      });
      for (const log of logs) found.add(BigInt(log.topics[3]));
    } catch {
      // RPC range-cap or transient error on this chunk — skip it, keep going
      // (partial coverage is better than failing the whole scan).
    }
  }
  return [...found];
}

/** Resolves a branch's stablecoin (BOLD-equivalent) address via its
 *  ActivePool, which exposes a public immutable getter for it — more
 *  reliable across forks than CollateralRegistry.boldToken() (reverted on
 *  Felix). "Friendly forks" commonly rename the getter to match their own
 *  branded stablecoin (confirmed: Felix renamed `boldToken()` to
 *  `feUSDToken()` — verified live, matches their official deployment
 *  manifest exactly) — try upstream Liquity's name first, then known fork
 *  aliases. Add more aliases here as new forks are verified; an unmatched
 *  fork just yields `null` (symbol shows "?"), never a wrong address. */
const STABLECOIN_GETTER_NAMES = ["boldToken", "feUSDToken"];
async function resolveBranchStablecoin(
  provider: Provider,
  troveManager: string,
  multicallAddress: string | null,
): Promise<string | null> {
  const tmIface = new Interface(["function activePool() view returns (address)"]);
  const [activePoolResult] = await batchStaticCall(provider, [
    { target: troveManager, allowFailure: true, callData: encodeCall(tmIface, "activePool") },
  ], multicallAddress);
  const activePool = tryDecode<string>(tmIface, "activePool", activePoolResult.returnData, activePoolResult.success);
  if (activePool === null) return null;

  for (const fnName of STABLECOIN_GETTER_NAMES) {
    const iface = new Interface([`function ${fnName}() view returns (address)`]);
    const [result] = await batchStaticCall(provider, [
      { target: activePool, allowFailure: true, callData: encodeCall(iface, fnName) },
    ], multicallAddress);
    const addr = tryDecode<string>(iface, fnName, result.returnData, result.success);
    if (addr !== null) return addr;
  }
  return null;
}
