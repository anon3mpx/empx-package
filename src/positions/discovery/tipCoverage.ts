import type { Provider } from "ethers";
import { RpcTransferDiscoverySource } from "./rpcTransferSource.js";
import type {
  DiscoveryWarning,
  WalletNftDiscoveryRequest,
  WalletNftDiscoverySource,
  WalletNftTokenIdDiscoveryResult,
  WalletTokenAddressDiscoveryResult,
  WalletTokenDiscoveryRequest,
  WalletTokenDiscoverySource,
} from "./types.js";

/** Largest unfinalized gap bridged over RPC. SQD finality trails the tip by
 *  ~15 minutes (~4k blocks on Arbitrum), so this leaves ample headroom while
 *  never turning into the deep RPC history scan the SQD path avoids. */
export const DEFAULT_MAX_TIP_BLOCKS = 20_000;

export interface RpcTipCoverageOptions {
  provider: Provider;
  maxTipBlocks?: number;
  chunkSize?: number;
}

type DiscoverySource = WalletTokenDiscoverySource & Partial<WalletNftDiscoverySource>;

interface CoverageResult {
  indexedThroughBlock: number;
  complete: boolean;
  warnings: DiscoveryWarning[];
  tipScannedThroughBlock?: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Wraps a finalized-only source (SQD) so results also include transfers in
 * the blocks between its finalized head and the RPC tip, read with a bounded
 * `eth_getLogs`. Tip results are reported through `tipScannedThroughBlock`
 * and never extend `indexedThroughBlock`, so persisted watermarks stay
 * reorg-safe.
 */
export function withRpcTipCoverage<S extends DiscoverySource>(
  inner: S,
  options: RpcTipCoverageOptions,
): S extends WalletNftDiscoverySource
  ? WalletTokenDiscoverySource & WalletNftDiscoverySource
  : WalletTokenDiscoverySource {
  const maxTipBlocks = options.maxTipBlocks ?? DEFAULT_MAX_TIP_BLOCKS;
  if (!Number.isSafeInteger(maxTipBlocks) || maxTipBlocks < 0) {
    throw new RangeError("maxTipBlocks must be a safe non-negative integer");
  }
  const rpc = new RpcTransferDiscoverySource({
    providers: [options.provider],
    lookbackBlocks: Math.max(1, maxTipBlocks),
    chunkSize: options.chunkSize ?? 5_000,
    minChunkSize: Math.min(100, options.chunkSize ?? 5_000),
  });

  async function cover<R extends CoverageResult, T>(
    result: R,
    request: WalletTokenDiscoveryRequest,
    scanTip: (fromBlock: number, toBlock: number) => Promise<CoverageResult & { items: T[] }>,
    merge: (result: R, items: T[]) => R,
  ): Promise<R> {
    if (!result.complete) return result;
    const fromBlock = result.indexedThroughBlock + 1;
    const toBlock = request.toBlock ?? await options.provider.getBlockNumber();
    if (fromBlock > toBlock) return result;
    const gap = toBlock - fromBlock + 1;
    if (gap > maxTipBlocks) {
      return {
        ...result,
        warnings: [...result.warnings, {
          code: "PARTIAL_COVERAGE",
          message: `Unfinalized gap of ${gap} blocks exceeds the ${maxTipBlocks}-block RPC tip scan`,
          fromBlock,
          toBlock,
        }],
      };
    }
    try {
      const tip = await scanTip(fromBlock, toBlock);
      const coveredThrough = tip.complete ? toBlock : tip.indexedThroughBlock;
      return {
        ...merge(result, tip.items),
        warnings: [...result.warnings, ...tip.warnings],
        ...(coveredThrough >= fromBlock ? { tipScannedThroughBlock: coveredThrough } : {}),
      };
    } catch (error) {
      return {
        ...result,
        warnings: [...result.warnings, {
          code: "SOURCE_UNAVAILABLE",
          message: `RPC tip scan failed: ${errorMessage(error)}`,
          fromBlock,
          toBlock,
        }],
      };
    }
  }

  const wrapped: WalletTokenDiscoverySource & Partial<WalletNftDiscoverySource> = {
    async discoverTokenAddresses(
      request: WalletTokenDiscoveryRequest,
    ): Promise<WalletTokenAddressDiscoveryResult> {
      const result = await inner.discoverTokenAddresses(request);
      return cover(
        result,
        request,
        async (fromBlock, toBlock) => {
          const tip = await rpc.discoverTokenAddresses({ ...request, fromBlock, toBlock });
          return { ...tip, items: tip.tokenAddresses };
        },
        (base, items) => ({
          ...base,
          tokenAddresses: [...new Map(
            [...base.tokenAddresses, ...items].map((address) => [address.toLowerCase(), address]),
          ).values()],
        }),
      );
    },
  };

  const innerNft = inner.discoverReceivedTokenIds?.bind(inner);
  if (innerNft !== undefined) {
    wrapped.discoverReceivedTokenIds = async (
      request: WalletNftDiscoveryRequest,
    ): Promise<WalletNftTokenIdDiscoveryResult> => {
      const result = await innerNft(request);
      return cover(
        result,
        request,
        async (fromBlock, toBlock) => {
          const tip = await rpc.discoverReceivedTokenIds({ ...request, fromBlock, toBlock });
          return { ...tip, items: tip.tokenIds };
        },
        (base, items) => ({
          ...base,
          tokenIds: [...new Map(
            [...base.tokenIds, ...items].map((id) => [id.toString(), id]),
          ).values()],
        }),
      );
    };
  }

  return wrapped as never;
}
