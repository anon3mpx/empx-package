import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
import { detectClPositions } from "../src/positions/uniV3PositionAdapter.js";

const cfg = chains.avalanche;
const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);
const PM = "0x0B4478e810D48B5882D4019D435A2f864Bab4F39"; // Pharaoh V3 PM, verified

const nfpm = new ethers.Contract(PM, [
  "function totalSupply() view returns (uint256)",
  "function tokenByIndex(uint256) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
  // Ramses-V3-shaped: 10 fields, no nonce/operator (confirmed against
  // PharaohExchange/pharaoh-contracts' own RamsesV3PositionManager.sol).
  "function positions(uint256) view returns (address,address,int24,int24,int24,uint128,uint256,uint256,uint128,uint128)",
], provider);

const total: bigint = await nfpm.totalSupply();
console.log(`Pharaoh V3 PM: ${total} positions minted. Finding a currently-open one...`);

let owner: string | null = null;
for (const off of [50n, 200n, 800n, 2000n, 5000n, 10000n, 30000n, 50000n, 70000n, 90000n]) {
  if (off >= total) continue;
  const tid = await nfpm.tokenByIndex(total - off);
  const pos = await nfpm.positions(tid);
  if (pos[5] > 0n) { owner = await nfpm.ownerOf(tid); console.log(`  open position tokenId ${tid} (liq ${pos[5]}) owner ${owner}`); break; }
}
if (!owner) { console.log("no open position found in sample — try wider sampling"); process.exit(0); }

console.log("\nRunning detectClPositions() on Avalanche (Uniswap V3 + Pharaoh V3 in one pass)...\n");
const positions = await detectClPositions({ provider, chainId: cfg.chainId, walletAddress: owner, maxPositionsPerManager: 100 });
console.log(`Wallet ${owner} holds ${positions.length} open CL position(s):`);
for (const p of positions) {
  const u = p.underlying;
  console.log(`  [${p.kind}] pm=${p.positionManagerLabel} tokenId=${p.tokenId} tickSpacing=${p.tickSpacing} range=[${p.tickLower},${p.tickUpper}] inRange=${p.inRange}`);
  console.log(`    underlying: ${u.map((x) => `${x.amount.toFixed(6)} ${x.symbol}`).join(" + ")}`);
}
