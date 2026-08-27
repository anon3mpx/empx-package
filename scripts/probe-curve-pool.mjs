import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
const provider = new ethers.JsonRpcProvider(chains.arbitrum.rpcUrl);
const REGISTRY = "0xb17b674D9c5CB2e441F8e196a2f048A81355d031";
const registry = new ethers.Contract(REGISTRY, [
  "function pool_count() view returns (uint256)",
  "function pool_list(uint256) view returns (address)",
  "function get_lp_token(address) view returns (address)",
  "function get_n_coins(address) view returns (uint256)",
  "function get_coins(address) view returns (address[8])",
  "function get_balances(address) view returns (uint256[8])",
], provider);

for (let i = 0n; i < 5n; i++) {
  const pool = await registry.pool_list(i);
  const lpToken = await registry.get_lp_token(pool).catch(() => null);
  const nCoins = await registry.get_n_coins(pool).catch(() => null);
  console.log(`pool #${i}: ${pool}  lpToken=${lpToken}  nCoins=${nCoins}`);
}
