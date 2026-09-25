import { ethers, type Provider } from "ethers";
import type { ChainConfig } from "../types.js";
import { ERROR_CODES } from "../types.js";
import { EmpxError } from "./errors.js";
import {
  validateSplitExecution,
  type SplitSimulationDependencies,
  type SplitSimulationInput,
} from "./splitSimulation.js";
import { setSplitRoutingEnabledForTesting } from "./splitFeature.js";

// Split routing is disabled in releases; these tests cover the dormant
// implementation so it stays correct until it is re-enabled or replaced.
setSplitRoutingEnabledForTesting(true);

const SENDER = ethers.getAddress(`0x${"aa".repeat(20)}`);
const TOKEN_IN = ethers.getAddress(`0x${"01".repeat(20)}`);
const MULTICALL = ethers.getAddress(`0x${"10".repeat(20)}`);
const NOW = 1_700_000_000_000;
const V1_SELECTOR = ethers.id(
  "multiSwap((uint8,(uint256,uint256,address[],address[]),address,uint256,uint256)[])",
).slice(0, 10);

const chainConfig = {
  chainId: 42161,
  name: "Arbitrum simulation fixture",
  nativeSwapFns: { fromNative: "swapFromETH", toNative: "swapToETH" },
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrl: "http://127.0.0.1:8545",
  ROUTER_ADDRESS: ethers.getAddress(`0x${"20".repeat(20)}`),
  NATIVE_ADDRESS: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
  WRAPPED_NATIVE: ethers.getAddress(`0x${"30".repeat(20)}`),
  USD_STABLE: ethers.getAddress(`0x${"40".repeat(20)}`),
  USD_STABLE_DECIMALS: 6,
  STABLE_TOKENS: [],
  TRUSTED_TOKENS: [],
  ADAPTERS: [],
  MULTICALL_ROUTER_ADDRESS: MULTICALL,
  routerAbi: [],
} satisfies ChainConfig;

type TransactionRequest = {
  from?: string;
  to?: string;
  data?: string;
  value?: string | bigint;
};

class SimulationProvider {
  callTransactions: TransactionRequest[] = [];
  estimateTransactions: TransactionRequest[] = [];

  constructor(
    readonly chainId = 42161,
    readonly blockNumber = 102,
    readonly callError?: Error,
    readonly estimateError?: Error,
  ) {}

  async getNetwork() {
    return { chainId: BigInt(this.chainId), name: "simulation" };
  }

  async getBlockNumber() {
    return this.blockNumber;
  }

  async call(transaction: TransactionRequest) {
    this.callTransactions.push(transaction);
    if (this.callError) throw this.callError;
    return "0x";
  }

  async estimateGas(transaction: TransactionRequest) {
    this.estimateTransactions.push(transaction);
    if (this.estimateError) throw this.estimateError;
    return 345_678n;
  }
}

function input(provider: SimulationProvider): SplitSimulationInput {
  return {
    provider: provider as unknown as Provider,
    chainConfig,
    sender: SENDER,
    tokenIn: TOKEN_IN,
    amountIn: 1000n,
    calldata: {
      to: MULTICALL,
      data: V1_SELECTOR,
      value: "0",
    },
    quoteBlock: 100,
    validUntil: NOW + 30_000,
    maxBlockDrift: 5,
  };
}

function dependencies(
  balance = 1000n,
  allowance = 1000n,
): SplitSimulationDependencies {
  return {
    now: () => NOW,
    readBalance: async () => balance,
    readAllowance: async () => allowance,
  };
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

async function assertRejectsEmpx(
  action: () => Promise<unknown>,
  code: string,
  context?: (value: Record<string, unknown>) => boolean,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof EmpxError)) {
      throw new Error(`expected EmpxError, got ${String(error)}`);
    }
    assertEqual(error.code, code, "error code");
    if (context && !context(error.context)) {
      throw new Error(`unexpected context: ${JSON.stringify(error.context)}`);
    }
    return;
  }
  throw new Error(`expected ${code} rejection`);
}

async function run(): Promise<void> {
  const provider = new SimulationProvider();
  const result = await validateSplitExecution(input(provider), dependencies());

  assertEqual(result.valid, true, "validation result");
  assertEqual(result.gasEstimate, "345678", "gas estimate");
  assertEqual(result.validatedAtBlock, 102, "validation block");
  assertEqual(result.validatedAt, NOW, "validation timestamp");
  assertEqual(provider.callTransactions.length, 1, "full batch call count");
  assertEqual(provider.estimateTransactions.length, 1, "gas estimate count");
  assertEqual(provider.callTransactions[0].from, SENDER, "call sender");
  assertEqual(provider.estimateTransactions[0].from, SENDER, "estimate sender");
  assertEqual(provider.callTransactions[0].to, MULTICALL, "call target");
  assertEqual(provider.callTransactions[0].data, V1_SELECTOR, "call data");
  assertEqual(provider.callTransactions[0].value, 0n, "call value");

  const insufficient = new SimulationProvider();
  await assertRejectsEmpx(
    () => validateSplitExecution(input(insufficient), dependencies(1000n, 999n)),
    ERROR_CODES.SPLIT_VALIDATION_REQUIRED,
    (context) => context.requiredAmount === "1000"
      && context.allowance === "999"
      && context.approvalTarget === MULTICALL,
  );
  assertEqual(insufficient.callTransactions.length, 0, "no call before allowance");

  await assertRejectsEmpx(
    () => validateSplitExecution(
      { ...input(new SimulationProvider()), validUntil: NOW - 1 },
      dependencies(),
    ),
    ERROR_CODES.SPLIT_STALE,
    (context) => context.staleBy === "time",
  );

  await assertRejectsEmpx(
    () => validateSplitExecution(
      input(new SimulationProvider(42161, 106)),
      dependencies(),
    ),
    ERROR_CODES.SPLIT_STALE,
    (context) => context.staleBy === "block",
  );

  await assertRejectsEmpx(
    () => validateSplitExecution(
      {
        ...input(new SimulationProvider()),
        calldata: {
          ...input(new SimulationProvider()).calldata,
          to: ethers.getAddress(`0x${"99".repeat(20)}`),
        },
      },
      dependencies(),
    ),
    ERROR_CODES.SPLIT_VALIDATION_REQUIRED,
    (context) => context.validation === "target",
  );

  await assertRejectsEmpx(
    () => validateSplitExecution(
      {
        ...input(new SimulationProvider()),
        calldata: {
          ...input(new SimulationProvider()).calldata,
          data: "0x12345678",
        },
      },
      dependencies(),
    ),
    ERROR_CODES.SPLIT_VALIDATION_REQUIRED,
    (context) => context.validation === "calldataSelector",
  );

  await assertRejectsEmpx(
    () => validateSplitExecution(
      input(new SimulationProvider(1)),
      dependencies(),
    ),
    ERROR_CODES.SPLIT_VALIDATION_REQUIRED,
    (context) => context.validation === "chain",
  );

  const callRevert = new SimulationProvider(
    42161,
    102,
    new Error("execution reverted: Insufficient amountOut"),
  );
  await assertRejectsEmpx(
    () => validateSplitExecution(input(callRevert), dependencies()),
    ERROR_CODES.SPLIT_SIMULATION_FAILED,
    (context) => context.phase === "call"
      && String(context.revertReason).includes("Insufficient amountOut"),
  );

  const estimateRevert = new SimulationProvider(
    42161,
    102,
    undefined,
    new Error("execution reverted: Insufficient amountOut"),
  );
  await assertRejectsEmpx(
    () => validateSplitExecution(input(estimateRevert), dependencies()),
    ERROR_CODES.SPLIT_SIMULATION_FAILED,
    (context) => context.phase === "estimateGas"
      && String(context.revertReason).includes("Insufficient amountOut"),
  );

  console.log("splitSimulation: sender, freshness, allowance, call, and gas tests passed");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
