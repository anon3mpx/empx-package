// Smoke test: real on-chain Aave V3 positions via the new detectAaveAtokenPositions
// adapter, run against Aave's own Collector contract on Arbitrum (a real,
// verified address — cross-checked via the official aave-address-book repo
// against a search-engine result, both agreeing on the Pool address).
//
// Fully on-chain sourced: we ask Aave's OWN Pool contract for its reserve
// list + aToken addresses (zero external trust, zero guessed addresses),
// then check the Collector's balance of each, then run the SDK adapter.

import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };
import { detectAaveAtokenPositions } from "../src/positions/aaveAdapter.js";

const AAVE_V3_POOL_ARBITRUM = "0x794a61358D6845594F94dc1DB02A252b5b4814aD"; // verified: aave-address-book + search cross-check
const AAVE_V3_COLLECTOR_ARBITRUM = "0x053D55f9B5AF8694c503EB288a1B7E552f590710"; // verified: aave-address-book

const POOL_IFACE = new ethers.Interface([
  "function getReservesList() view returns (address[])",
  "function getReserveData(address asset) view returns (tuple(tuple(uint256 data) configuration, uint128 liquidityIndex, uint128 currentLiquidityRate, uint128 variableBorrowIndex, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, uint16 id, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint128 accruedToTreasury, uint128 unbacked, uint128 isolationModeTotalDebt))",
]);
const ERC20_IFACE = new ethers.Interface(["function balanceOf(address) view returns (uint256)"]);

const cfg = chains.arbitrum;
const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);
const pool = new ethers.Contract(AAVE_V3_POOL_ARBITRUM, POOL_IFACE, provider);

console.log("Fetching Aave V3 Arbitrum reserve list on-chain...");
const reserves: string[] = await pool.getReservesList();
console.log(`  ${reserves.length} reserve assets found`);

const aTokens: string[] = [];
for (const asset of reserves) {
  const data = await pool.getReserveData(asset);
  aTokens.push(data.aTokenAddress);
}
console.log(`  ${aTokens.length} aToken addresses derived (100% on-chain, zero seed list)\n`);

console.log(`Checking Collector (${AAVE_V3_COLLECTOR_ARBITRUM}) balance of each aToken...`);
const candidates: { address: string; balanceRaw: bigint }[] = [];
for (const aToken of aTokens) {
  const erc20 = new ethers.Contract(aToken, ERC20_IFACE, provider);
  const balance: bigint = await erc20.balanceOf(AAVE_V3_COLLECTOR_ARBITRUM);
  if (balance > 0n) candidates.push({ address: aToken, balanceRaw: balance });
}
console.log(`  ${candidates.length} nonzero aToken balances found\n`);

console.log("Running detectAaveAtokenPositions()...\n");
const positions = await detectAaveAtokenPositions({
  provider,
  chainId: cfg.chainId,
  candidates,
});

for (const p of positions) {
  const u = p.underlying[0];
  console.log(`  ${p.positionTokenSymbol.padEnd(12)} balance=${p.balance.toFixed(4).padStart(14)}  underlying=${u.symbol} ${u.amount.toFixed(4)}`);
}
console.log(`\n${positions.length}/${candidates.length} candidates confirmed + valued as Aave positions.`);
