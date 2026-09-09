import assert from "node:assert/strict";
import { getAddress, Interface } from "ethers";
import type { Provider } from "ethers";
import { discoverAaveV3UserTokens } from "./aaveV3Discovery.js";
import { AAVE_V3_POOLS, getAaveV3Pool } from "./aaveV3Pools.js";

const WALLET = "0x00000000000000000000000000000000000000aa";
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const A_WETH = "0x4d5F47FA6A74757f35C14fD3a6Ef8E3C9BC514E8";
const STABLE_DEBT = "0x0000000000000000000000000000000000000001";
const VARIABLE_DEBT = "0x6df1C1E379bC5a00a7b4C6e67A203333772f45A8";

const DATA_IFACE = new Interface([
  "function getAllReservesTokens() view returns (tuple(string symbol, address tokenAddress)[])",
  "function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebt, uint256 currentVariableDebt, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 liquidityRate, uint256 stableBorrowRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)",
  "function getReserveTokensAddresses(address asset) view returns (address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress)",
]);

class AaveMockProvider {
  constructor(readonly chainId: number) {}

  async getNetwork(): Promise<{ chainId: bigint }> {
    return { chainId: BigInt(this.chainId) };
  }

  async call(tx: { to?: string; data?: string } = {}): Promise<string> {
    const data = tx.data ?? "0x";
    if (data.startsWith(DATA_IFACE.getFunction("getAllReservesTokens")!.selector)) {
      return DATA_IFACE.encodeFunctionResult("getAllReservesTokens", [[
        { symbol: "WETH", tokenAddress: WETH },
      ]]);
    }
    if (data.startsWith(DATA_IFACE.getFunction("getUserReserveData")!.selector)) {
      return DATA_IFACE.encodeFunctionResult("getUserReserveData", [
        100n, 0n, 50n, 0n, 0n, 0n, 0n, 0, false,
      ]);
    }
    if (data.startsWith(DATA_IFACE.getFunction("getReserveTokensAddresses")!.selector)) {
      return DATA_IFACE.encodeFunctionResult("getReserveTokensAddresses", [
        A_WETH, STABLE_DEBT, VARIABLE_DEBT,
      ]);
    }
    throw new Error("unexpected aave test call");
  }
}

class FailingProvider {
  async getNetwork(): Promise<{ chainId: bigint }> {
    return { chainId: 1n };
  }
  async call(): Promise<string> {
    throw new Error("rpc down");
  }
}

async function main(): Promise<void> {
  assert.equal(getAaveV3Pool(1)?.protocolDataProvider, AAVE_V3_POOLS[1].protocolDataProvider);
  assert.equal(getAaveV3Pool(999), null);

  const found = await discoverAaveV3UserTokens({
    provider: new AaveMockProvider(1) as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    multicallAddress: null,
  });
  assert.deepEqual(found, [
    { address: getAddress(A_WETH), balanceRaw: 100n },
    { address: getAddress(VARIABLE_DEBT), balanceRaw: 50n },
  ]);

  const emptyChain = await discoverAaveV3UserTokens({
    provider: new AaveMockProvider(999) as unknown as Provider,
    chainId: 999,
    walletAddress: WALLET,
    multicallAddress: null,
  });
  assert.deepEqual(emptyChain, []);

  const failed = await discoverAaveV3UserTokens({
    provider: new FailingProvider() as unknown as Provider,
    chainId: 1,
    walletAddress: WALLET,
    multicallAddress: null,
  });
  assert.deepEqual(failed, []);

  console.log("aave v3 discovery: 5 assertions passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
