import { ethers } from "ethers";
import chains from "../src/chains/all_chains.json" with { type: "json" };

const CANDIDATE_SIGS = [
  "function factory() view returns (address)",
  "function poolDeployer() view returns (address)",
  "function router() view returns (address)",
  "function quoter() view returns (address)",
  "function swapRouter() view returns (address)",
  "function positionManager() view returns (address)",
  "function nonfungiblePositionManager() view returns (address)",
  "function name() view returns (string)",
  "function DEX_NAME() view returns (string)",
  "function pool() view returns (address)",
];
const iface = new ethers.Interface(CANDIDATE_SIGS);

async function probeOne(provider, address) {
  const bytecode = await provider.getCode(address).catch(() => "0x");
  if (bytecode === "0x") return { contract: false, hits: {} };
  const hits = {};
  for (const sig of CANDIDATE_SIGS) {
    const fn = sig.match(/function (\w+)\(/)[1];
    try {
      const data = iface.encodeFunctionData(fn, []);
      const raw = await provider.call({ to: address, data });
      const decoded = iface.decodeFunctionResult(fn, raw);
      hits[fn] = decoded.length === 1 ? decoded[0] : decoded;
    } catch { /* not implemented */ }
  }
  return { contract: true, hits };
}

const results = [];
for (const [chainKey, cfg] of Object.entries(chains)) {
  if (!cfg.ADAPTERS || cfg.ADAPTERS.length === 0) continue;
  const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);
  console.log(`\n### ${chainKey} (chainId ${cfg.chainId}) — ${cfg.ADAPTERS.length} adapters`);
  for (const addr of cfg.ADAPTERS) {
    try {
      const r = await probeOne(provider, addr);
      const name = r.hits.name ?? r.hits.DEX_NAME ?? "(no name)";
      const isV3ish = /v3|V3/.test(String(name)) || "quoter" in r.hits || "poolDeployer" in r.hits;
      const line = `${chainKey}\t${addr}\t${name}\t${JSON.stringify(r.hits)}`;
      console.log(`  ${addr}  ${name}  ${JSON.stringify(r.hits)}`);
      results.push({ chainKey, chainId: cfg.chainId, addr, name, hits: r.hits, isV3ish });
    } catch (e) {
      console.log(`  ${addr}  ERROR: ${e.message}`);
    }
  }
}

console.log("\n\n=== SUMMARY: V3-ish adapters only ===");
for (const r of results.filter((r) => r.isV3ish)) {
  console.log(`${r.chainKey} (${r.chainId})\t${r.name}\t${r.addr}\t${JSON.stringify(r.hits)}`);
}
