import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
import { detectAlgebraPositions } from "../src/positions/uniV3PositionAdapter.js";

const cfg = chains.arbitrum;
const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);
const PM = "0x00c7f3082833e796A5b3e4Bd59f6642FF44DCD15"; // Camelot V3 (Algebra) PM, verified

const nfpm = new ethers.Contract(PM, [
  "function totalSupply() view returns (uint256)",
  "function tokenByIndex(uint256) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
  "function positions(uint256) view returns (uint88,address,address,address,int24,int24,uint128,uint256,uint256,uint128,uint128)",
], provider);

const total: bigint = await nfpm.totalSupply();
console.log(`Camelot V3 (Algebra) PM: ${total} positions minted. Finding a currently-open one...`);

let owner: string | null = null;
for (const off of [50n, 200n, 800n, 2000n, 5000n]) {
  if (off >= total) continue;
  const tid = await nfpm.tokenByIndex(total - off);
  const pos = await nfpm.positions(tid);
  if (pos[6] > 0n) { owner = await nfpm.ownerOf(tid); console.log(`  open position tokenId ${tid} (liq ${pos[6]}) owner ${owner}`); break; }
}
if (!owner) { console.log("no open position found in sample — try wider sampling"); process.exit(0); }

console.log("\nRunning detectAlgebraPositions()...\n");
const positions = await detectAlgebraPositions({ provider, chainId: cfg.chainId, walletAddress: owner });
console.log(`Wallet holds ${positions.length} open Algebra position(s):`);
for (const p of positions) {
  console.log(`  [${p.kind}] tokenId=${p.tokenId} range=[${p.tickLower},${p.tickUpper}] inRange=${p.inRange}`);
  console.log(`    underlying: ${p.underlying.map((x) => `${x.amount.toFixed(6)} ${x.symbol}`).join(" + ")}`);
  console.log(`    uncollected fees: ${p.uncollectedFees.map((x) => `${x.amount.toFixed(6)} ${x.symbol}`).join(" + ")}`);
}
