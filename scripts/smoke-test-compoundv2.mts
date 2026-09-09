import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
import { detectCompoundV2Positions } from "../src/positions/compoundV2Adapter.js";

const cfg = chains.bsc;
const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);
const VUSDC = "0xecA88125a5ADbe82614ffC12D0DB554E2e2867C8"; // verified: Venus vUSDC, BSC

const vToken = new ethers.Contract(VUSDC, ["function totalSupply() view returns (uint256)"], provider);
const totalSupply: bigint = await vToken.totalSupply();
const syntheticBalance = totalSupply / 1_000_000n; // small fraction, real live exchange rate applied

const positions = await detectCompoundV2Positions({
  provider, chainId: cfg.chainId,
  candidates: [{ address: VUSDC, balanceRaw: syntheticBalance }],
});

console.log(`Probed ${VUSDC} (Venus vUSDC) — detected ${positions.length} position(s):\n`);
for (const p of positions) {
  console.log(`  ${p.positionTokenSymbol} (kind=${p.kind}) balance=${p.balance.toFixed(6)}`);
  for (const u of p.underlying) console.log(`    -> ${u.amount.toFixed(4)} ${u.symbol}`);
}
