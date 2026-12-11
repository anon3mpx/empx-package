import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getAddress, Interface, ZeroAddress, zeroPadValue, type Provider } from "ethers";
import {
  DEFAULT_MULTICALL3_ADDRESS,
  detectAaveAtokenPositions,
  detectBalancerPositions,
  detectCdpVaultPositions,
  detectClPositions,
  detectCompoundV2Positions,
  detectCompoundV3Positions,
  detectCurvePositions,
  detectErc4626Positions,
  detectLayerBankPositions,
  detectLiquityV1Positions,
  detectMorphoBluePositions,
  detectSovrynDexPositions,
  detectSovrynLoanTokenPositions,
  discoverPositions,
  getBalancerConfig,
  getCdpVaultConfig,
  getClPositionManagers,
  getCompoundV3Markets,
  getLiquityV1Config,
  getMorphoBlueConfig,
  RpcTransferDiscoverySource,
  TRANSFER_TOPIC,
} from "./index.js";
import { SqdTransferDiscoverySource } from "./sqd.js";

const WALLET = getAddress("0x00000000000000000000000000000000000000aa");
const TOKEN_A = getAddress("0x0000000000000000000000000000000000000a01");
const TOKEN_B = getAddress("0x0000000000000000000000000000000000000b02");
const TOKEN_C = getAddress("0x0000000000000000000000000000000000000c03");
const OWNER_ADDR = getAddress("0x0000000000000000000000000000000000000d04");
const POOL_ADDR = getAddress("0x0000000000000000000000000000000000000e05");
const STABLE_ADDR = getAddress("0x0000000000000000000000000000000000000f06");

const MC_IFACE = new Interface([
  "function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) returns (tuple(bool success, bytes returnData)[] returnData)",
]);

function makeMockProvider(
  handler: (target: string, data: string) => string | null,
): { provider: Provider; stats: { rpcCalls: number; mcCalls: number; directCalls: number } } {
  const stats = { rpcCalls: 0, mcCalls: 0, directCalls: 0 };
  const provider = {
    async call(tx: { to?: string; data?: string }): Promise<string> {
      stats.rpcCalls++;
      const target = String(tx.to).toLowerCase();
      const data = String(tx.data ?? "0x");
      if (target === DEFAULT_MULTICALL3_ADDRESS.toLowerCase()) {
        stats.mcCalls++;
        const [calls] = MC_IFACE.decodeFunctionData("aggregate3", data);
        const results = calls.map((c: { target: string; callData: string }) => {
          const out = handler(c.target.toLowerCase(), c.callData);
          return out === null ? { success: false, returnData: "0x" } : { success: true, returnData: out };
        });
        return MC_IFACE.encodeFunctionResult("aggregate3", [results]);
      }
      stats.directCalls++;
      const out = handler(target, data);
      if (out === null) throw new Error("CALL_EXCEPTION");
      return out;
    },
  } as unknown as Provider;
  return { provider, stats };
}

const ERC20 = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
]);

describe("positions — all 15 adapters, Multicall3 coalescing, and native fetch SQD", () => {
  it("coalesces 30 Base candidate tokens into <= 4 Multicall3 RPCs and respects multicallAddress: null", async () => {
    const candidates = Array.from({ length: 30 }, (_, i) => ({
      address: getAddress(`0x${(i + 0x1000).toString(16).padStart(40, "0")}`),
      balanceRaw: 1_000_000n,
    }));

    const { provider, stats } = makeMockProvider(() => null);
    const res = await discoverPositions({
      provider,
      chainId: 8453,
      walletAddress: WALLET,
      candidateTokens: candidates,
    });
    assert.deepEqual(res, []);
    assert.ok(stats.rpcCalls <= 4, `expected <= 4 coalesced RPCs, got ${stats.rpcCalls}`);

    const { provider: directProv, stats: directStats } = makeMockProvider(() => null);
    await discoverPositions({
      provider: directProv,
      chainId: 8453,
      walletAddress: WALLET,
      candidateTokens: candidates.slice(0, 2),
      multicallAddress: null,
    });
    assert.equal(directStats.mcCalls, 0, "multicallAddress: null must NEVER hit Multicall3");
  });

  it("detects ERC-4626 vaults with distinct share vs underlying decimals", async () => {
    const vault = new Interface([
      "function asset() view returns (address)",
      "function convertToAssets(uint256) view returns (uint256)",
    ]);
    const { provider } = makeMockProvider((target, data) => {
      if (target === TOKEN_A.toLowerCase()) {
        if (data.startsWith(vault.getFunction("asset")!.selector)) return vault.encodeFunctionResult("asset", [TOKEN_B]);
        if (data.startsWith(vault.getFunction("convertToAssets")!.selector)) return vault.encodeFunctionResult("convertToAssets", [1_050_000n]);
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["mUSDC"]);
        if (data.startsWith(ERC20.getFunction("decimals")!.selector)) return ERC20.encodeFunctionResult("decimals", [18]);
      }
      if (target === TOKEN_B.toLowerCase()) {
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["USDC"]);
        if (data.startsWith(ERC20.getFunction("decimals")!.selector)) return ERC20.encodeFunctionResult("decimals", [6]);
      }
      return null;
    });

    const out = await detectErc4626Positions({
      provider,
      chainId: 8453,
      candidates: [{ address: TOKEN_A, balanceRaw: 10n ** 18n }],
    });
    assert.equal(out.length, 1);
    assert.equal(out[0].kind, "erc4626-vault");
    assert.equal(out[0].positionTokenDecimals, 18);
    assert.equal(out[0].balance, 1);
    assert.equal(out[0].underlying[0].amount, 1.05);
  });

  it("detects Aave V3 supply aTokens and flags variable debt tokens with isDebt: true", async () => {
    const aave = new Interface([
      "function UNDERLYING_ASSET_ADDRESS() view returns (address)",
      "function DEBT_TOKEN_REVISION() view returns (uint256)",
    ]);
    const { provider } = makeMockProvider((target, data) => {
      if (target === TOKEN_A.toLowerCase()) {
        if (data.startsWith(aave.getFunction("UNDERLYING_ASSET_ADDRESS")!.selector)) return aave.encodeFunctionResult("UNDERLYING_ASSET_ADDRESS", [TOKEN_C]);
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["aUSDC"]);
      }
      if (target === TOKEN_B.toLowerCase()) {
        if (data.startsWith(aave.getFunction("UNDERLYING_ASSET_ADDRESS")!.selector)) return aave.encodeFunctionResult("UNDERLYING_ASSET_ADDRESS", [TOKEN_C]);
        if (data.startsWith(aave.getFunction("DEBT_TOKEN_REVISION")!.selector)) return aave.encodeFunctionResult("DEBT_TOKEN_REVISION", [1n]);
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["variableDebtUSDC"]);
      }
      if (target === TOKEN_C.toLowerCase()) {
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["USDC"]);
        if (data.startsWith(ERC20.getFunction("decimals")!.selector)) return ERC20.encodeFunctionResult("decimals", [6]);
      }
      return null;
    });

    const out = await detectAaveAtokenPositions({
      provider,
      chainId: 42161,
      candidates: [
        { address: TOKEN_A, balanceRaw: 5_000_000n },
        { address: TOKEN_B, balanceRaw: 2_000_000n },
      ],
    });
    assert.equal(out.length, 2);
    assert.equal(out[0].isDebt, undefined);
    assert.equal(out[0].underlying[0].amount, 5);
    assert.equal(out[1].isDebt, true);
    assert.equal(out[1].underlying[0].amount, 2);
  });

  it("detects Compound V2 cTokens, Sovryn iTokens, and LayerBank native-underlying LTokens", async () => {
    const iface = new Interface([
      "function exchangeRateStored() view returns (uint256)",
      "function underlying() view returns (address)",
      "function tokenPrice() view returns (uint256)",
      "function loanTokenAddress() view returns (address)",
      "function exchangeRate() view returns (uint256)",
    ]);

    const { provider } = makeMockProvider((target, data) => {
      if (target === TOKEN_A.toLowerCase()) {
        if (data.startsWith(iface.getFunction("exchangeRateStored")!.selector)) return iface.encodeFunctionResult("exchangeRateStored", [2n * 10n ** 18n]);
        if (data.startsWith(iface.getFunction("underlying")!.selector)) return iface.encodeFunctionResult("underlying", [TOKEN_C]);
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["vUSDC"]);
      }
      if (target === TOKEN_B.toLowerCase()) {
        if (data.startsWith(iface.getFunction("tokenPrice")!.selector)) return iface.encodeFunctionResult("tokenPrice", [1_500_000_000_000_000_000n]);
        if (data.startsWith(iface.getFunction("loanTokenAddress")!.selector)) return iface.encodeFunctionResult("loanTokenAddress", [TOKEN_C]);
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["iUSDC"]);
      }
      if (target === POOL_ADDR.toLowerCase()) {
        if (data.startsWith(iface.getFunction("exchangeRate")!.selector)) return iface.encodeFunctionResult("exchangeRate", [10n ** 18n]);
        if (data.startsWith(iface.getFunction("underlying")!.selector)) return iface.encodeFunctionResult("underlying", [ZeroAddress]);
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["lRBTC"]);
      }
      if (target === TOKEN_C.toLowerCase()) {
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["USDC"]);
        if (data.startsWith(ERC20.getFunction("decimals")!.selector)) return ERC20.encodeFunctionResult("decimals", [6]);
      }
      return null;
    });

    const c2 = await detectCompoundV2Positions({ provider, chainId: 56, candidates: [{ address: TOKEN_A, balanceRaw: 1_000_000n }] });
    assert.equal(c2[0].kind, "compound-v2-ctoken");
    assert.equal(c2[0].underlying[0].amount, 2);

    const sov = await detectSovrynLoanTokenPositions({ provider, chainId: 30, candidates: [{ address: TOKEN_B, balanceRaw: 2_000_000n }] });
    assert.equal(sov[0].kind, "sovryn-itoken");
    assert.equal(sov[0].underlying[0].amount, 3);

    const lb = await detectLayerBankPositions({ provider, chainId: 30, candidates: [{ address: POOL_ADDR, balanceRaw: 2n * 10n ** 18n }] });
    assert.equal(lb[0].kind, "layerbank-ltoken");
    assert.equal(lb[0].underlying[0].symbol, "RBTC");
    assert.equal(lb[0].underlying[0].amount, 2);
  });

  it("batches Curve coins(0) probes across all candidates in 1 Step-1 RPC", async () => {
    const curve = new Interface([
      "function coins(uint256) view returns (address)",
      "function balances(uint256) view returns (uint256)",
    ]);
    const nonCurve = Array.from({ length: 10 }, (_, i) => ({
      address: getAddress(`0x${(i + 0x2000).toString(16).padStart(40, "0")}`),
      balanceRaw: 10n ** 18n,
    }));

    const { provider, stats } = makeMockProvider((target, data) => {
      if (target === POOL_ADDR.toLowerCase()) {
        if (data.startsWith(curve.getFunction("coins")!.selector)) {
          const [idx] = curve.decodeFunctionData("coins", data);
          if (idx === 0n) return curve.encodeFunctionResult("coins", [TOKEN_A]);
          if (idx === 1n) return curve.encodeFunctionResult("coins", [TOKEN_B]);
          return null;
        }
        if (data.startsWith(curve.getFunction("balances")!.selector)) {
          const [idx] = curve.decodeFunctionData("balances", data);
          return curve.encodeFunctionResult("balances", [idx === 0n ? 1_000_000_000n : 2_000_000_000n]);
        }
        if (data.startsWith(ERC20.getFunction("totalSupply")!.selector)) return ERC20.encodeFunctionResult("totalSupply", [100n * 10n ** 18n]);
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["2CRV"]);
      }
      if (target === TOKEN_A.toLowerCase() || target === TOKEN_B.toLowerCase()) {
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", [target === TOKEN_A.toLowerCase() ? "USDC" : "USDT"]);
        if (data.startsWith(ERC20.getFunction("decimals")!.selector)) return ERC20.encodeFunctionResult("decimals", [6]);
      }
      return null;
    });

    const out = await detectCurvePositions({
      provider,
      chainId: 42161,
      candidates: [...nonCurve, { address: POOL_ADDR, balanceRaw: 10n * 10n ** 18n }],
    });
    assert.equal(out.length, 1);
    assert.equal(out[0].kind, "curve-pool");
    assert.equal(out[0].underlying[0].amount, 100);
    assert.equal(out[0].underlying[1].amount, 200);
    assert.ok(stats.rpcCalls <= 4, `expected batched Curve <= 4 RPCs (was 24+), got ${stats.rpcCalls}`);
  });

  it("checks CL balanceOf across all managers in 1 RPC and does not poison classifyCache on failure", async () => {
    const managers = getClPositionManagers(8453);
    assert.ok(managers.length >= 2);
    const { provider: zeroProv, stats: zeroStats } = makeMockProvider((_target, data) => {
      if (data.startsWith(ERC20.getFunction("balanceOf")!.selector)) return ERC20.encodeFunctionResult("balanceOf", [0n]);
      return null;
    });
    const empty = await detectClPositions({ provider: zeroProv, chainId: 8453, walletAddress: WALLET });
    assert.deepEqual(empty, []);
    assert.equal(zeroStats.rpcCalls, 1, "zero-balance CL check takes exactly 1 batched RPC");

    // Full V3 valuation on first Base manager
    const v3 = new Interface([
      "function tokenOfOwnerByIndex(address,uint256) view returns (uint256)",
      "function positions(uint256) view returns (uint96,address,address,address,uint24,int24,int24,uint128,uint256,uint256,uint128,uint128)",
      "function getPool(address,address,uint24) view returns (address)",
      "function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)",
    ]);
    const mgr = managers[0];
    const { provider: v3Prov } = makeMockProvider((target, data) => {
      if (target === mgr.positionManager.toLowerCase()) {
        if (data.startsWith(ERC20.getFunction("balanceOf")!.selector)) return ERC20.encodeFunctionResult("balanceOf", [1n]);
        if (data.startsWith(v3.getFunction("tokenOfOwnerByIndex")!.selector)) return v3.encodeFunctionResult("tokenOfOwnerByIndex", [42n]);
        if (data.startsWith(v3.getFunction("positions")!.selector)) {
          return v3.encodeFunctionResult("positions", [0n, ZeroAddress, TOKEN_A, TOKEN_B, 3000, -100, 100, 10n ** 18n, 0n, 0n, 1000n, 2000n]);
        }
      }
      if (target === mgr.factory.toLowerCase() && data.startsWith(v3.getFunction("getPool")!.selector)) {
        return v3.encodeFunctionResult("getPool", [POOL_ADDR]);
      }
      if (target === POOL_ADDR.toLowerCase() && data.startsWith(v3.getFunction("slot0")!.selector)) {
        return v3.encodeFunctionResult("slot0", [2n ** 96n, 0, 0, 1, 1, 0, true]);
      }
      if (target === TOKEN_A.toLowerCase() || target === TOKEN_B.toLowerCase()) {
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", [target === TOKEN_A.toLowerCase() ? "T0" : "T1"]);
        if (data.startsWith(ERC20.getFunction("decimals")!.selector)) return ERC20.encodeFunctionResult("decimals", [18]);
      }
      return null;
    });
    const cl = await detectClPositions({ provider: v3Prov, chainId: 8453, walletAddress: WALLET });
    assert.equal(cl.length, 1);
    assert.equal(cl[0].kind, "uniswap-v3-position");
    assert.equal(cl[0].tokenId, 42n);
    assert.equal(cl[0].inRange, true);
  });

  it("gates Compound V3 via userBasic in 1 RPC when empty and decodes active supply + collateral bitmask", async () => {
    const markets = getCompoundV3Markets(8453);
    assert.ok(markets.length >= 1);
    const comet = new Interface([
      "function userBasic(address) view returns (int104,uint64,uint64,uint16,uint8)",
      "function balanceOf(address) view returns (uint256)",
      "function borrowBalanceOf(address) view returns (uint256)",
      "function baseToken() view returns (address)",
      "function numAssets() view returns (uint8)",
      "function getAssetInfo(uint8) view returns (tuple(uint8,address,address,uint64,uint64,uint64,uint64,uint128))",
      "function userCollateral(address,address) view returns (uint128,uint128)",
    ]);

    const { provider: emptyProv, stats: emptyStats } = makeMockProvider((_t, data) => {
      if (data.startsWith(comet.getFunction("userBasic")!.selector)) {
        return comet.encodeFunctionResult("userBasic", [0n, 0n, 0n, 0, 0]);
      }
      return null;
    });
    assert.deepEqual(await detectCompoundV3Positions({ provider: emptyProv, chainId: 8453, walletAddress: WALLET }), []);
    assert.equal(emptyStats.rpcCalls, 1, "empty Compound V3 uses exactly 1 RPC");

    const m0 = markets[0].cometAddress.toLowerCase();
    const { provider } = makeMockProvider((target, data) => {
      if (target === m0) {
        if (data.startsWith(comet.getFunction("userBasic")!.selector)) return comet.encodeFunctionResult("userBasic", [1000n, 0n, 0n, 1, 0]);
        if (data.startsWith(comet.getFunction("balanceOf")!.selector)) return comet.encodeFunctionResult("balanceOf", [5_000_000n]);
        if (data.startsWith(comet.getFunction("borrowBalanceOf")!.selector)) return comet.encodeFunctionResult("borrowBalanceOf", [0n]);
        if (data.startsWith(comet.getFunction("baseToken")!.selector)) return comet.encodeFunctionResult("baseToken", [TOKEN_A]);
        if (data.startsWith(comet.getFunction("numAssets")!.selector)) return comet.encodeFunctionResult("numAssets", [1]);
        if (data.startsWith(comet.getFunction("getAssetInfo")!.selector)) {
          return comet.encodeFunctionResult("getAssetInfo", [[0, TOKEN_B, ZeroAddress, 10n ** 18n, 0n, 0n, 0n, 0n]]);
        }
        if (data.startsWith(comet.getFunction("userCollateral")!.selector)) {
          return comet.encodeFunctionResult("userCollateral", [2n * 10n ** 18n, 0n]);
        }
      }
      if (target === TOKEN_A.toLowerCase()) {
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["USDC"]);
        if (data.startsWith(ERC20.getFunction("decimals")!.selector)) return ERC20.encodeFunctionResult("decimals", [6]);
      }
      if (target === TOKEN_B.toLowerCase()) {
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["WETH"]);
        if (data.startsWith(ERC20.getFunction("decimals")!.selector)) return ERC20.encodeFunctionResult("decimals", [18]);
      }
      return null;
    });

    const out = await detectCompoundV3Positions({ provider, chainId: 8453, walletAddress: WALLET });
    assert.equal(out.length, 1);
    assert.equal(out[0].supplied?.amount, 5);
    assert.equal(out[0].collateral[0].amount, 2);
  });

  it("detects Morpho Blue, Balancer composable-stable V2, SovrynDex, CdpVault, and Liquity V1", async () => {
    // 1. Morpho Blue (Ethereum)
    const morphoCfg = getMorphoBlueConfig(1)!;
    const morpho = new Interface([
      "function position(bytes32,address) view returns (uint256,uint128,uint128)",
      "function market(bytes32) view returns (uint128,uint128,uint128,uint128,uint128,uint128)",
      "function idToMarketParams(bytes32) view returns (address,address,address,address,uint256)",
    ]);
    const m0Id = morphoCfg.markets[0].marketId.toLowerCase();
    const { provider: morphoProv } = makeMockProvider((target, data) => {
      if (target === morphoCfg.morphoAddress.toLowerCase()) {
        if (data.startsWith(morpho.getFunction("position")!.selector)) {
          const [id] = morpho.decodeFunctionData("position", data);
          if (String(id).toLowerCase() === m0Id) return morpho.encodeFunctionResult("position", [100n, 0n, 0n]);
          return morpho.encodeFunctionResult("position", [0n, 0n, 0n]);
        }
        if (data.startsWith(morpho.getFunction("market")!.selector)) {
          return morpho.encodeFunctionResult("market", [5_000_000n, 100n, 0n, 0n, 1n, 0n]);
        }
        if (data.startsWith(morpho.getFunction("idToMarketParams")!.selector)) {
          // Idle market: ZeroAddress collateral should not crash or query ZeroAddress!
          return morpho.encodeFunctionResult("idToMarketParams", [TOKEN_A, ZeroAddress, ZeroAddress, ZeroAddress, 0n]);
        }
      }
      if (target === TOKEN_A.toLowerCase()) {
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["USDC"]);
        if (data.startsWith(ERC20.getFunction("decimals")!.selector)) return ERC20.encodeFunctionResult("decimals", [6]);
      }
      return null;
    });
    const morphoOut = await detectMorphoBluePositions({ provider: morphoProv, chainId: 1, walletAddress: WALLET });
    assert.equal(morphoOut.length, 1);
    assert.equal(morphoOut[0].supplied?.amount, 5);
    assert.equal(morphoOut[0].collateral, undefined);

    // 2. Balancer V2 composable-stable (PulseChain 369) — phantom BPT supply subtraction
    const balVaults = getBalancerConfig(369);
    const v2Vault = balVaults.find((v) => v.version === "v2")!;
    const bptAddr = TOKEN_C;
    const poolId = `${bptAddr.toLowerCase()}${"00".repeat(12)}`;
    const bal = new Interface([
      "function getPoolId() view returns (bytes32)",
      "function getPoolTokens(bytes32) view returns (address[],uint256[],uint256)",
    ]);
    const { provider: balProv } = makeMockProvider((target, data) => {
      if (target === bptAddr.toLowerCase()) {
        if (data.startsWith(bal.getFunction("getPoolId")!.selector)) return bal.encodeFunctionResult("getPoolId", [poolId]);
        if (data.startsWith(ERC20.getFunction("totalSupply")!.selector)) return ERC20.encodeFunctionResult("totalSupply", [1_000_000n * 10n ** 18n]);
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["PHUX-STABLE"]);
      }
      if (target === v2Vault.vaultAddress.toLowerCase() && data.startsWith(bal.getFunction("getPoolTokens")!.selector)) {
        // 999,900 phantom BPT held by vault itself -> effective circulating supply = 100e18!
        return bal.encodeFunctionResult("getPoolTokens", [[bptAddr, TOKEN_A], [999_900n * 10n ** 18n, 10_000_000n], 1n]);
      }
      if (target === TOKEN_A.toLowerCase()) {
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["USDC"]);
        if (data.startsWith(ERC20.getFunction("decimals")!.selector)) return ERC20.encodeFunctionResult("decimals", [6]);
      }
      return null;
    });
    const balOut = await detectBalancerPositions({
      provider: balProv,
      chainId: 369,
      candidates: [{ address: bptAddr, balanceRaw: 10n * 10n ** 18n }],
    });
    assert.equal(balOut.length, 1);
    assert.equal(balOut[0].underlying[0].amount, 1);

    // 3. SovrynDex plain Converter — checksummed tokenAddress & no duplicate connectorTokenCount
    const sovIface = new Interface([
      "function owner() view returns (address)",
      "function anchor() view returns (address)",
      "function connectorTokenCount() view returns (uint16)",
      "function connectorTokens(uint256) view returns (address)",
      "function reserveBalance(address) view returns (uint256)",
    ]);
    let countCalls = 0;
    const { provider: sovProv } = makeMockProvider((target, data) => {
      if (target === POOL_ADDR.toLowerCase()) {
        if (data.startsWith(sovIface.getFunction("owner")!.selector)) return sovIface.encodeFunctionResult("owner", [OWNER_ADDR]);
        if (data.startsWith(ERC20.getFunction("totalSupply")!.selector)) return ERC20.encodeFunctionResult("totalSupply", [100n * 10n ** 18n]);
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["WRBTC-SOV"]);
      }
      if (target === OWNER_ADDR.toLowerCase()) {
        if (data.startsWith(sovIface.getFunction("anchor")!.selector)) return sovIface.encodeFunctionResult("anchor", [POOL_ADDR]);
        if (data.startsWith(sovIface.getFunction("connectorTokenCount")!.selector)) {
          countCalls++;
          return sovIface.encodeFunctionResult("connectorTokenCount", [1]);
        }
        if (data.startsWith(sovIface.getFunction("connectorTokens")!.selector)) return sovIface.encodeFunctionResult("connectorTokens", [TOKEN_A]);
        if (data.startsWith(sovIface.getFunction("reserveBalance")!.selector)) return sovIface.encodeFunctionResult("reserveBalance", [50_000_000n]);
      }
      if (target === TOKEN_A.toLowerCase()) {
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["DOC"]);
        if (data.startsWith(ERC20.getFunction("decimals")!.selector)) return ERC20.encodeFunctionResult("decimals", [6]);
      }
      return null;
    });
    const sovOut = await detectSovrynDexPositions({
      provider: sovProv,
      chainId: 30,
      candidates: [{ address: POOL_ADDR, balanceRaw: 10n * 10n ** 18n }],
    });
    assert.equal(sovOut.length, 1);
    assert.equal(sovOut[0].underlying[0].tokenAddress, getAddress(TOKEN_A), "checksummed underlying address");
    assert.equal(sovOut[0].underlying[0].amount, 5);
    assert.equal(countCalls, 1, "connectorTokenCount fetched once (not twice)");

    // 4. CdpVault (BSC 56) — hay() bundled in Step 1
    const cdpCfg = getCdpVaultConfig(56)[0];
    const cdpIface = new Interface([
      "function locked(address,address) view returns (uint256)",
      "function borrowed(address,address) view returns (uint256)",
      "function hay() view returns (address)",
    ]);
    const cdpColl = cdpCfg.collateralTokens[0];
    const { provider: cdpProv } = makeMockProvider((target, data) => {
      if (target === cdpCfg.interactionAddress.toLowerCase()) {
        if (data.startsWith(cdpIface.getFunction("locked")!.selector)) {
          const [tok] = cdpIface.decodeFunctionData("locked", data);
          return cdpIface.encodeFunctionResult("locked", [tok.toLowerCase() === cdpColl.toLowerCase() ? 3n * 10n ** 18n : 0n]);
        }
        if (data.startsWith(cdpIface.getFunction("borrowed")!.selector)) {
          const [tok] = cdpIface.decodeFunctionData("borrowed", data);
          return cdpIface.encodeFunctionResult("borrowed", [tok.toLowerCase() === cdpColl.toLowerCase() ? 100n * 10n ** 18n : 0n]);
        }
        if (data.startsWith(cdpIface.getFunction("hay")!.selector)) return cdpIface.encodeFunctionResult("hay", [STABLE_ADDR]);
      }
      if (target === cdpColl.toLowerCase() || target === STABLE_ADDR.toLowerCase()) {
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", [target === STABLE_ADDR.toLowerCase() ? "lisUSD" : "WBNB"]);
        if (data.startsWith(ERC20.getFunction("decimals")!.selector)) return ERC20.encodeFunctionResult("decimals", [18]);
      }
      return null;
    });
    const cdpOut = await detectCdpVaultPositions({ provider: cdpProv, chainId: 56, walletAddress: WALLET });
    assert.equal(cdpOut.length, 1);
    assert.equal(cdpOut[0].collateral.amount, 3);
    assert.equal(cdpOut[0].debt.amount, 100);

    // 5. Liquity V1 (PulseChain 369) — all forks batched in 1 Step-1 RPC
    const l1Cfgs = getLiquityV1Config(369);
    const l1Iface = new Interface([
      "function Troves(address) view returns (uint256,uint256,uint256,uint8,uint128)",
      "function Vaults(address) view returns (uint256,uint256,uint256,uint8,uint128)",
    ]);
    const firstL1 = l1Cfgs[0];
    const { provider: l1Prov, stats: l1Stats } = makeMockProvider((target, data) => {
      if (target === firstL1.troveManagerAddress.toLowerCase()) {
        const fn = firstL1.namingScheme === "vault" ? "Vaults" : "Troves";
        if (data.startsWith(l1Iface.getFunction(fn)!.selector)) {
          return l1Iface.encodeFunctionResult(fn, [500n * 10n ** 18n, 10_000n * 10n ** 18n, 0n, 1, 0]);
        }
      }
      if (target === firstL1.stablecoinAddress.toLowerCase()) {
        if (data.startsWith(ERC20.getFunction("symbol")!.selector)) return ERC20.encodeFunctionResult("symbol", ["USDL"]);
        if (data.startsWith(ERC20.getFunction("decimals")!.selector)) return ERC20.encodeFunctionResult("decimals", [18]);
      }
      return null;
    });
    const l1Out = await detectLiquityV1Positions({ provider: l1Prov, chainId: 369, walletAddress: WALLET });
    assert.equal(l1Out.length, 1);
    assert.equal(l1Out[0].debt.amount, 500);
    assert.equal(l1Stats.rpcCalls, 2, "1 batched Step-1 across all forks + 1 metadata batch");
  });

  it("streams NDJSON pages, caches start_block, retries 503, and guards watermarks in native fetch SQD client", async () => {
    let metadataCalls = 0;
    let streamCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/metadata")) {
        metadataCalls++;
        return new Response(JSON.stringify({ start_block: 100 }), { status: 200 });
      }
      if (url.endsWith("/finalized-head")) {
        return new Response(JSON.stringify({ number: 500 }), { status: 200 });
      }
      if (url.endsWith("/finalized-stream")) {
        streamCalls++;
        if (streamCalls === 1) {
          return new Response("busy", { status: 503, headers: { "retry-after": "0" } });
        }
        const body = JSON.parse(String(init?.body)) as { fromBlock: number; toBlock: number };
        if (body.fromBlock <= 250) {
          const ndjson = [
            JSON.stringify({
              header: { number: 200, hash: "0xabc" },
              logs: [{ address: TOKEN_A, topics: [TRANSFER_TOPIC, zeroPadValue("0x01", 32), zeroPadValue(WALLET, 32)] }],
            }),
            JSON.stringify({ header: { number: 300, hash: "0xdef" }, logs: [] }),
          ].join("\n") + "\n";
          return new Response(ndjson, { status: 200 });
        }
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const sqd = new SqdTransferDiscoverySource({ fetchFn: mockFetch });
    const first = await sqd.discoverTokenAddresses({ chainId: 8453, walletAddress: WALLET });
    assert.equal(first.complete, true);
    assert.deepEqual(first.tokenAddresses, [TOKEN_A]);
    assert.equal(first.indexedThroughBlock, 500);
    assert.equal(metadataCalls, 1);

    // Pre-startBlock range must NOT report finalizedHead (500) as watermark!
    const preStart = await sqd.discoverTokenAddresses({
      chainId: 8453,
      walletAddress: WALLET,
      fromBlock: 0,
      toBlock: 50,
    });
    assert.equal(preStart.indexedThroughBlock, 50);
    assert.equal(metadataCalls, 1, "static start_block cached across calls");

    await assert.rejects(
      sqd.discoverTokenAddresses({ chainId: 8453, walletAddress: WALLET, fromBlock: 300, toBlock: 200 }),
      /fromBlock must not exceed toBlock/,
    );
  });

  it("remembers reduced RPC chunk size and skips unreachable primary fallback provider", async () => {
    const deadProvider = {
      async getNetwork() { throw new Error("ECONNREFUSED"); },
      async getBlockNumber() { throw new Error("ECONNREFUSED"); },
      async getLogs() { throw new Error("ECONNREFUSED"); },
    } as unknown as Provider;

    let failedCalls = 0;
    let okCalls = 0;
    const healthyProvider = {
      async getNetwork() { return { chainId: 8453n }; },
      async getBlockNumber() { return 20_000; },
      async getLogs(f: { fromBlock: number; toBlock: number }) {
        if (f.toBlock - f.fromBlock + 1 > 1000) {
          failedCalls++;
          throw new Error("block range limit exceeded");
        }
        okCalls++;
        return [];
      },
    } as unknown as Provider;

    const rpc = new RpcTransferDiscoverySource({
      providers: [deadProvider, healthyProvider],
      chunkSize: 5_000,
    });
    const res = await rpc.discoverTokenAddresses({
      chainId: 8453,
      walletAddress: WALLET,
      fromBlock: 1,
      toBlock: 20_000,
    });
    assert.equal(res.complete, true);
    assert.ok(failedCalls <= 3, `adaptive chunk memory should bisect once (<=3 failures), got ${failedCalls}`);
    assert.ok(okCalls > 0);
  });
});
