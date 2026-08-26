// Smoke test: real ERC-4626 vault via detectErc4626Positions, against a real
// Morpho MetaMorpho vault on Base (Gauntlet USDC Core — address confirmed via
// Morpho's own app.morpho.org URL routing, a reliable first-party source).
import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
import { detectErc4626Positions } from "../src/positions/erc4626Adapter.js";

const VAULT = "0xc0c5689e6f4D256E861F65465b691aeEcC0dEb12"; // Gauntlet USDC Core, Base — verified via app.morpho.org

const cfg = chains.base;
const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);

const vaultIface = new ethers.Interface([
  "function owner() view returns (address)",
  "function balanceOf(address) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
]);
const vault = new ethers.Contract(VAULT, vaultIface, provider);

const owner: string = await vault.owner();
const totalSupply: bigint = await vault.totalSupply();
console.log(`Vault owner (on-chain, zero guessing): ${owner}`);
console.log(`Vault totalSupply: ${totalSupply}`);

const ownerBalance: bigint = await vault.balanceOf(owner);
console.log(`Owner's own share balance: ${ownerBalance}\n`);

let candidateBalance = ownerBalance;
let candidateAddress = owner;
let synthetic = false;

if (candidateBalance === 0n) {
  // Owner holds none — fall back to a synthetic nonzero balance purely to
  // demonstrate the CONVERSION math works against the real, live vault
  // (asset() + convertToAssets() are both real on-chain calls either way;
  // only the "wallet balance" itself is synthetic in this fallback case).
  synthetic = true;
  candidateBalance = totalSupply / 1000n || 1_000_000n; // arbitrary small share for demo
  console.log("(Owner holds 0 shares — using a synthetic demo balance to exercise the real conversion math.)\n");
}

const positions = await detectErc4626Positions({
  provider,
  chainId: cfg.chainId,
  candidates: [{ address: VAULT, balanceRaw: candidateBalance }],
});

for (const p of positions) {
  const u = p.underlying[0];
  console.log(`  ${p.positionTokenSymbol.padEnd(10)} shares=${p.balance}  underlying=${u.symbol} ${u.amount} ${synthetic ? "(synthetic balance, real conversion)" : "(fully real)"}`);
}
console.log(`\n${positions.length}/1 candidate confirmed as an ERC-4626 vault position.`);
