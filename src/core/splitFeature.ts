// ─── Split routing kill switch ────────────────────────────────────────────────
//
// Split routing (EmpsealMulticallRouter.multiSwap) is disabled in this SDK
// release. The implementation, chain config (MULTICALL_ROUTER_ADDRESS,
// SPLIT_* fields), and unit tests are kept so a future split design can reuse
// them, but every public entry point that could discover a split route or
// produce split calldata checks this switch first.
//
// Re-enabling is a single change: set SPLIT_ROUTING_ENABLED to true, then
// restore the live split suites in src/tests/run-all.ts and the smoke
// assertions in src/tests/smoke.test.ts.
//
// This module is intentionally not exported from the package entry points.

import { ERROR_CODES } from "../types.js";
import { EmpxError } from "./errors.js";

const SPLIT_ROUTING_ENABLED = false;

let enabledForTesting: boolean | undefined;

export const SPLIT_ROUTING_DISABLED_MESSAGE =
  "Split routing is disabled in this SDK release";

export function isSplitRoutingEnabled(): boolean {
  return enabledForTesting ?? SPLIT_ROUTING_ENABLED;
}

export function assertSplitRoutingEnabled(entryPoint: string): void {
  if (isSplitRoutingEnabled()) return;
  throw new EmpxError(
    ERROR_CODES.SPLIT_UNAVAILABLE,
    `${SPLIT_ROUTING_DISABLED_MESSAGE} (${entryPoint})`,
    false,
    { splitRoutingEnabled: false, entryPoint },
  );
}

/** @internal Lets unit tests exercise the dormant split implementation.
 *  Pass `undefined` to restore the release default. */
export function setSplitRoutingEnabledForTesting(enabled: boolean | undefined): void {
  enabledForTesting = enabled;
}
