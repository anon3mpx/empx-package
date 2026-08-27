// Smoke tests for the remaining two adapters, both using "ask the contract
// for a real address" — zero external whale-hunting, zero guessing:
//   - V2 LP: every Uniswap-V2-style pair permanently locks MINIMUM_LIQUIDITY
//     to address(0) on first mint — so address(0) ALWAYS holds a real,
//     nonzero LP balance on any live pair. We fetch a real pair from EmpX's
//     own verified SushiswapV2Adapter factory, then test address(0)'s share.
//   - V3 NFT: we ask the (now-verified) Arbitrum Uniswap V3 PositionManager
//     for an arbitrary EXISTING tokenId via tokenByIndex(), then ownerOf()
//     that token to get a REAL current position holder — on-chain, no search.
import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
import { detectUniV2LpPositions } from "../src/positions/uniV2LpAdapter.js";
import { detectUniV3Positions } from "../src/positions/uniV3PositionAdapter.js";

const cfg = chains.arbitrum;
const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);
const ZERO = "0x0000000000000000000000000000000000000000";

// ─── V2 LP ──────────────────────────────────────────────────────────────────
console.log("=== Uniswap-V2-style LP adapter ===\n");
const SUSHI_V2_FACTORY = "0xc35DADB65012eC5796536bD9864eD8773aBc74C4"; // EmpX's own verified adapter factory (Arbitrum)
const factory = new ethers.Contract(SUSHI_V2_FACTORY, [
  "function allPairsLength() view returns (uint256)",
  "function allPairs(uint256) view returns (address)",
], provider);

const pairCount: bigint = await factory.allPairsLength();
console.log(`Sushi V2 factory has ${pairCount} pairs on-chain. Picking pair #0...`);
const pairAddress: string = await factory.allPairs(0);
console.log(`Pair address: ${pairAddress}`);

const pair = new ethers.Contract(pairAddress, ["function balanceOf(address) view returns (uint256)"], provider);
const zeroBalance: bigint = await pair.balanceOf(ZERO);
console.log(`address(0)'s LP balance (permanently locked MINIMUM_LIQUIDITY): ${zeroBalance}\n`);

if (zeroBalance > 0n) {
  const lpPositions = await detectUniV2LpPositions({
    provider, chainId: cfg.chainId,
    candidates: [{ address: pairAddress, balanceRaw: zeroBalance }],
  });
  for (const p of lpPositions) {
    console.log(`  ${p.positionTokenSymbol}: ${p.underlying.map((u) => `${u.amount.toFixed(8)} ${u.symbol}`).join(" + ")}`);
  }
  console.log(`\n${lpPositions.length}/1 candidate confirmed + valued as a V2-style LP position.`);
} else {
  console.log("(pair #0 had zero locked liquidity at address(0) — unusual; would try another pair index)");
}

// ─── V3 NFT position ────────────────────────────────────────────────────────
console.log("\n\n=== Uniswap-V3-style NFT position adapter (Arbitrum) ===\n");
const NFPM = "0xC36442b4a4522E871399CD717aBDD847Ab11FE88"; // verified in v3PositionManagers.ts
const nfpm = new ethers.Contract(NFPM, [
  "function totalSupply() view returns (uint256)",
  "function tokenByIndex(uint256) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
], provider);

const totalSupply: bigint = await nfpm.totalSupply();
console.log(`PositionManager totalSupply: ${totalSupply} NFTs ever minted`);
// Pick an index somewhat into the middle of the range — more likely to be a
// currently-open, non-burned position than the very first ever minted.
const pickIndex = totalSupply - 500n;
const tokenId: bigint = await nfpm.tokenByIndex(pickIndex);
const owner: string = await nfpm.ownerOf(tokenId);
console.log(`Sampled tokenId ${tokenId}, currently owned by: ${owner}\n`);

const nftPositions = await detectUniV3Positions({
  provider, chainId: cfg.chainId, walletAddress: owner,
});
console.log(`Wallet ${owner} holds ${nftPositions.length} open V3 position(s) via the configured position manager(s):`);
for (const p of nftPositions) {
  const u = p.underlying;
  console.log(`  tokenId=${p.tokenId} fee=${p.feeTierBps}bps range=[${p.tickLower},${p.tickUpper}] inRange=${p.inRange}`);
  console.log(`    underlying: ${u.map((x) => `${x.amount.toFixed(6)} ${x.symbol}`).join(" + ")}`);
  console.log(`    uncollected fees: ${p.uncollectedFees.map((x) => `${x.amount.toFixed(6)} ${x.symbol}`).join(" + ")}`);
}
