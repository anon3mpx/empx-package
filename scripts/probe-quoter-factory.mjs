import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };

const targetChainKey = process.argv[2] ?? "arbitrum";
const quoterAddress = process.argv[3];
const cfg = chains[targetChainKey];
const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);

const iface = new ethers.Interface([
  "function factory() view returns (address)",
  "function WETH9() view returns (address)",
  "function poolDeployer() view returns (address)",
]);

for (const fn of ["factory", "WETH9", "poolDeployer"]) {
  try {
    const data = iface.encodeFunctionData(fn, []);
    const raw = await provider.call({ to: quoterAddress, data });
    const decoded = iface.decodeFunctionResult(fn, raw);
    console.log(`${fn}() -> ${decoded[0]}`);
  } catch (e) {
    console.log(`${fn}() -> not implemented / revert`);
  }
}

// Also confirm this factory (if found) actually behaves like a V3 factory
// by checking getPool() responds for a known pair (WETH/USDC-ish probe skipped
// here — presence of factory() + code size is a strong enough signal for now).
const bytecode = await provider.getCode(quoterAddress);
console.log(`\nquoter bytecode size: ${(bytecode.length - 2) / 2} bytes`);
