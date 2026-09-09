import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
import { detectSlipstreamPositions } from "../src/positions/uniV3PositionAdapter.js";

const cfg = chains.base;
const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);
const PM = "0x827922686190790b37229fd06084350e74485b72"; // Aerodrome Slipstream PM, verified

const nfpm = new ethers.Contract(PM, [
  "function totalSupply() view returns (uint256)",
  "function tokenByIndex(uint256) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
  "function positions(uint256) view returns (uint96,address,address,address,int24,int24,int24,uint128,uint256,uint256,uint128,uint128)",
], provider);

const total: bigint = await nfpm.totalSupply();
console.log(`Aerodrome Slipstream PM: ${total} positions minted. Finding a currently-open one...`);

let owner: string | null = null;
for (const off of [100n, 400n, 1500n, 5000n, 12000n]) {
  if (off >= total) continue;
  const tid = await nfpm.tokenByIndex(total - off);
  const pos = await nfpm.positions(tid);
  if (pos[7] > 0n) { owner = await nfpm.ownerOf(tid); console.log(`  open position tokenId ${tid} (liq ${pos[7]}) owner ${owner}`); break; }
}
if (!owner) { console.log("no open position found in sample — try wider sampling"); process.exit(0); }

console.log("\nRunning detectSlipstreamPositions()...\n");
const positions = await detectSlipstreamPositions({ provider, chainId: cfg.chainId, walletAddress: owner });
console.log(`Wallet holds ${positions.length} open Slipstream position(s):`);
for (const p of positions) {
  console.log(`  [${p.kind}] tokenId=${p.tokenId} tickSpacing=${p.tickSpacing} range=[${p.tickLower},${p.tickUpper}] inRange=${p.inRange}`);
  console.log(`    underlying: ${p.underlying.map((x) => `${x.amount.toFixed(6)} ${x.symbol}`).join(" + ")}`);
  console.log(`    uncollected fees: ${p.uncollectedFees.map((x) => `${x.amount.toFixed(6)} ${x.symbol}`).join(" + ")}`);
}
