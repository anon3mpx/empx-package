// ─── splitMulticall — unit tests ─────────────────────────────────────────────
//
// Self-contained. Run with:
//   npx tsx src/core/splitMulticall.test.ts


import { ethers } from "ethers";

type SplitMulticallModule = {
  clearMulticallVersionCache: () => void;
  getMulticallVersion: (
    provider: { call: (transaction: { to: string; data: string }) => Promise<string> },
    address: string,
  ) => Promise<1 | 2>;
};

let testsRun = 0;
let testsPassed = 0;
const failures: string[] = [];

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  testsRun++;
  try {
    await fn();
    testsPassed++;
  } catch (err) {
    failures.push(
      `  ✗ ${name}\n      ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message}\n      expected: ${String(expected)}\n      actual:   ${String(actual)}`,
    );
  }
}

async function loadModule(): Promise<SplitMulticallModule> {
  try {
    return (await import("./splitMulticall.js")) as unknown as SplitMulticallModule;
  } catch (err) {
    throw new Error(
      `splitMulticall module missing: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

const ADDRESS = ethers.getAddress(`0x${"12".repeat(20)}`);
const VERSION_IFACE = new ethers.Interface([
  "function multicallVersion() view returns (uint256)",
]);

async function main(): Promise<void> {
  const module = await loadModule();

  await test("missing multicallVersion means V1", async () => {
    module.clearMulticallVersionCache();
    const provider = {
      async call(): Promise<string> {
        const error = new Error("execution reverted") as Error & { code: string };
        error.code = "CALL_EXCEPTION";
        throw error;
      },
    };

    assertEqual(
      await module.getMulticallVersion(provider, ADDRESS),
      1,
      "version",
    );
  });

  await test("multicallVersion 2 means V2", async () => {
    module.clearMulticallVersionCache();
    const provider = {
      async call(): Promise<string> {
        return VERSION_IFACE.encodeFunctionResult("multicallVersion", [2]);
      },
    };

    assertEqual(
      await module.getMulticallVersion(provider, ADDRESS),
      2,
      "version",
    );
  });

  await test("transport errors propagate and are not cached", async () => {
    module.clearMulticallVersionCache();
    let calls = 0;
    const provider = {
      async call(): Promise<string> {
        calls++;
        const error = new Error("network unavailable") as Error & { code: string };
        error.code = "NETWORK_ERROR";
        throw error;
      },
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await module.getMulticallVersion(provider, ADDRESS);
        throw new Error("expected network failure");
      } catch (err) {
        if (!(err instanceof Error) || err.message !== "network unavailable") {
          throw err;
        }
      }
    }

    assertEqual(calls, 2, "provider calls");
  });

  await test("unknown versions are rejected", async () => {
    module.clearMulticallVersionCache();
    const provider = {
      async call(): Promise<string> {
        return VERSION_IFACE.encodeFunctionResult("multicallVersion", [3]);
      },
    };

    try {
      await module.getMulticallVersion(provider, ADDRESS);
      throw new Error("expected unsupported-version failure");
    } catch (err) {
      if (!(err instanceof Error) || !/unsupported multicall version 3/i.test(err.message)) {
        throw err;
      }
    }
  });

  console.log("\n─── splitMulticall tests ───────────────────────────────────────");
  console.log(`Run:    ${testsRun}`);
  console.log(`Passed: ${testsPassed}`);
  console.log(`Failed: ${testsRun - testsPassed}`);
  if (failures.length > 0) {
    console.log("\nFailures:");
    for (const failure of failures) console.log(failure);
    process.exit(1);
  }
  console.log("\nAll splitMulticall tests passed.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
