import assert from "node:assert/strict";
import { Interface } from "ethers";
import type { Provider } from "ethers";
import { detectLiquityPositions } from "./liquityAdapter.js";
import type {
  WalletNftDiscoveryRequest,
  WalletNftDiscoverySource,
} from "./discovery/types.js";

const WALLET = "0x00000000000000000000000000000000000000aa";
const OTHER = "0x00000000000000000000000000000000000000bb";
const COLLATERAL = "0x0000000000000000000000000000000000000001";
const TROVE_MANAGER = "0x0000000000000000000000000000000000000002";
const TROVE_NFT = "0x0000000000000000000000000000000000000003";
const ACTIVE_POOL = "0x0000000000000000000000000000000000000004";
const STABLECOIN = "0x0000000000000000000000000000000000000005";

const registryIface = new Interface([
  "function totalCollaterals() view returns (uint256)",
  "function getToken(uint256 index) view returns (address)",
  "function getTroveManager(uint256 index) view returns (address)",
]);
const managerIface = new Interface([
  "function troveNFT() view returns (address)",
  "function getTroveStatus(uint256 troveId) view returns (uint8)",
  "function getLatestTroveData(uint256 troveId) view returns (tuple(uint256 entireDebt, uint256 entireColl, uint256 redistBoldDebtGain, uint256 redistCollGain, uint256 accruedInterest, uint256 recordedDebt, uint256 annualInterestRate, uint256 weightedRecordedDebt, uint256 accruedBatchManagementFee, uint256 lastInterestRateAdjTime))",
  "function activePool() view returns (address)",
]);
const nftIface = new Interface([
  "function balanceOf(address owner) view returns (uint256)",
  "function ownerOf(uint256 tokenId) view returns (address)",
]);
const tokenIface = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);
const activePoolIface = new Interface([
  "function boldToken() view returns (address)",
]);

class LiquityProvider {
  async call(tx: { to?: string; data?: string }): Promise<string> {
    const target = String(tx.to).toLowerCase();
    const data = String(tx.data);
    const selector = data.slice(0, 10);

    if (selector === registryIface.getFunction("totalCollaterals")!.selector) {
      return registryIface.encodeFunctionResult("totalCollaterals", [1n]);
    }
    if (selector === registryIface.getFunction("getToken")!.selector) {
      return registryIface.encodeFunctionResult("getToken", [COLLATERAL]);
    }
    if (selector === registryIface.getFunction("getTroveManager")!.selector) {
      return registryIface.encodeFunctionResult("getTroveManager", [TROVE_MANAGER]);
    }
    if (selector === managerIface.getFunction("troveNFT")!.selector) {
      return managerIface.encodeFunctionResult("troveNFT", [TROVE_NFT]);
    }
    if (selector === nftIface.getFunction("balanceOf")!.selector) {
      return nftIface.encodeFunctionResult("balanceOf", [2n]);
    }
    if (selector === nftIface.getFunction("ownerOf")!.selector) {
      const [tokenId] = nftIface.decodeFunctionData("ownerOf", data);
      return nftIface.encodeFunctionResult("ownerOf", [tokenId === 7n ? WALLET : OTHER]);
    }
    if (selector === managerIface.getFunction("getTroveStatus")!.selector) {
      return managerIface.encodeFunctionResult("getTroveStatus", [1n]);
    }
    if (selector === managerIface.getFunction("getLatestTroveData")!.selector) {
      return managerIface.encodeFunctionResult("getLatestTroveData", [[
        2_000n,
        3_000n,
        0n,
        0n,
        0n,
        2_000n,
        50_000_000_000_000_000n,
        0n,
        0n,
        0n,
      ]]);
    }
    if (selector === managerIface.getFunction("activePool")!.selector) {
      return managerIface.encodeFunctionResult("activePool", [ACTIVE_POOL]);
    }
    if (selector === activePoolIface.getFunction("boldToken")!.selector) {
      return activePoolIface.encodeFunctionResult("boldToken", [STABLECOIN]);
    }
    if (selector === tokenIface.getFunction("symbol")!.selector) {
      return tokenIface.encodeFunctionResult("symbol", [
        target === COLLATERAL.toLowerCase() ? "COLL" : "BOLD",
      ]);
    }
    if (selector === tokenIface.getFunction("decimals")!.selector) {
      return tokenIface.encodeFunctionResult("decimals", [18]);
    }
    throw new Error(`unexpected call ${target} ${selector}`);
  }
}

async function main(): Promise<void> {
  const requests: WalletNftDiscoveryRequest[] = [];
  const nftDiscoverySource: WalletNftDiscoverySource = {
    async discoverReceivedTokenIds(request) {
      requests.push(request);
      return {
        source: "fake",
        tokenIds: [7n, 8n],
        scannedFromBlock: 0,
        scannedToBlock: 100,
        indexedThroughBlock: 100,
        complete: true,
        warnings: [],
      };
    },
  };

  const positions = await detectLiquityPositions({
    provider: new LiquityProvider() as unknown as Provider,
    chainId: 999,
    walletAddress: WALLET,
    multicallAddress: null,
    nftDiscoverySource,
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].chainId, 999);
  assert.equal(requests[0].walletAddress, WALLET);
  assert.equal(requests[0].contractAddress.toLowerCase(), TROVE_NFT.toLowerCase());
  assert.deepEqual(positions.map((position) => position.troveId), [7n]);
  assert.equal(positions[0].collateral.amountRaw, 3_000n);
  assert.equal(positions[0].debt.amountRaw, 2_000n);

  console.log("Liquity NFT discovery delegation: 7 assertions passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
