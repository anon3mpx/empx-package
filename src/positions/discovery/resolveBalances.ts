import { getAddress, type Provider } from "ethers";
import {
  batchStaticCall,
  encodeCall,
  resolveMulticallAddress,
  tryDecode,
} from "../multicall.js";
import {
  ERC20_IFACE,
  assertPositiveInteger,
  throwIfAborted,
  uniqueChecksumAddresses,
} from "../shared.js";
import type { CandidateToken } from "../types.js";
import type { DiscoveryWarning } from "./types.js";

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
  zeroBalanceAddresses: string[];
  warnings: DiscoveryWarning[];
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
  const tokenAddresses = uniqueChecksumAddresses(options.tokenAddresses);
  const multicallAddress = resolveMulticallAddress(options.multicallAddress);
  const balanceCallData = encodeCall(ERC20_IFACE, "balanceOf", [walletAddress]);

  const candidates: CandidateToken[] = [];
  const zeroBalanceAddresses: string[] = [];
  const warnings: DiscoveryWarning[] = [];

  for (let start = 0; start < tokenAddresses.length; start += chunkSize) {
    throwIfAborted(options.signal);
    const chunk = tokenAddresses.slice(start, start + chunkSize);
    const calls = chunk.map((target) => ({
      target,
      allowFailure: true,
      callData: balanceCallData,
    }));
    const results = await batchStaticCall(
      options.provider,
      calls,
      multicallAddress,
      { directCallConcurrency, chunkSize, signal: options.signal },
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
