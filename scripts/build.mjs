// ─── Parallel CJS + ESM Build & Asset Pipeline ────────────────────────────────
// 1. Cleans dist/
// 2. Runs CJS and ESM TypeScript builds in parallel
// 3. Copies + minifies runtime JSON assets from src/ (excluding src/tests/)
// 4. Writes dist/esm/package.json and rewrites JSON requires to ESM import attributes

import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const TSC_BIN = resolve("node_modules/typescript/bin/tsc");

function runTsc(project) {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [TSC_BIN, "-p", project], { stdio: "inherit" });
    child.on("error", rej);
    child.on("exit", (code) => {
      if (code === 0) res();
      else rej(new Error(`tsc -p ${project} exited with code ${code}`));
    });
  });
}

function walkJsonAssets(dir, out) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (full === join("src", "tests")) continue;
    const stats = statSync(full);
    if (stats.isDirectory()) walkJsonAssets(full, out);
    else if (full.endsWith(".json")) out.push(full);
  }
}

rmSync("dist", { recursive: true, force: true });

await Promise.all([
  runTsc("tsconfig.cjs.json"),
  runTsc("tsconfig.esm.json"),
]);

// Copy + minify JSON assets into both dist/cjs and dist/esm.
const jsonFiles = [];
walkJsonAssets("src", jsonFiles);
for (const file of jsonFiles) {
  const rel = relative("src", file);
  const minified = JSON.stringify(JSON.parse(readFileSync(file, "utf8")));
  for (const root of ["dist/cjs", "dist/esm"]) {
    const dest = join(root, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, minified);
  }
}

// Mark dist/esm as native ESM.
mkdirSync("dist/esm", { recursive: true });
writeFileSync("dist/esm/package.json", `${JSON.stringify({ type: "module" }, null, 2)}\n`);

// Rewrite CommonJS JSON requires in dist/esm to standard ESM import attributes.
const esmJsonRewrites = [
  {
    file: "dist/esm/core/abi.js",
    from: 'const abiData = require("./abi_data.json");',
    to: 'import abiData from "./abi_data.json" with { type: "json" };',
  },
  {
    file: "dist/esm/chains/index.js",
    from: 'const rawChainData = require("./all_chains.json");',
    to: 'import rawChainData from "./all_chains.json" with { type: "json" };',
  },
];

for (const { file, from, to } of esmJsonRewrites) {
  const src = readFileSync(file, "utf8");
  if (!src.includes(from)) {
    throw new Error(`Expected JSON require pattern not found in ${file}`);
  }
  writeFileSync(file, src.replace(from, to));
}
