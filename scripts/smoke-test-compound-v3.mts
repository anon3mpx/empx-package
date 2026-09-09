import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
import { detectCompoundV3Positions } from "../src/positions/compoundV3Adapter.js";

const cfg = chains.arbitrum;
const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);
// Real Compound V3 (Comet) USDC-market borrower on Arbitrum, found via a
// SupplyCollateral event trace (no whale-hunting/guessing).
const owner = "0xf8f629239414e21cD8682174b6Ae2557201f19c6";

const positions = await detectCompoundV3Positions({ provider, chainId: cfg.chainId, walletAddress: owner });
console.log(`Wallet ${owner} holds ${positions.length} Compound V3 position(s):`);
for (const p of positions) {
  console.log(`  [${p.kind}] ${p.cometLabel}`);
  if (p.supplied) console.log(`    supplied:   ${p.supplied.amount.toFixed(6)} ${p.supplied.symbol}`);
  if (p.debt) console.log(`    debt:       ${p.debt.amount.toFixed(6)} ${p.debt.symbol}`);
  for (const c of p.collateral) console.log(`    collateral: ${c.amount.toFixed(6)} ${c.symbol}`);
}
