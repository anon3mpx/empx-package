import { getAddress, Interface } from "ethers";
import type { Provider } from "ethers";
import {
  batchStaticCall,
  DEFAULT_MULTICALL3_ADDRESS,
  encodeCall,
  tryDecode,
} from "../multicall.js";
import type { CandidateToken } from "../types.js";
import type { DiscoveryWarning } from "./types.js";

const ERC20_IFACE = new Interface([
  "function balanceOf(address) view returns (uint256)",
]);

export interface ResolveCandidateBalancesOptions {
  provider: Provider;
  chainId: number;
  walletAddress: string;
  tokenAddresses: string[];
  multicallAddress?: string | null;
  balanceChunkSize?: number;
  directCallConcurrency?: number;
  signal?: AbortSignal;
}

export interface ResolveCandidateBalancesResult {
  candidates: CandidateToken[];
  /** Addresses whose current balance was read successfully as zero. */
  zeroBalanceAddresses: string[];
  warnings: DiscoveryWarning[];
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} must be a positive integer`);
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new Error("Operation aborted");
}

function uniqueAddresses(addresses: readonly string[]): string[] {
  const unique = new Map<string, string>();
  for (const address of addresses) {
    const checksum = getAddress(address);
    const key = checksum.toLowerCase();
    if (!unique.has(key)) unique.set(key, checksum);
  }
  return [...unique.values()];
}

export async function assertProviderChain(
  provider: Provider,
  expectedChainId: number,
): Promise<void> {
  assertPositiveInteger(expectedChainId, "chainId");
  const network = await provider.getNetwork();
  if (network.chainId !== BigInt(expectedChainId)) {
    throw new Error(
      `PROVIDER_CHAIN_MISMATCH: expected chain ${expectedChainId}, received ${network.chainId.toString()}`,
    );
  }
}

export async function resolveCandidateBalances(
  options: ResolveCandidateBalancesOptions,
): Promise<ResolveCandidateBalancesResult> {
  return resolveCandidateBalancesInternal(options, true);
}

/** @internal The caller must have already invoked assertProviderChain(). */
export async function resolveCandidateBalancesAfterChainValidation(
  options: ResolveCandidateBalancesOptions,
): Promise<ResolveCandidateBalancesResult> {
  return resolveCandidateBalancesInternal(options, false);
}

async function resolveCandidateBalancesInternal(
  options: ResolveCandidateBalancesOptions,
  validateProviderChain: boolean,
): Promise<ResolveCandidateBalancesResult> {
  const chunkSize = options.balanceChunkSize ?? 100;
  const directCallConcurrency = options.directCallConcurrency ?? 6;
  assertPositiveInteger(chunkSize, "balanceChunkSize");
  assertPositiveInteger(directCallConcurrency, "directCallConcurrency");
  throwIfAborted(options.signal);
  if (validateProviderChain) {
    await assertProviderChain(options.provider, options.chainId);
  }

  const walletAddress = getAddress(options.walletAddress);
  const tokenAddresses = uniqueAddresses(options.tokenAddresses);
  const candidates: CandidateToken[] = [];
  const zeroBalanceAddresses: string[] = [];
  const warnings: DiscoveryWarning[] = [];

  for (let start = 0; start < tokenAddresses.length; start += chunkSize) {
    throwIfAborted(options.signal);
    const chunk = tokenAddresses.slice(start, start + chunkSize);
    const calls = chunk.map((target) => ({
      target,
      allowFailure: true,
      callData: encodeCall(ERC20_IFACE, "balanceOf", [walletAddress]),
    }));
    const results = await batchStaticCall(
      options.provider,
      calls,
      options.multicallAddress === undefined
        ? DEFAULT_MULTICALL3_ADDRESS
        : options.multicallAddress,
      { directCallConcurrency },
    );

    for (let index = 0; index < chunk.length; index++) {
      const balanceRaw = tryDecode<bigint>(
        ERC20_IFACE,
        "balanceOf",
        results[index]?.returnData ?? "0x",
        results[index]?.success ?? false,
      );
      if (balanceRaw === null) {
        warnings.push({
          code: "BALANCE_READ_FAILED",
          message: `Unable to read ERC-20 balance for ${chunk[index]}`,
        });
      } else if (balanceRaw > 0n) {
        candidates.push({ address: chunk[index], balanceRaw });
      } else {
        zeroBalanceAddresses.push(chunk[index]);
      }
    }
  }

  return { candidates, zeroBalanceAddresses, warnings };
}
