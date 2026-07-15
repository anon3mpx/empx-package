// ─── Split multicall capability detection ────────────────────────────────────
//
// V1 routers expose only multiSwap. V2 routers additionally expose
// multicallVersion() == 2 and multiSwapWithIntegrator(..., bytes32).

import { ethers, type Provider } from "ethers";

export type SupportedMulticallVersion = 1 | 2;

const VERSION_ABI = [
  "function multicallVersion() view returns (uint256)",
];
const VERSION_IFACE = new ethers.Interface(VERSION_ABI);

let versionCache = new WeakMap<
  Provider,
  Map<string, Promise<SupportedMulticallVersion>>
>();

function isMissingVersionFunction(error: unknown): boolean {
  return (
    typeof error === "object"
    && error !== null
    && "code" in error
    && (error as { code?: unknown }).code === "CALL_EXCEPTION"
  );
}

/**
 * Detects which supported multicall ABI is deployed at `address`.
 *
 * A missing/reverting multicallVersion() call identifies the existing V1
 * contracts. Network/transport failures propagate so a temporary RPC issue
 * cannot silently downgrade an integrator-aware V2 request to V1.
 */
export function getMulticallVersion(
  provider: Provider,
  address: string,
): Promise<SupportedMulticallVersion> {
  const normalizedAddress = ethers.getAddress(address);
  let providerCache = versionCache.get(provider);
  if (!providerCache) {
    providerCache = new Map<string, Promise<SupportedMulticallVersion>>();
    versionCache.set(provider, providerCache);
  }

  const existing = providerCache.get(normalizedAddress);
  if (existing) return existing;

  const detection = detectMulticallVersion(provider, normalizedAddress);
  providerCache.set(normalizedAddress, detection);
  detection.catch(() => {
    if (providerCache?.get(normalizedAddress) === detection) {
      providerCache.delete(normalizedAddress);
    }
  });
  return detection;
}

async function detectMulticallVersion(
  provider: Provider,
  address: string,
): Promise<SupportedMulticallVersion> {
  try {
    const result = await provider.call({
      to: address,
      data: VERSION_IFACE.encodeFunctionData("multicallVersion"),
    });

    // Some RPCs return an empty result for an unknown selector instead of a
    // CALL_EXCEPTION. Treat that response as the same V1 capability signal.
    if (result === "0x") return 1;

    const [rawVersion] = VERSION_IFACE.decodeFunctionResult(
      "multicallVersion",
      result,
    );
    const version = Number(rawVersion);
    if (version === 2) return 2;
    throw new Error(`Unsupported multicall version ${version}`);
  } catch (error) {
    if (isMissingVersionFunction(error)) return 1;
    throw error;
  }
}

/** Test and provider-lifecycle helper. */
export function clearMulticallVersionCache(): void {
  versionCache = new WeakMap<
    Provider,
    Map<string, Promise<SupportedMulticallVersion>>
  >();
}
