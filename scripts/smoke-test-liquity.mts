import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
import { detectLiquityPositions } from "../src/positions/liquityAdapter.js";

const cfg = chains.hyperevm;
// Public RPC caps eth_getLogs at 1000 blocks; use a wider-range RPC for this test.
const provider = new ethers.JsonRpcProvider("https://hyperliquid.drpc.org");
const owner = "0x91191D0EbdbF928829C2e66C7BFE23d6D241a260"; // known real Felix trove owner

const positions = await detectLiquityPositions({
  provider, chainId: cfg.chainId, walletAddress: owner,
  logChunkBlocks: 10_000, maxLogChunks: 60,
});
console.log(`Wallet ${owner} holds ${positions.length} Trove position(s):`);
for (const p of positions) {
  console.log(`  [${p.kind}] ${p.troveManagerLabel} troveId=${p.troveId} status=${p.status} interestRate=${p.annualInterestRateBps.toFixed(2)}bps`);
  console.log(`    collateral: ${p.collateral.amount.toFixed(6)} ${p.collateral.symbol}`);
  console.log(`    debt:       ${p.debt.amount.toFixed(6)} ${p.debt.symbol}`);
}
