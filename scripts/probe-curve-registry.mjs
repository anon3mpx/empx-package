import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
const provider = new ethers.JsonRpcProvider(chains.arbitrum.rpcUrl);

const ADDRESS_PROVIDER = "0x0000000022D53366457F9d5E68Ec105046FC4383"; // verified: same address on all Curve-deployed chains
const ap = new ethers.Contract(ADDRESS_PROVIDER, [
  "function get_address(uint256) view returns (address)",
  "function max_id() view returns (uint256)",
], provider);

const maxId = await ap.max_id();
console.log(`max_id: ${maxId}`);
for (let id = 0n; id <= maxId; id++) {
  const addr = await ap.get_address(id).catch(() => null);
  console.log(`  id ${id} -> ${addr}`);
}

// id 7 is documented as MetaRegistry in Curve's own docs — verify by calling
// a MetaRegistry-specific function on whatever it returns.
const metaRegistryAddr = await ap.get_address(7n);
console.log(`\nTrying MetaRegistry at ${metaRegistryAddr}...`);
const metaRegistry = new ethers.Contract(metaRegistryAddr, [
  "function pool_count() view returns (uint256)",
  "function pool_list(uint256) view returns (address)",
  "function get_coins(address) view returns (address[8])",
  "function get_balances(address) view returns (uint256[8])",
  "function get_lp_token(address) view returns (address)",
  "function get_n_coins(address) view returns (uint256)",
], provider);

const poolCount = await metaRegistry.pool_count().catch((e) => `ERROR: ${e.message}`);
console.log(`pool_count: ${poolCount}`);
if (typeof poolCount === "bigint" && poolCount > 0n) {
  const poolAddr = await metaRegistry.pool_list(0n);
  const lpToken = await metaRegistry.get_lp_token(poolAddr);
  const nCoins = await metaRegistry.get_n_coins(poolAddr);
  const coins = await metaRegistry.get_coins(poolAddr);
  const balances = await metaRegistry.get_balances(poolAddr);
  console.log(`pool #0: ${poolAddr}, lpToken: ${lpToken}, nCoins: ${nCoins}`);
  console.log(`coins: ${coins.slice(0, Number(nCoins))}`);
  console.log(`balances: ${balances.slice(0, Number(nCoins))}`);
}
