import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
const provider = new ethers.JsonRpcProvider(chains.arbitrum.rpcUrl);
const addrs = [
  "0x445FE580eF8d70FF569aB36e80c647af338db351",
  "0x78CF256256C8089d68Cde634Cf7cDEFb39286470",
  "0x4c2Af2Df2a7E567B5155879720619EA06C5BB15D",
  "0xb17b674D9c5CB2e441F8e196a2f048A81355d031",
  "0xd4F94D0aaa640BBb72b5EEc2D85F6D114D81a88E",
  "0x0E9fBb167DF83EdE3240D6a5fa5d40c6C6851e15",
];
const iface = new ethers.Interface([
  "function pool_count() view returns (uint256)",
  "function pool_list(uint256) view returns (address)",
]);
for (const [i, addr] of addrs.entries()) {
  try {
    const c = new ethers.Contract(addr, iface, provider);
    const count = await c.pool_count();
    console.log(`id ${i} (${addr}): pool_count = ${count}`);
  } catch (e) {
    console.log(`id ${i} (${addr}): no pool_count`);
  }
}
