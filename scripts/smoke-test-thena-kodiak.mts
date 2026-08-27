import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
import { detectClPositions } from "../src/positions/uniV3PositionAdapter.js";

async function run(chainKey: string, pmAddress: string, positionsAbi: string, liqIdx: number) {
  const cfg = chains[chainKey];
  const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);
  const nfpm = new ethers.Contract(pmAddress, [
    "function totalSupply() view returns (uint256)",
    "function tokenByIndex(uint256) view returns (uint256)",
    "function ownerOf(uint256) view returns (address)",
    positionsAbi,
  ], provider);
  const total: bigint = await nfpm.totalSupply();
  console.log(`${chainKey} PM ${pmAddress}: ${total} positions minted`);
  let owner: string | null = null;
  for (const off of [50n, 200n, 800n, 2000n, 5000n, 10000n, 15000n]) {
    if (off >= total) continue;
    const tid = await nfpm.tokenByIndex(total - off);
    const pos = await nfpm.positions(tid);
    if (pos[liqIdx] > 0n) { owner = await nfpm.ownerOf(tid); console.log(`  open position tokenId ${tid} owner ${owner}`); break; }
  }
  if (!owner) { console.log("  no open position found in sample"); return; }
  const positions = await detectClPositions({ provider, chainId: cfg.chainId, walletAddress: owner });
  console.log(`  wallet holds ${positions.length} CL position(s):`);
  for (const p of positions) {
    console.log(`    [${p.kind}] pm=${p.positionManagerLabel} tokenId=${p.tokenId} range=[${p.tickLower},${p.tickUpper}] inRange=${p.inRange}`);
    console.log(`      underlying: ${p.underlying.map((x) => `${x.amount.toFixed(6)} ${x.symbol}`).join(" + ")}`);
  }
}

console.log("=== THENA (Algebra) on BSC ===");
await run("bsc", "0xa51ADb08Cbe6Ae398046A23bec013979816B77Ab",
  "function positions(uint256) view returns (uint88,address,address,address,int24,int24,uint128,uint256,uint256,uint128,uint128)", 6);

console.log("\n=== Kodiak V3 on Berachain ===");
await run("berachain", "0xFE5E8C83FFE4d9627A75EaA7Fee864768dB989bD",
  "function positions(uint256) view returns (uint96,address,address,address,uint24,int24,int24,uint128,uint256,uint256,uint128,uint128)", 7);
