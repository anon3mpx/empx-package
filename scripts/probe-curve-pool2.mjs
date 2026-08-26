import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
const provider = new ethers.JsonRpcProvider(chains.arbitrum.rpcUrl);
const POOL = "0x30dF229cefa463e991e29D42DB0bae2e122B2AC7";
const c = new ethers.Contract(POOL, [
  "function N_COINS() view returns (uint256)",
  "function coins(uint256) view returns (address)",
  "function balances(uint256) view returns (uint256)",
  "function get_virtual_price() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function name() view returns (string)",
  "function symbol() view returns (string)",
], provider);
for (const fn of ["N_COINS", "totalSupply", "name", "symbol", "get_virtual_price"]) {
  try { console.log(`${fn}() -> ${await c[fn]()}`); } catch (e) { console.log(`${fn}() -> revert`); }
}
for (let i = 0; i < 2; i++) {
  try { console.log(`coins(${i}) -> ${await c.coins(i)}`); } catch (e) { console.log(`coins(${i}) -> revert`); }
  try { console.log(`balances(${i}) -> ${await c.balances(i)}`); } catch (e) { console.log(`balances(${i}) -> revert`); }
}
const zeroBal = await c.balanceOf("0x0000000000000000000000000000000000000000").catch(() => "revert");
console.log(`balanceOf(0x0) -> ${zeroBal}`);
