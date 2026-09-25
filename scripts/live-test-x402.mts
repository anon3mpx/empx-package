// Live test: real x402 payments against QuickNode on Base Sepolia.
//
//   npx tsx scripts/live-test-x402.mts new-key   # print a throwaway test key
//   X402_TEST_KEY=0x... npx tsx scripts/live-test-x402.mts
//
// Makes 3 paid RPC calls (~$0.003 of TEST USDC) through createX402Provider,
// printing each settlement transaction. The key is read from the environment
// and never printed. Use a throwaway key: never one that holds real funds.

import { Contract, JsonRpcProvider, Wallet, formatUnits } from "ethers";
import { createX402Provider, quicknodeX402Endpoint } from "../src/wallet/x402Provider.js";

const BASE_SEPOLIA = 84532;
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"; // Circle USDC, Base Sepolia
const PUBLIC_RPC = "https://sepolia.base.org"; // free RPC, used only for balance checks

if (process.argv[2] === "new-key") {
  const w = Wallet.createRandom();
  console.log(`address:     ${w.address}`);
  console.log(`private key: ${w.privateKey}`);
  console.log("\nFund the address with Base Sepolia USDC, then run with X402_TEST_KEY set.");
  process.exit(0);
}

const key = process.env.X402_TEST_KEY;
if (!key) {
  console.error("Set X402_TEST_KEY to the throwaway key (or run with `new-key` to create one).");
  process.exit(1);
}

const signer = new Wallet(key);
const usdc = new Contract(USDC, ["function balanceOf(address) view returns (uint256)"], new JsonRpcProvider(PUBLIC_RPC, BASE_SEPOLIA));
const balance = async () => (await usdc.balanceOf(signer.address)) as bigint;

console.log(`payer:   ${signer.address}`);
const before = await balance();
console.log(`balance: ${formatUnits(before, 6)} USDC (Base Sepolia)`);
if (before < 3_000n) {
  console.error("Not enough test USDC: need at least 0.003. Fund the address and retry.");
  process.exit(1);
}

const provider = createX402Provider({
  endpoint: quicknodeX402Endpoint(BASE_SEPOLIA),
  chainId: BASE_SEPOLIA,
  paymentChainIds: [BASE_SEPOLIA],
  paymentSigner: signer,
  onPayment: (p) =>
    console.log(`  paid ${p.amount} on ${p.network} → tx ${p.settlement?.transaction || "(no receipt)"}`),
});

let failed = false;
for (const [label, call] of [
  ["eth_blockNumber", () => provider.send("eth_blockNumber", [])],
  ["eth_gasPrice", () => provider.send("eth_gasPrice", [])],
  ["eth_getBalance", () => provider.send("eth_getBalance", [signer.address, "latest"])],
] as const) {
  try {
    console.log(`${label}: ${await call()}`);
  } catch (e: any) {
    failed = true;
    console.error(`${label} FAILED: ${e.code ?? ""} ${e.message}`);
    if (e.context) console.error(`  context: ${JSON.stringify(e.context)}`);
  }
}
provider.destroy();

const after = await balance();
console.log(`balance: ${formatUnits(after, 6)} USDC (spent ${formatUnits(before - after, 6)})`);
console.log(failed ? "\nLIVE TEST FAILED" : "\nLIVE TEST PASSED");
process.exit(failed ? 1 : 0);
