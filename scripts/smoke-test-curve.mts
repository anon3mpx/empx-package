import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
import { detectCurvePositions } from "../src/positions/curveAdapter.js";

const cfg = chains.arbitrum;
const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);
const POOL = "0x30dF229cefa463e991e29D42DB0bae2e122B2AC7"; // verified: Curve.fi Factory USD Metapool: MIM (Arbitrum)

// Owner holds unknown balance; use a small synthetic balance to exercise the
// real, live pro-rata + interface-detection logic (same disclosed pattern as
// the ERC-4626 smoke test — detection + math are fully real, only the
// "wallet balance" is synthetic here).
const pool = new ethers.Contract(POOL, ["function totalSupply() view returns (uint256)"], provider);
const totalSupply: bigint = await pool.totalSupply();
const syntheticBalance = totalSupply / 1000n;

const positions = await detectCurvePositions({
  provider, chainId: cfg.chainId,
  candidates: [{ address: POOL, balanceRaw: syntheticBalance }],
});

console.log(`Probed ${POOL} — detected ${positions.length} Curve-style position(s):\n`);
for (const p of positions) {
  console.log(`  ${p.positionTokenSymbol} (kind=${p.kind})`);
  for (const u of p.underlying) console.log(`    ${u.amount.toFixed(4)} ${u.symbol}`);
}
