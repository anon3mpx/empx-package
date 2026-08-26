// ─── Balancer-style Vault registry (V2 and V3 forks) ─────────────────────────────
//
// Both versions share the same core shape: a singleton Vault contract holds
// every pool's token balances; the pool itself is an ERC-20 (the BPT — the
// wallet's LP receipt). They differ in how a pool's tokens/balances are
// looked up:
//   - V2: pools are keyed by a `bytes32 poolId` (first 20 bytes = pool
//     address), read via `vault.getPoolTokens(poolId)`. The poolId itself
//     comes from the pool contract's own `getPoolId()`.
//   - V3: pools are keyed directly by address, read via
//     `vault.getPoolTokenInfo(pool)` — no poolId indirection.
//
// PHUX (docs.balancer.fi-compatible V2 fork) and Tide (runs BOTH a V2 and a
// V3 vault simultaneously) confirmed on PulseChain 2026-07-03:
//   - PHUX vault: sourced from DefiLlama's own shared `registries/balancer.js`
//     (`'phux': { pulse: { vault: '0x7F51AC3...' } }`, default helperType
//     'v2' = onChainTvl = genuine Balancer V2 shape).
//   - Tide vaultV2/vaultV3: extracted directly from Tide's own production
//     frontend bundle (0xtide.com's Next.js chain-config object, chainId:369
//     block — `contracts.balancer.vaultV2` / `vaultV3`), not a guess. Both
//     addresses confirmed to have real deployed bytecode on PulseChain via
//     `eth_getCode`. Notably Tide's V3 vault is a DIFFERENT address than the
//     canonical cross-chain deterministic Balancer V3 vault
//     (0xbA1333333333a1BA1108E8412f11850A5C319bA9, which has NO code on
//     PulseChain) — do not assume the canonical address applies to every
//     chain; always confirm bytecode presence first.

export interface BalancerVaultConfig {
  label: string;
  version: "v2" | "v3";
  vaultAddress: string;
}

export const BALANCER_CONFIG: Record<number, BalancerVaultConfig[]> = {
  369: [
    { label: "PHUX", version: "v2", vaultAddress: "0x7F51AC3df6A034273FB09BB29e383FCF655e473c" },
    { label: "Tide", version: "v2", vaultAddress: "0xBA12222222228d8Ba445958a75a0704d566BF2C8" },
    { label: "Tide", version: "v3", vaultAddress: "0x634F6B9Cd1f860314871548d2224362825384B2D" },
  ],
  // Sonic, Avalanche: canonical cross-chain deterministic vault addresses
  // (same bytes as PulseChain's Tide V3 vault would use IF deployed there —
  // it isn't; see note above). Both sourced from DefiLlama's own
  // registries/balancer.js ('beethovenx-v3': sonic, 'balancer-v3': avax) and
  // confirmed via eth_getCode on 2026-07-04.
  146: [
    { label: "Beethoven X (Beets)", version: "v3", vaultAddress: "0xbA1333333333a1BA1108E8412f11850A5C319bA9" },
  ],
  43114: [
    { label: "Balancer", version: "v2", vaultAddress: "0xBA12222222228d8Ba445958a75a0704d566BF2C8" },
    { label: "Balancer", version: "v3", vaultAddress: "0xbA1333333333a1BA1108E8412f11850A5C319bA9" },
    // Embr — independent Balancer V2 fork on Avalanche (DefiLlama's own
    // 'embr' registry entry, separate from the canonical Balancer vault).
    { label: "Embr", version: "v2", vaultAddress: "0xad68ea482860cd7077a5d0684313dd3a9bc70fbb" },
  ],
  // Berachain: two independent V2-style forks confirmed via DefiLlama's own
  // registries ('burrbear', 'beraswap'); no canonical V3 vault deployment
  // found on this chain as of 2026-07-04.
  80094: [
    { label: "BurrBear", version: "v2", vaultAddress: "0xBE09E71BDc7b8a50A05F7291920590505e3C7744" },
    // Confirmed via Berachain's own official docs (docs.berachain.com/build/
    // bex/deployed-contracts): this is BEX, Berachain's native/official DEX
    // — same address DefiLlama's registry independently labels "beraswap".
    { label: "BEX", version: "v2", vaultAddress: "0x4Be03f781C497A489E3cB0287833452cA9B9E80B" },
  ],
};

export function getBalancerConfig(chainId: number): BalancerVaultConfig[] {
  return BALANCER_CONFIG[chainId] ?? [];
}
