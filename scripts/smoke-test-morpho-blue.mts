import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
import { detectMorphoBluePositions } from "../src/positions/morphoBlueAdapter.js";

const cfg = chains.base;
const provider = new ethers.JsonRpcProvider("https://base.drpc.org"); // Base's default public RPC is heavily rate-limited
const owner = "0x7bee8D37FBA61a6251a08b957d502C56E2A50FAb"; // real large USDC/USDe borrower, found via Morpho's own API

const positions = await detectMorphoBluePositions({ provider, chainId: cfg.chainId, walletAddress: owner });
console.log(`Wallet ${owner} holds ${positions.length} Morpho Blue position(s):`);
for (const p of positions) {
  console.log(`  [${p.kind}] ${p.marketLabel} marketId=${p.marketId}`);
  if (p.supplied) console.log(`    supplied:   ${p.supplied.amount.toFixed(6)} ${p.supplied.symbol}`);
  if (p.collateral) console.log(`    collateral: ${p.collateral.amount.toFixed(6)} ${p.collateral.symbol}`);
  if (p.debt) console.log(`    debt:       ${p.debt.amount.toFixed(6)} ${p.debt.symbol}`);
}
