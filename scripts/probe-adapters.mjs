// One-off investigative script (not shipped) — probes EmpX's own deployed
// swap-adapter contracts (chains/all_chains.json ADAPTERS[]) to discover what
// each one actually is: does it expose factory()/router()/quoter()/name()?
// All calls are read-only static calls — zero risk, zero funds involved.
import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };

const CANDIDATE_SIGS = [
  "function factory() view returns (address)",
  "function router() view returns (address)",
  "function quoter() view returns (address)",
  "function swapRouter() view returns (address)",
  "function positionManager() view returns (address)",
  "function nonfungiblePositionManager() view returns (address)",
  "function name() view returns (string)",
  "function DEX_NAME() view returns (string)",
  "function pool() view returns (address)",
  "function WETH() view returns (address)",
  "function weth() view returns (address)",
];

const targetChainKey = process.argv[2] ?? "arbitrum";
const limit = Number(process.argv[3] ?? 20);
const cfg = chains[targetChainKey];
if (!cfg) { console.error(`unknown chain key: ${targetChainKey}`); process.exit(1); }

const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);
const iface = new ethers.Interface(CANDIDATE_SIGS);

async function probeOne(address) {
  const bytecode = await provider.getCode(address).catch(() => "0x");
  if (bytecode === "0x") return { address, contract: false, hits: {} };

  const hits = {};
  for (const sig of CANDIDATE_SIGS) {
    const fn = sig.match(/function (\w+)\(/)[1];
    try {
      const data = iface.encodeFunctionData(fn, []);
      const raw = await provider.call({ to: address, data });
      const decoded = iface.decodeFunctionResult(fn, raw);
      hits[fn] = decoded.length === 1 ? decoded[0] : decoded;
    } catch {
      // not implemented — expected for most signatures on most contracts
    }
  }
  return { address, contract: true, hits };
}

const adapters = (cfg.ADAPTERS ?? []).slice(0, limit);
console.log(`\nProbing ${adapters.length} adapters on ${targetChainKey} (chainId ${cfg.chainId}) via ${cfg.rpcUrl}\n`);

for (const addr of adapters) {
  const result = await probeOne(addr);
  const hitKeys = Object.keys(result.hits);
  if (!result.contract) {
    console.log(`${addr}  [NOT A CONTRACT / no bytecode]`);
  } else if (hitKeys.length === 0) {
    console.log(`${addr}  [contract, no candidate getters responded]`);
  } else {
    console.log(`${addr}  [contract] -> ${hitKeys.map((k) => `${k}=${result.hits[k]}`).join(", ")}`);
  }
}
