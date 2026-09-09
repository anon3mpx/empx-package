import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
const provider = new ethers.JsonRpcProvider(chains.arbitrum.rpcUrl);
const candidates = [
  "0x227fD8AAf5e86a96881e2CCE3393F53247537b34", // CurveStableSwap(susdai/usdc)
  "0xDb403792c55bFE26beaeF235986D4F106E40Ee6F", // Tricrypto(usdt/weth/wbtc)
];
const iface = new ethers.Interface([
  "function N_COINS() view returns (uint256)",
  "function coins(uint256) view returns (address)",
  "function coins(int128) view returns (address)",
  "function balances(uint256) view returns (uint256)",
  "function balances(int128) view returns (uint256)",
  "function get_virtual_price() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function name() view returns (string)",
]);
for (const addr of candidates) {
  console.log(`\n${addr}:`);
  for (const fn of ["N_COINS", "coins(uint256)", "coins(int128)", "balances(uint256)", "balances(int128)", "get_virtual_price", "totalSupply", "name"]) {
    try {
      const baseFn = fn.split("(")[0];
      const args = fn.includes("(") ? [0] : [];
      const data = iface.encodeFunctionData(fn.includes("(") ? fn : baseFn, args);
      const raw = await provider.call({ to: addr, data });
      const decoded = iface.decodeFunctionResult(fn.includes("(") ? fn : baseFn, raw);
      console.log(`  ${fn} -> ${decoded[0]}`);
    } catch (e) { console.log(`  ${fn} -> revert/not implemented`); }
  }
}
