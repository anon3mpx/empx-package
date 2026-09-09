import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { JsonRpcProvider } from "ethers";
import {
  assertProviderChain,
  discoverPositions,
  mergeDiscoveryState,
  normalizeDiscoveryState,
  resolveCandidateBalances,
  type DiscoveryWarning,
  type WalletDiscoveryState,
} from "../positions/index.js";
import { SqdTransferDiscoverySource } from "../positions/sqd.js";
import {
  buildBlockRanges,
  parseOptionalBlock,
  parsePositiveInteger,
  parseSelectedChains,
  parseWalletAddresses,
  stringifyPositionResults,
  type WalletTestChain,
} from "./positions.wallets.config.js";

interface WalletChainFailure {
  walletAddress: string;
  chain: WalletTestChain["name"];
  chainId: number;
  error: string;
  elapsedMs: number;
}

function elapsedSince(startedAt: number): number {
  return Math.round((performance.now() - startedAt) * 100) / 100;
}

interface CheckpointFile {
  version: 1;
  entries: Record<string, WalletDiscoveryState>;
}

function emptyCheckpoint(): CheckpointFile {
  return { version: 1, entries: {} };
}

async function loadCheckpoint(path: string): Promise<CheckpointFile> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<CheckpointFile>;
    if (parsed.version !== 1 || typeof parsed.entries !== "object" || parsed.entries === null) {
      throw new Error("unsupported checkpoint format");
    }
    return { version: 1, entries: parsed.entries };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyCheckpoint();
    throw new Error(`Unable to read positions checkpoint ${path}: ${errorMessage(error)}`);
  }
}

async function saveCheckpoint(path: string, checkpoint: CheckpointFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${stringifyPositionResults(checkpoint)}\n`, "utf8");
}

function checkpointKey(chainId: number, walletAddress: string, scanFromBlock: number): string {
  return `${chainId}:${walletAddress.toLowerCase()}:${scanFromBlock}`;
}

async function pause(ms: number): Promise<void> {
  if (ms === 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function requireRpcUrl(chain: WalletTestChain): string {
  const value = process.env[chain.rpcEnvironmentName]?.trim();
  if (!value) {
    throw new Error(
      `${chain.rpcEnvironmentName} is required when testing ${chain.name}`,
    );
  }
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
  const runStartedAt = performance.now();
  const walletAddresses = parseWalletAddresses(process.env.POSITIONS_WALLETS);
  const chains = parseSelectedChains(process.env.POSITIONS_CHAINS);
  const configuredFromBlock = parseOptionalBlock(
    process.env.POSITIONS_FROM_BLOCK,
    "POSITIONS_FROM_BLOCK",
  );
  const configuredToBlock = parseOptionalBlock(
    process.env.POSITIONS_TO_BLOCK,
    "POSITIONS_TO_BLOCK",
  );
  const blockChunkSize = parsePositiveInteger(
    process.env.POSITIONS_BLOCK_CHUNK_SIZE,
    "POSITIONS_BLOCK_CHUNK_SIZE",
    10_000,
  );
  const requestDelayMs = parseOptionalBlock(
    process.env.POSITIONS_REQUEST_DELAY_MS,
    "POSITIONS_REQUEST_DELAY_MS",
  ) ?? 1_000;
  const timeoutMs = parsePositiveInteger(
    process.env.POSITIONS_TIMEOUT_MS,
    "POSITIONS_TIMEOUT_MS",
    120_000,
  );
  const adapterConcurrency = parsePositiveInteger(
    process.env.POSITIONS_ADAPTER_CONCURRENCY,
    "POSITIONS_ADAPTER_CONCURRENCY",
    1,
  );
  if (
    configuredFromBlock !== undefined
    && configuredToBlock !== undefined
    && configuredFromBlock > configuredToBlock
  ) {
    throw new Error("POSITIONS_FROM_BLOCK cannot exceed POSITIONS_TO_BLOCK");
  }
  const checkpointPath = process.env.POSITIONS_CHECKPOINT_FILE?.trim()
    || ".positions-discovery-checkpoint.json";
  const checkpoint = await loadCheckpoint(checkpointPath);
  const source = new SqdTransferDiscoverySource();
  const results: unknown[] = [];
  const failures: WalletChainFailure[] = [];

  for (const chain of chains) {
    const provider = new JsonRpcProvider(requireRpcUrl(chain), chain.chainId);
    try {
      for (const walletAddress of walletAddresses) {
        const walletStartedAt = performance.now();
        console.error(`Discovering ${walletAddress} on ${chain.name} (${chain.chainId})...`);
        try {
          await assertProviderChain(provider, chain.chainId);
          const scanFromBlock = configuredFromBlock ?? 0;
          const targetToBlock = configuredToBlock ?? await provider.getBlockNumber();
          const key = checkpointKey(chain.chainId, walletAddress, scanFromBlock);
          let state = checkpoint.entries[key]
            ? normalizeDiscoveryState(checkpoint.entries[key])
            : { tokenAddresses: [] };
          const resumeFromBlock = Math.max(
            scanFromBlock,
            (state.indexedThroughBlock ?? scanFromBlock - 1) + 1,
          );
          const ranges = buildBlockRanges(resumeFromBlock, targetToBlock, blockChunkSize);
          const warnings: DiscoveryWarning[] = [];
          const chunkTimings: Array<{
            fromBlock: number;
            toBlock: number;
            elapsedMs: number;
            tokenAddressesDiscovered: number;
          }> = [];
          let completedChunks = 0;
          const discoveryStartedAt = performance.now();

          for (const [rangeIndex, range] of ranges.entries()) {
            const chunkStartedAt = performance.now();
            console.error(
              `  SQD chunk ${rangeIndex + 1}/${ranges.length}: ${range.fromBlock}-${range.toBlock}`,
            );
            const discovery = await source.discoverTokenAddresses({
              chainId: chain.chainId,
              walletAddress,
              fromBlock: range.fromBlock,
              toBlock: range.toBlock,
              signal: AbortSignal.timeout(timeoutMs),
            });
            state = mergeDiscoveryState(state, {
              tokenAddresses: discovery.tokenAddresses,
              indexedThroughBlock: discovery.indexedThroughBlock,
              complete: discovery.complete,
            });
            warnings.push(...discovery.warnings);
            checkpoint.entries[key] = state;
            await saveCheckpoint(checkpointPath, checkpoint);
            chunkTimings.push({
              fromBlock: range.fromBlock,
              toBlock: discovery.scannedToBlock,
              elapsedMs: elapsedSince(chunkStartedAt),
              tokenAddressesDiscovered: discovery.tokenAddresses.length,
            });
            completedChunks++;

            if (discovery.scannedToBlock < range.toBlock) break;
            if (rangeIndex + 1 < ranges.length) await pause(requestDelayMs);
          }
          const discoveryElapsedMs = elapsedSince(discoveryStartedAt);

          const balancesStartedAt = performance.now();
          const balances = await resolveCandidateBalances({
            provider,
            chainId: chain.chainId,
            walletAddress,
            tokenAddresses: state.tokenAddresses,
            signal: AbortSignal.timeout(timeoutMs),
          });
          const balancesElapsedMs = elapsedSince(balancesStartedAt);
          warnings.push(...balances.warnings);
          const positionsStartedAt = performance.now();
          const positions = await discoverPositions({
            provider,
            chainId: chain.chainId,
            walletAddress,
            candidateTokens: balances.candidates,
            nftDiscoverySource: source,
            adapterConcurrency,
          });
          const positionsElapsedMs = elapsedSince(positionsStartedAt);

          results.push({
            walletAddress,
            chain: chain.name,
            chainId: chain.chainId,
            discovery: {
              source: "sqd-portal",
              requestedFromBlock: scanFromBlock,
              requestedToBlock: targetToBlock,
              resumedFromBlock: resumeFromBlock,
              indexedThroughBlock: state.indexedThroughBlock,
              completeThroughRequestedBlock:
                (state.indexedThroughBlock ?? -1) >= targetToBlock,
              completedChunks,
              configuredChunkSize: blockChunkSize,
              configuredRequestDelayMs: requestDelayMs,
              configuredTimeoutMs: timeoutMs,
              configuredAdapterConcurrency: adapterConcurrency,
              checkpointPath,
              warnings,
              chunkTimings,
            },
            candidates: balances.candidates,
            positions,
            totals: {
              discoveredTokenAddresses: state.tokenAddresses.length,
              candidates: balances.candidates.length,
              positions: positions.length,
            },
            timingsMs: {
              discovery: discoveryElapsedMs,
              currentBalances: balancesElapsedMs,
              positionClassification: positionsElapsedMs,
              total: elapsedSince(walletStartedAt),
            },
          });
        } catch (error) {
          failures.push({
            walletAddress,
            chain: chain.name,
            chainId: chain.chainId,
            error: errorMessage(error),
            elapsedMs: elapsedSince(walletStartedAt),
          });
        }
      }
    } finally {
      await provider.destroy();
    }
  }

  console.log(stringifyPositionResults({
    generatedAt: new Date().toISOString(),
    requestedWallets: walletAddresses.length,
    requestedChains: chains.map((chain) => ({
      name: chain.name,
      chainId: chain.chainId,
    })),
    results,
    failures,
    totalElapsedMs: elapsedSince(runStartedAt),
  }));

  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(errorMessage(error));
  process.exitCode = 1;
});
