// ─── MakerDAO-style CDP adapter (Lista/Helio and similar forks) ─────────────────
// Values CDP positions on Vat/CdpManager-style forks via their convenience
// `locked(token, user)` / `borrowed(token, user)` getters — verified against
// lista-dao/lista-dao-contracts' own Interaction.sol (2026-07-03). No NFT/
// handle involved (unlike MakerDAO mainnet's DssCdpManager wrapper) — the
// wallet's own address IS the Vat urn key, one urn per (ilk, address).

import { Interface } from "ethers";
import type { Provider } from "ethers";
import { batchStaticCall, encodeCall, tryDecode, DEFAULT_MULTICALL3_ADDRESS } from "./multicall.js";
import { getCdpVaultConfig } from "./cdpVaultConfig.js";
import type { CdpVaultPosition, UnderlyingAmount } from "./types.js";

const INTERACTION_IFACE = new Interface([
  "function locked(address token, address usr) view returns (uint256)",
  "function borrowed(address token, address usr) view returns (uint256)",
  "function hay() view returns (address)",
]);
const ERC20_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

export interface DetectCdpVaultOptions {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  multicallAddress?: string | null;
}

/**
 * Discovers and values MakerDAO-style CDP positions across all seeded
 * forks/collateral-tokens on a chain. One `locked()`+`borrowed()` pair per
 * seeded collateral token — scales with the seed list, not wallet balances.
 */
export async function detectCdpVaultPositions(opts: DetectCdpVaultOptions): Promise<CdpVaultPosition[]> {
  const { provider, chainId, walletAddress } = opts;
  const multicallAddress = opts.multicallAddress ?? DEFAULT_MULTICALL3_ADDRESS;

  const configs = getCdpVaultConfig(chainId);
  if (configs.length === 0) return [];

  const positions: CdpVaultPosition[] = [];

  for (const config of configs) {
    const calls = config.collateralTokens.flatMap((token) => [
      { target: config.interactionAddress, allowFailure: true, callData: encodeCall(INTERACTION_IFACE, "locked", [token, walletAddress]) },
      { target: config.interactionAddress, allowFailure: true, callData: encodeCall(INTERACTION_IFACE, "borrowed", [token, walletAddress]) },
    ]);
    const results = await batchStaticCall(provider, calls, multicallAddress);

    const active: { token: string; lockedRaw: bigint; borrowedRaw: bigint }[] = [];
    for (let i = 0; i < config.collateralTokens.length; i++) {
      const lockedRaw = tryDecode<bigint>(INTERACTION_IFACE, "locked", results[i * 2].returnData, results[i * 2].success) ?? 0n;
      const borrowedRaw = tryDecode<bigint>(INTERACTION_IFACE, "borrowed", results[i * 2 + 1].returnData, results[i * 2 + 1].success) ?? 0n;
      if (lockedRaw > 0n || borrowedRaw > 0n) active.push({ token: config.collateralTokens[i], lockedRaw, borrowedRaw });
    }
    if (active.length === 0) continue;

    // Stablecoin address is fetched dynamically (not seeded) — different
    // forks brand it differently (lisUSD/HAY here) but expose it the same way.
    const [hayResult] = await batchStaticCall(provider, [
      { target: config.interactionAddress, allowFailure: true, callData: encodeCall(INTERACTION_IFACE, "hay") },
    ], multicallAddress);
    const stableAddr = tryDecode<string>(INTERACTION_IFACE, "hay", hayResult.returnData, hayResult.success);

    const tokenAddrs = [...new Set([...active.map((a) => a.token), ...(stableAddr ? [stableAddr] : [])])];
    const metaCalls = tokenAddrs.flatMap((addr) => [
      { target: addr, allowFailure: true, callData: encodeCall(ERC20_IFACE, "symbol") },
      { target: addr, allowFailure: true, callData: encodeCall(ERC20_IFACE, "decimals") },
    ]);
    const metaResults = await batchStaticCall(provider, metaCalls, multicallAddress);
    const meta = new Map<string, { symbol: string; decimals: number }>();
    tokenAddrs.forEach((addr, i) => {
      const symbol = tryDecode<string>(ERC20_IFACE, "symbol", metaResults[i * 2].returnData, metaResults[i * 2].success) ?? "?";
      const dec = tryDecode<bigint>(ERC20_IFACE, "decimals", metaResults[i * 2 + 1].returnData, metaResults[i * 2 + 1].success);
      meta.set(addr, { symbol, decimals: dec !== null ? Number(dec) : 18 });
    });

    const mk = (addr: string, amt: bigint): UnderlyingAmount => {
      const m = meta.get(addr) ?? { symbol: "?", decimals: 18 };
      return { tokenAddress: addr, symbol: m.symbol, decimals: m.decimals, amountRaw: amt, amount: Number(amt) / 10 ** m.decimals };
    };

    for (const a of active) {
      positions.push({
        type: "cdp-vault",
        kind: "makerdao-style-cdp",
        chainId,
        interactionAddress: config.interactionAddress,
        protocolLabel: config.label,
        collateral: mk(a.token, a.lockedRaw),
        debt: mk(stableAddr ?? "0x0000000000000000000000000000000000000000", a.borrowedRaw),
      });
    }
  }

  return positions;
}
