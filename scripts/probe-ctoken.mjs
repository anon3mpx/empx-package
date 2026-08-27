import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
const provider = new ethers.JsonRpcProvider(chains.bsc.rpcUrl);
const VUSDC_CORE = "0x17C07e0c232f2f80DfDbd7a95b942D893A4C5ACb"; // verified: Venus docs + BscScan
const c = new ethers.Contract(VUSDC_CORE, [
  "function exchangeRateStored() view returns (uint256)",
  "function underlying() view returns (address)",
  "function balanceOf(address) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
], provider);
for (const fn of ["exchangeRateStored", "underlying", "totalSupply", "symbol", "decimals"]) {
  try { console.log(`${fn}() -> ${await c[fn]()}`); } catch (e) { console.log(`${fn}() -> revert: ${e.message.slice(0, 80)}`); }
}
