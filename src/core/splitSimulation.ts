import { ethers, type Provider, type TransactionRequest } from "ethers";
import type {
  CalldataResult,
  ChainConfig,
  SplitValidationResult,
} from "../types.js";
import { ERROR_CODES } from "../types.js";
import { ERC20_ABI } from "./abi.js";
import { EmpxError } from "./errors.js";
import { assertSplitRoutingEnabled } from "./splitFeature.js";

export interface SplitSimulationInput {
  provider: Provider;
  chainConfig: ChainConfig;
  sender: string;
  tokenIn: string;
  amountIn: string | bigint;
  calldata: CalldataResult;
  quoteBlock: number;
  validUntil: number;
  maxBlockDrift?: number;
}

export type { SplitValidationResult } from "../types.js";

export interface SplitSimulationDependencies {
  now?: () => number;
  readBalance?: (
    provider: Provider,
    token: string,
    owner: string,
  ) => Promise<bigint>;
  readAllowance?: (
    provider: Provider,
    token: string,
    owner: string,
    spender: string,
  ) => Promise<bigint>;
}

const DEFAULT_MAX_BLOCK_DRIFT = 20;
const SPLIT_CALLDATA_SELECTORS = new Set([
  ethers.id(
    "multiSwap((uint8,(uint256,uint256,address[],address[]),address,uint256,uint256)[])",
  ).slice(0, 10),
  ethers.id(
    "multiSwapWithIntegrator((uint8,(uint256,uint256,address[],address[]),address,uint256,uint256)[],bytes32)",
  ).slice(0, 10),
]);

async function readErc20Balance(
  provider: Provider,
  tokenAddress: string,
  owner: string,
): Promise<bigint> {
  const token = new ethers.Contract(tokenAddress, ERC20_ABI, provider);
  return BigInt(await token["balanceOf"](owner));
}

async function readErc20Allowance(
  provider: Provider,
  tokenAddress: string,
  owner: string,
  spender: string,
): Promise<bigint> {
  const token = new ethers.Contract(tokenAddress, ERC20_ABI, provider);
  return BigInt(await token["allowance"](owner, spender));
}

function nestedRecord(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const nested = (value as Record<string, unknown>)[key];
  return nested && typeof nested === "object"
    ? nested as Record<string, unknown>
    : undefined;
}

export function extractSplitRevertReason(error: unknown): string {
  const record = error && typeof error === "object"
    ? error as Record<string, unknown>
    : undefined;
  const info = nestedRecord(record, "info");
  const infoError = nestedRecord(info, "error");
  const revert = nestedRecord(record, "revert");
  const candidates = [
    record?.reason,
    record?.shortMessage,
    revert?.reason,
    revert?.name,
    infoError?.message,
    record?.message,
    error instanceof Error ? error.message : undefined,
    typeof error === "string" ? error : undefined,
  ];
  const reason = candidates.find(
    (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
  );
  return reason ?? "Unknown split simulation failure";
}

function validationError(
  message: string,
  context: Record<string, unknown>,
): EmpxError {
  return new EmpxError(
    ERROR_CODES.SPLIT_VALIDATION_REQUIRED,
    message,
    false,
    context,
  );
}

/** Throws `SPLIT_UNAVAILABLE`. @deprecated Split routing is disabled in this SDK release and will be replaced by a new split design. */
export async function validateSplitExecution(
  input: SplitSimulationInput,
  dependencies: SplitSimulationDependencies = {},
): Promise<SplitValidationResult> {
  assertSplitRoutingEnabled("validateSplitExecution");
  if (!ethers.isAddress(input.sender)) {
    throw validationError("Split validation requires a valid sender address", {
      validation: "sender",
      sender: input.sender,
    });
  }
  if (!ethers.isAddress(input.tokenIn)) {
    throw validationError("Split validation requires a valid input token address", {
      validation: "tokenIn",
      tokenIn: input.tokenIn,
    });
  }

  const target = input.chainConfig.MULTICALL_ROUTER_ADDRESS;
  if (!target || !ethers.isAddress(target)) {
    throw validationError("Split validation requires a configured multicall target", {
      validation: "target",
      chainId: input.chainConfig.chainId,
    });
  }
  if (!ethers.isAddress(input.calldata.to)
    || input.calldata.to.toLowerCase() !== target.toLowerCase()) {
    throw validationError("Prepared split target does not match the configured multicall", {
      validation: "target",
      expectedTarget: target,
      actualTarget: input.calldata.to,
    });
  }
  if (!ethers.isHexString(input.calldata.data) || input.calldata.data.length < 10) {
    throw validationError("Prepared split calldata is missing a function selector", {
      validation: "calldata",
    });
  }
  const selector = input.calldata.data.slice(0, 10).toLowerCase();
  if (!SPLIT_CALLDATA_SELECTORS.has(selector)) {
    throw validationError("Prepared calldata is not a supported split entrypoint", {
      validation: "calldataSelector",
      selector,
    });
  }

  let amountIn: bigint;
  let value: bigint;
  try {
    amountIn = BigInt(input.amountIn);
    value = BigInt(input.calldata.value);
  } catch {
    throw validationError("Prepared split contains an invalid numeric value", {
      validation: "amount",
      amountIn: String(input.amountIn),
      value: input.calldata.value,
    });
  }
  if (amountIn <= 0n || value < 0n) {
    throw validationError("Prepared split amount must be positive and value non-negative", {
      validation: "amount",
      amountIn: amountIn.toString(),
      value: value.toString(),
    });
  }

  const maxBlockDrift = input.maxBlockDrift ?? DEFAULT_MAX_BLOCK_DRIFT;
  if (!Number.isInteger(input.quoteBlock) || input.quoteBlock < 0
    || !Number.isInteger(maxBlockDrift) || maxBlockDrift < 0
    || !Number.isFinite(input.validUntil) || input.validUntil <= 0) {
    throw validationError("Prepared split freshness metadata is invalid", {
      validation: "freshness",
      quoteBlock: input.quoteBlock,
      validUntil: input.validUntil,
      maxBlockDrift,
    });
  }

  const network = await input.provider.getNetwork();
  if (network.chainId !== BigInt(input.chainConfig.chainId)) {
    throw validationError("Provider chain does not match the prepared split", {
      validation: "chain",
      expectedChainId: input.chainConfig.chainId,
      actualChainId: network.chainId.toString(),
    });
  }

  const [currentBlock, now] = await Promise.all([
    input.provider.getBlockNumber(),
    Promise.resolve((dependencies.now ?? Date.now)()),
  ]);
  if (now > input.validUntil) {
    throw new EmpxError(
      ERROR_CODES.SPLIT_STALE,
      "Prepared split expired before validation",
      false,
      { staleBy: "time", now, validUntil: input.validUntil },
    );
  }
  if (currentBlock < input.quoteBlock
    || currentBlock - input.quoteBlock > maxBlockDrift) {
    throw new EmpxError(
      ERROR_CODES.SPLIT_STALE,
      "Prepared split is outside the permitted block window",
      false,
      {
        staleBy: "block",
        quoteBlock: input.quoteBlock,
        currentBlock,
        maxBlockDrift,
      },
    );
  }

  const sender = ethers.getAddress(input.sender);
  const readBalance = dependencies.readBalance ?? readErc20Balance;
  const readAllowance = dependencies.readAllowance ?? readErc20Allowance;
  const [balance, allowance] = await Promise.all([
    readBalance(input.provider, input.tokenIn, sender),
    readAllowance(input.provider, input.tokenIn, sender, target),
  ]);
  if (balance < amountIn) {
    throw validationError("Sender balance is insufficient for the prepared split", {
      validation: "balance",
      sender,
      balance: balance.toString(),
      requiredAmount: amountIn.toString(),
    });
  }
  if (allowance < amountIn) {
    throw validationError("Sender allowance is insufficient for the prepared split", {
      validation: "allowance",
      sender,
      allowance: allowance.toString(),
      requiredAmount: amountIn.toString(),
      approvalTarget: target,
    });
  }

  const transaction: TransactionRequest = {
    from: sender,
    to: target,
    data: input.calldata.data,
    value,
  };
  try {
    await input.provider.call(transaction);
  } catch (error) {
    throw new EmpxError(
      ERROR_CODES.SPLIT_SIMULATION_FAILED,
      "Full split multicall simulation reverted",
      false,
      {
        phase: "call",
        sender,
        target,
        revertReason: extractSplitRevertReason(error),
      },
    );
  }

  let gasEstimate: bigint;
  try {
    gasEstimate = await input.provider.estimateGas(transaction);
  } catch (error) {
    throw new EmpxError(
      ERROR_CODES.SPLIT_SIMULATION_FAILED,
      "Full split multicall gas estimation reverted",
      false,
      {
        phase: "estimateGas",
        sender,
        target,
        revertReason: extractSplitRevertReason(error),
      },
    );
  }
  if (gasEstimate <= 0n) {
    throw new EmpxError(
      ERROR_CODES.SPLIT_SIMULATION_FAILED,
      "Full split multicall returned a non-positive gas estimate",
      false,
      { phase: "estimateGas", gasEstimate: gasEstimate.toString() },
    );
  }

  return {
    valid: true,
    sender,
    target: ethers.getAddress(target),
    gasEstimate: gasEstimate.toString(),
    quoteBlock: input.quoteBlock,
    validUntil: input.validUntil,
    validatedAtBlock: currentBlock,
    validatedAt: now,
  };
}
