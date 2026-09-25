// ─── Positions Discovery Integration Test ─────────────────────────────────────
// Requires RPC: process.env.RPC_URL (prepended to each chain's fallback list)
// or defaults per chain.
// Usage: npx tsx src/tests/positions.test.ts
// Env:
//   POSITIONS_WALLET           target wallet. Default: the Aave Arbitrum
//                              Collector — a verified (aave-address-book)
//                              always-active address that provably holds
//                              aToken positions, so the suite's positive
//                              assertions are deterministic. When overridden
//                              to an arbitrary wallet, count assertions
//                              degrade to warnings (a wallet can legitimately
//                              hold nothing — e.g. a dormant exchange wallet).
//   POSITIONS_LOOKBACK_BLOCKS  eth_getLogs lookback for candidate discovery
//                              (default 300_000 — raise for dormant wallets;
//                              a token received long ago and never moved is
//                              only found with a deep scan)
//   POSITIONS_CHUNK_SIZE       getLogs block range per call (default 5_000;
//                              Arbitrum's public RPC accepts ~90k ranges)
//   POSITIONS_CHAINS           comma-separated chain keys from
//                              all_chains.json (default "arbitrum"; "all"
//                              sweeps every supported chain)

import { JsonRpcProvider } from "ethers";
import chainsJson from "../chains/all_chains.json";
import {
  discoverWalletTokens,
  discoverPositions,
  type DetectedPosition,
  type UnderlyingAmount,
} from "../positions/index.js";

const CUSTOM_WALLET = process.env.POSITIONS_WALLET ?? null;
// Aave V3 Arbitrum Collector (aave-address-book COLLECTOR): public, always
// active, and holds aTokens, so default-run count assertions are deterministic.
const TARGET_WALLET = CUSTOM_WALLET ?? "0x053D55f9B5AF8694c503EB288a1B7E552f590710";
const LOOKBACK_BLOCKS = Number(process.env.POSITIONS_LOOKBACK_BLOCKS ?? 300_000);
const CHUNK_SIZE = Number(process.env.POSITIONS_CHUNK_SIZE ?? 5_000);

// extra eth_getLogs fallbacks where a publicnode endpoint exists — tried only
// when the chain's primary RPC fails a chunk (several public RPCs gate getLogs)
const FALLBACK_RPCS: Record<string, string[]> = {
  arbitrum: ["https://arbitrum-one-rpc.publicnode.com"],
  bsc: ["https://bsc-rpc.publicnode.com"],
  base: ["https://base-rpc.publicnode.com"],
  optimism: ["https://optimism-rpc.publicnode.com"],
  polygon: ["https://polygon-bor-rpc.publicnode.com"],
  avalanche: ["https://avalanche-c-chain-rpc.publicnode.com"],
};

// chain list comes from the SDK's own registry (all_chains.json), not a
// hardcoded subset — POSITIONS_CHAINS="all" covers every supported chain
const ALL_CHAINS = Object.entries(chainsJson).map(([key, cfg]) => ({
  key,
  name: (cfg as { name: string }).name,
  id: (cfg as { chainId: number }).chainId,
  rpcs: [(cfg as { rpcUrl: string }).rpcUrl, ...(FALLBACK_RPCS[key] ?? [])],
}));

const chainFilter = (process.env.POSITIONS_CHAINS ?? "arbitrum").toLowerCase();
const CHAINS_TO_TEST = ALL_CHAINS.filter(
  (c) => chainFilter === "all" || chainFilter.split(",").map((s) => s.trim()).includes(c.key),
);

const FUNGIBLE_KINDS = ["erc4626-vault", "aave-atoken", "uniswap-v2-lp", "curve-pool", "compound-v2-ctoken", "balancer-bpt", "sovryn-itoken", "layerbank-ltoken", "sovryn-dex-pool-token"];
const NFT_KINDS = ["uniswap-v3-position", "slipstream-position", "algebra-position", "ramses-v3-position", "algebra-integral-position"];

let passed = 0;
let failed = 0;
let warned = 0;

function assert(condition: boolean, name: string) {
  if (condition) { passed++; console.log(`  ✓ ${name}`); return; }
  failed++;
  console.error(`  ✗ FAIL: ${name}`);
}

/** Count-based assertions only hold for the deterministic default wallet —
 *  an arbitrary POSITIONS_WALLET can legitimately hold nothing. */
function assertPositive(condition: boolean, name: string) {
  if (CUSTOM_WALLET === null) return assert(condition, name);
  if (condition) { passed++; console.log(`  ✓ ${name}`); return; }
  warned++;
  console.log(`  ⚠ ${name} (soft — custom wallet may legitimately have none)`);
}

function isUnderlying(u: UnderlyingAmount): boolean {
  return typeof u.symbol === "string" && u.symbol.length > 0
    && typeof u.amount === "number" && Number.isFinite(u.amount) && u.amount >= 0
    && typeof u.amountRaw === "bigint" && u.amountRaw >= 0n
    && /^0x[0-9a-fA-F]{40}$/.test(u.tokenAddress);
}

/** Structural validation per position type — mirrors the DetectedPosition
 *  union in positions/types.ts. Returns an error string, or null if valid. */
function validatePosition(p: DetectedPosition): string | null {
  if (p.type === "fungible") {
    if (!FUNGIBLE_KINDS.includes(p.kind)) return `unknown fungible kind: ${p.kind}`;
    if (typeof p.positionTokenSymbol !== "string" || p.positionTokenSymbol.length === 0) return "missing positionTokenSymbol";
    if (typeof p.balance !== "number" || !(p.balance > 0)) return `bad balance: ${p.balance}`;
    if (!Array.isArray(p.underlying) || p.underlying.length === 0) return "empty underlying";
    if (!p.underlying.every(isUnderlying)) return "malformed underlying entry";
    return null;
  }
  if (p.type === "nft") {
    if (!NFT_KINDS.includes(p.kind)) return `unknown nft kind: ${p.kind}`;
    if (typeof p.positionManagerLabel !== "string" || p.positionManagerLabel.length === 0) return "missing positionManagerLabel";
    if (typeof p.tokenId !== "bigint") return "tokenId not bigint";
    if (typeof p.tickLower !== "number" || typeof p.tickUpper !== "number" || p.tickLower > p.tickUpper) return `bad tick range [${p.tickLower},${p.tickUpper}]`;
    if (typeof p.inRange !== "boolean") return "inRange not boolean";
    if (!Array.isArray(p.underlying) || p.underlying.length < 1 || !p.underlying.every(isUnderlying)) return "malformed underlying";
    if (!Array.isArray(p.uncollectedFees) || p.uncollectedFees.length < 1 || !p.uncollectedFees.every(isUnderlying)) return "malformed uncollectedFees";
    return null;
  }
  if (p.type === "trove") {
    if (typeof p.troveManagerLabel !== "string") return "missing troveManagerLabel";
    if (typeof p.troveId !== "bigint") return "troveId not bigint";
    if (p.status !== "active" && p.status !== "zombie") return `bad status: ${p.status}`;
    if (!isUnderlying(p.collateral) || !isUnderlying(p.debt)) return "malformed collateral/debt";
    return null;
  }
  if (p.type === "morpho-blue") {
    if (!/^0x[0-9a-fA-F]{64}$/.test(p.marketId)) return `bad marketId: ${p.marketId}`;
    if (!p.supplied && !p.collateral && !p.debt) return "no supplied/collateral/debt leg";
    if ([p.supplied, p.collateral, p.debt].some((u) => u && !isUnderlying(u))) return "malformed supplied/collateral/debt";
    return null;
  }
  if (p.type === "compound-v3") {
    if (typeof p.cometLabel !== "string") return "missing cometLabel";
    if (!Array.isArray(p.collateral) || !p.collateral.every(isUnderlying)) return "malformed collateral";
    if (!p.supplied && !p.debt && p.collateral.length === 0) return "empty comet position";
    if ([p.supplied, p.debt].some((u) => u && !isUnderlying(u))) return "malformed supplied/debt";
    return null;
  }
  if (p.type === "cdp-vault") {
    if (typeof p.protocolLabel !== "string") return "missing protocolLabel";
    if (!isUnderlying(p.collateral) || !isUnderlying(p.debt)) return "malformed collateral/debt";
    return null;
  }
  if (p.type === "trove-v1") {
    if (typeof p.protocolLabel !== "string") return "missing protocolLabel";
    if (!isUnderlying(p.collateral) || !isUnderlying(p.debt)) return "malformed collateral/debt";
    return null;
  }
  return `unknown type: ${(p as any).type}`;
}

async function testChain(chain: typeof CHAINS_TO_TEST[number]) {
  console.log(`\n── ${chain.name} (${chain.id}) — wallet ${TARGET_WALLET} ──`);
  const rpcUrls = process.env.RPC_URL ? [process.env.RPC_URL, ...chain.rpcs] : chain.rpcs;
  const providers = rpcUrls.map((url) => new JsonRpcProvider(url));

  // ── discoverWalletTokens: zero-indexer candidate scan ────────────────────

  let candidates: Awaited<ReturnType<typeof discoverWalletTokens>> = [];
  try {
    candidates = await discoverWalletTokens({
      providers, chainId: chain.id, walletAddress: TARGET_WALLET,
      lookbackBlocks: LOOKBACK_BLOCKS, chunkSize: CHUNK_SIZE,
    });
    assert(Array.isArray(candidates), "discoverWalletTokens: returns array");
    assertPositive(candidates.length > 0, `discoverWalletTokens: found ${candidates.length} candidate token(s)`);
    assert(
      candidates.every((c) => /^0x[0-9a-fA-F]{40}$/.test(c.address) && typeof c.balanceRaw === "bigint" && c.balanceRaw > 0n),
      "discoverWalletTokens: all candidates have address + nonzero balanceRaw",
    );
  } catch (err: any) {
    console.error(`  discoverWalletTokens error: ${err.message}`);
    assert(false, "discoverWalletTokens succeeds");
    return;
  }

  // ── discoverPositions: full 15-adapter pipeline ──────────────────────────

  let positions: DetectedPosition[] = [];
  try {
    positions = await discoverPositions({
      provider: providers[0], chainId: chain.id,
      walletAddress: TARGET_WALLET, candidateTokens: candidates,
    });
    assert(Array.isArray(positions), "discoverPositions: returns array");
  } catch (err: any) {
    console.error(`  discoverPositions error: ${err.message}`);
    assert(false, "discoverPositions succeeds");
    return;
  }

  // ── structural validation of every detected position ─────────────────────

  const invalid = positions.map((p) => ({ p, err: validatePosition(p) })).filter((x) => x.err !== null);
  assert(invalid.length === 0, `discoverPositions: all ${positions.length} position(s) structurally valid${invalid.length ? ` (first bad: ${invalid[0].err})` : ""}`);
  assert(positions.every((p) => p.chainId === chain.id), "discoverPositions: every position carries the right chainId");
  assertPositive(positions.length > 0, `discoverPositions: found ${positions.length} DeFi position(s)`);

  // ── breakdown ────────────────────────────────────────────────────────────

  const byKind = new Map<string, number>();
  for (const p of positions) byKind.set(p.kind, (byKind.get(p.kind) ?? 0) + 1);
  if (byKind.size > 0) {
    for (const [kind, count] of byKind) console.log(`  [${kind}] ×${count}`);
    const sample = positions[0];
    const sampleDesc = sample.type === "fungible"
      ? `${sample.positionTokenSymbol} balance=${sample.balance.toFixed(4)} underlying=${sample.underlying.map((u) => `${u.amount.toFixed(4)} ${u.symbol}`).join(" + ")}`
      : sample.type === "nft"
        ? `${sample.positionManagerLabel} tokenId=${sample.tokenId} inRange=${sample.inRange} underlying=${sample.underlying.map((u) => `${u.amount.toFixed(4)} ${u.symbol}`).join(" + ")}`
        : `${sample.kind}`;
    console.log(`  sample: ${sampleDesc}`);
  } else {
    console.log(`  no DeFi positions among ${candidates.length} candidate token(s) — expected for wallets that only hold plain ERC-20s`);
  }
}

async function main() {
  console.log(`\n═══ Positions Discovery Integration Test ═══`);
  console.log(`lookback: ${LOOKBACK_BLOCKS} blocks per chain`);

  for (const chain of CHAINS_TO_TEST) {
    await testChain(chain);
  }

  console.log(`\n${"─".repeat(60)}`);
  console.log(`PASSED: ${passed}`);
  console.log(`WARNED: ${warned}${CUSTOM_WALLET ? " (custom wallet — count checks soft)" : ""}`);
  console.log(`FAILED: ${failed}`);
  console.log(`${"─".repeat(60)}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("Test crashed:", err.message || err);
  process.exit(1);
});
