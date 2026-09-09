import assert from "node:assert/strict";
import { getAddress, Interface } from "ethers";
import type { Provider } from "ethers";
import {
  batchStaticCall,
  DEFAULT_MULTICALL3_ADDRESS,
  encodeCall,
} from "../multicall.js";
import { resolveCandidateBalances } from "./resolveBalances.js";

const ERC20_IFACE = new Interface([
  "function balanceOf(address) view returns (uint256)",
]);
const MULTICALL_IFACE = new Interface([
  "function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) returns (tuple(bool success, bytes returnData)[] returnData)",
]);
const WALLET = "0x00000000000000000000000000000000000000aa";
const TOKEN_A = "0x0000000000000000000000000000000000000001";
const TOKEN_B = "0x0000000000000000000000000000000000000002";
const TOKEN_BAD = "0x0000000000000000000000000000000000000003";

class TrackingProvider {
  activeCalls = 0;
  maxActiveCalls = 0;
  callCount = 0;

  constructor(
    readonly chainId: number,
    readonly balances: Record<string, bigint | "malformed"> = {},
  ) {}

  async getNetwork(): Promise<{ chainId: bigint }> {
    return { chainId: BigInt(this.chainId) };
  }

  async call(tx: { to?: string }): Promise<string> {
    this.callCount++;
    this.activeCalls++;
    this.maxActiveCalls = Math.max(this.maxActiveCalls, this.activeCalls);
    await new Promise((resolve) => setTimeout(resolve, 2));
    this.activeCalls--;

    const balance = this.balances[String(tx.to).toLowerCase()] ?? 1n;
    if (balance === "malformed") return "0xdeadbeef";
    return ERC20_IFACE.encodeFunctionResult("balanceOf", [balance]);
  }
}

class SuccessfulMulticallProvider {
  async call(): Promise<string> {
    return MULTICALL_IFACE.encodeFunctionResult("aggregate3", [[{
      success: true,
      returnData: ERC20_IFACE.encodeFunctionResult("balanceOf", [1n]),
    }]]);
  }
}

async function main(): Promise<void> {
  const concurrencyProvider = new TrackingProvider(8453);
  const directCalls = Array.from({ length: 20 }, (_, index) => ({
    target: getAddress(`0x${(index + 1).toString(16).padStart(40, "0")}`),
    allowFailure: true,
    callData: encodeCall(ERC20_IFACE, "balanceOf", [WALLET]),
  }));

  const directResults = await batchStaticCall(
    concurrencyProvider as unknown as Provider,
    directCalls,
    null,
    { directCallConcurrency: 6 },
  );
  assert.equal(directResults.length, 20);
  assert.equal(directResults.every((result) => result.success), true);
  assert.ok(
    concurrencyProvider.maxActiveCalls <= 6,
    `direct fallback reached ${concurrencyProvider.maxActiveCalls} active calls`,
  );

  await assert.rejects(
    batchStaticCall(
      new SuccessfulMulticallProvider() as unknown as Provider,
      directCalls.slice(0, 1),
      DEFAULT_MULTICALL3_ADDRESS,
      { directCallConcurrency: 0 },
    ),
    /directCallConcurrency must be a positive integer/,
  );

  const balanceProvider = new TrackingProvider(8453, {
    [TOKEN_A.toLowerCase()]: 10n,
    [TOKEN_B.toLowerCase()]: 0n,
    [TOKEN_BAD.toLowerCase()]: "malformed",
  });
  const balances = await resolveCandidateBalances({
    provider: balanceProvider as unknown as Provider,
    chainId: 8453,
    walletAddress: WALLET,
    tokenAddresses: [TOKEN_A, TOKEN_A.toLowerCase(), TOKEN_B, TOKEN_BAD],
    multicallAddress: null,
    balanceChunkSize: 2,
    directCallConcurrency: 6,
  });

  assert.deepEqual(balances.candidates, [
    { address: getAddress(TOKEN_A), balanceRaw: 10n },
  ]);
  assert.deepEqual(balances.warnings.map((warning) => warning.code), [
    "BALANCE_READ_FAILED",
  ]);
  assert.equal(balanceProvider.callCount, 3, "duplicate token addresses are read once");

  const wrongChainProvider = new TrackingProvider(8453, {
    [TOKEN_A.toLowerCase()]: 10n,
  });
  await assert.rejects(
    resolveCandidateBalances({
      provider: wrongChainProvider as unknown as Provider,
      chainId: 42161,
      walletAddress: WALLET,
      tokenAddresses: [TOKEN_A],
      multicallAddress: null,
    }),
    /PROVIDER_CHAIN_MISMATCH/,
  );
  assert.equal(wrongChainProvider.callCount, 0);

  console.log("candidate balance resolution: 10 assertions passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
