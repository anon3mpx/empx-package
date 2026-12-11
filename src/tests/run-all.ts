// ─── Parallel Test Runner ─────────────────────────────────────────────────────
// Runs unit suites concurrently (using `node --import tsx --test` for node:test
// files and a bounded parallel worker pool for script-style suites), and runs
// live RPC suites sequentially when enabled.
//
// Usage:
//   npm test                          (offline unit suites)
//   npm run test:all                  (unit + live RPC suites)
//   npm run test:all -- --no-rpc      (offline unit suites)

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { SDK_VERSION } from "../version.js";

interface TestSuite {
  name: string;
  file: string;
  needsRpc: boolean;
  nodeTest?: boolean;
}

const SUITES: TestSuite[] = [
  // Unified node:test suites (executed in one shared runner invocation)
  { name: "Split Stubs (unit)", file: "src/core/splitStubs.test.ts", needsRpc: false, nodeTest: true },
  { name: "Core & Wallet Fixes (unit)", file: "src/core/coreFixes.test.ts", needsRpc: false, nodeTest: true },
  { name: "Viem & Wagmi Adapters (unit)", file: "src/adapters/adapters.test.ts", needsRpc: false, nodeTest: true },
  { name: "Positions Math & UniV2 (unit)", file: "src/positions/positions.test.ts", needsRpc: false, nodeTest: true },
  { name: "Positions 15 Adapters & SQD Fetch (unit)", file: "src/positions/adapters.test.ts", needsRpc: false, nodeTest: true },

  // Standalone script-style offline suites (executed in parallel worker pool)
  { name: "Smoke (unit)", file: "src/tests/smoke.test.ts", needsRpc: false },
  { name: "Package Surface (unit)", file: "src/tests/package-surface.test.ts", needsRpc: false },
  { name: "EIP-6963 Wallet Discovery (unit)", file: "src/wallet/eip6963.test.ts", needsRpc: false },
  { name: "EIP-5792 Wallet Calls (unit)", file: "src/wallet/eip5792.test.ts", needsRpc: false },
  { name: "Wallet Execution Planner (unit)", file: "src/wallet/executionPlan.test.ts", needsRpc: false },
  { name: "Router Fees (unit)", file: "src/core/routerFees.test.ts", needsRpc: false },
  { name: "Router Execute (unit)", file: "src/router.execute.test.ts", needsRpc: false },
  { name: "Permit Calldata (unit)", file: "src/core/permit.test.ts", needsRpc: false },
  { name: "Approval Modes (unit)", file: "src/core/approval.test.ts", needsRpc: false },
  { name: "Fee Tiers (unit)", file: "src/core/feeTiers.test.ts", needsRpc: false },
  { name: "Affiliate Tiers (unit)", file: "src/core/affiliateTiers.test.ts", needsRpc: false },
  { name: "x402 Provider (unit)", file: "src/wallet/x402Provider.test.ts", needsRpc: false },
  { name: "Discovery State (unit)", file: "src/positions/discovery/state.test.ts", needsRpc: false },
  { name: "Position Balance Resolution (unit)", file: "src/positions/discovery/resolveBalances.test.ts", needsRpc: false },
  { name: "RPC Transfer Discovery (unit)", file: "src/positions/discovery/rpcTransferSource.test.ts", needsRpc: false },
  { name: "Wallet Token Discovery (unit)", file: "src/positions/discovery/discoverWalletTokensDetailed.test.ts", needsRpc: false },
  { name: "SQD Transfer Discovery (unit)", file: "src/positions/discovery/sqdTransferSource.test.ts", needsRpc: false },
  { name: "RPC Tip Coverage (unit)", file: "src/positions/discovery/tipCoverage.test.ts", needsRpc: false },
  { name: "Liquity NFT Discovery (unit)", file: "src/positions/liquityDiscovery.test.ts", needsRpc: false },
  { name: "Positions Wallet Harness Config (unit)", file: "src/tests/positions.wallets.config.test.ts", needsRpc: false },
  { name: "Position Detector Concurrency (unit)", file: "src/positions/discoverPositions.concurrency.test.ts", needsRpc: false },
  { name: "Wallet Positions API (unit)", file: "src/positions/getWalletPositions.test.ts", needsRpc: false },
  { name: "ERC-4626 Vault Registry (unit)", file: "src/positions/erc4626Vaults.test.ts", needsRpc: false },
  { name: "Aave V3 User Discovery (unit)", file: "src/positions/aaveV3Discovery.test.ts", needsRpc: false },
  { name: "Wallet Discovery Store (unit)", file: "src/positions/discovery/store.test.ts", needsRpc: false },

  // Live RPC integration suites (skipped under --no-rpc / --fast)
  { name: "Pathfind & Quotes", file: "src/tests/pathfind.test.ts", needsRpc: true },
  { name: "Dual Affiliate", file: "src/tests/affiliate.test.ts", needsRpc: true },
  { name: "Positions Discovery", file: "src/tests/positions.test.ts", needsRpc: true },
];

const skipRpc =
  process.argv.includes("--no-rpc")
  || process.argv.includes("--fast")
  || process.env.SKIP_RPC_TESTS === "1"
  || process.env.FAST === "1";

interface RunOutcome {
  name: string;
  ok: boolean;
  ms: number;
  output: string;
}

function runCommand(args: string[], timeoutMs: number): Promise<{ ok: boolean; ms: number; output: string }> {
  const started = performance.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => chunks.push(d));
    child.stderr.on("data", (d: Buffer) => chunks.push(d));

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({
        ok: false,
        ms: performance.now() - started,
        output: `${Buffer.concat(chunks).toString("utf8")}\nTimed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        ms: performance.now() - started,
        output: Buffer.concat(chunks).toString("utf8"),
      });
    });
  });
}

async function main(): Promise<void> {
  const started = performance.now();
  console.log(`═══ empx-swap-sdk v${SDK_VERSION} Test Suite ═══\n`);

  const activeSuites: TestSuite[] = [];
  let totalSkipped = 0;
  for (const suite of SUITES) {
    if (skipRpc && suite.needsRpc) {
      console.log(`⏭  SKIP (RPC disabled): ${suite.name}`);
      totalSkipped++;
      continue;
    }
    if (!existsSync(suite.file)) {
      console.log(`⏭  SKIP (missing): ${suite.name} (${suite.file})`);
      totalSkipped++;
      continue;
    }
    activeSuites.push(suite);
  }

  const nodeTestSuites = activeSuites.filter((s) => s.nodeTest && !s.needsRpc);
  const scriptUnitSuites = activeSuites.filter((s) => !s.nodeTest && !s.needsRpc);
  const rpcSuites = activeSuites.filter((s) => s.needsRpc);

  let totalPassed = 0;
  let totalFailed = 0;

  // Run grouped node:test batch + parallel script worker pool concurrently.
  const workerCount = Math.max(2, Math.min(8, availableParallelism()));
  const scriptOutcomes: RunOutcome[] = new Array(scriptUnitSuites.length);
  let nextIdx = 0;

  const nodeTestPromise = nodeTestSuites.length > 0
    ? runCommand(
        ["--import", "tsx", "--test", ...nodeTestSuites.map((s) => s.file)],
        30_000,
      )
    : Promise.resolve(null);

  const scriptWorkers = Promise.all(
    Array.from({ length: Math.min(workerCount, scriptUnitSuites.length) }, async () => {
      while (nextIdx < scriptUnitSuites.length) {
        const i = nextIdx++;
        const suite = scriptUnitSuites[i];
        const res = await runCommand(["--import", "tsx", suite.file], 30_000);
        scriptOutcomes[i] = { name: suite.name, ...res };
      }
    }),
  );

  const [nodeTestRes] = await Promise.all([nodeTestPromise, scriptWorkers]);

  if (nodeTestRes !== null) {
    const label = `node:test batch (${nodeTestSuites.length} suites)`;
    if (nodeTestRes.ok) {
      console.log(`✓ PASS  ${label} (${Math.round(nodeTestRes.ms)}ms)`);
      totalPassed += nodeTestSuites.length;
    } else {
      console.error(`✗ FAIL  ${label} (${Math.round(nodeTestRes.ms)}ms)\n${nodeTestRes.output}`);
      totalFailed += nodeTestSuites.length;
    }
  }

  for (const outcome of scriptOutcomes) {
    if (outcome.ok) {
      console.log(`✓ PASS  ${outcome.name} (${Math.round(outcome.ms)}ms)`);
      totalPassed++;
    } else {
      console.error(`✗ FAIL  ${outcome.name} (${Math.round(outcome.ms)}ms)\n${outcome.output}`);
      totalFailed++;
    }
  }

  for (const suite of rpcSuites) {
    console.log(`\n─── ${suite.name} (RPC) ───`);
    const res = await runCommand(["--import", "tsx", suite.file], 120_000);
    process.stdout.write(res.output);
    if (res.ok) {
      console.log(`✓ PASS  ${suite.name} (${Math.round(res.ms)}ms)`);
      totalPassed++;
    } else {
      console.error(`✗ FAIL  ${suite.name} (${Math.round(res.ms)}ms)`);
      totalFailed++;
    }
  }

  const totalMs = Math.round(performance.now() - started);
  console.log(`\n${"═".repeat(60)}`);
  console.log(
    `Total suites: ${SUITES.length} | Passed: ${totalPassed} | Failed: ${totalFailed} | Skipped: ${totalSkipped} | Time: ${totalMs}ms`,
  );
  console.log(`${"═".repeat(60)}`);

  if (totalFailed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
