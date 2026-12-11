// ─── Affiliate Share Tiers ────────────────────────────────────────────────────
// Locked share presets (% of protocol fee in bps out of 10_000):
//   STANDARD (10% / 1000) | VOLUME_COMMITTED (25% / 2500) | STRATEGIC (50% / 5000)

import type { AffiliateConfig } from "../types.js";
import { isValidAddress } from "./validators.js";

export type AffiliateTier = "STANDARD" | "VOLUME_COMMITTED" | "STRATEGIC";

export const AFFILIATE_TIER_BPS: Readonly<Record<AffiliateTier, number>> = Object.freeze({
  STANDARD: 1_000,
  VOLUME_COMMITTED: 2_500,
  STRATEGIC: 5_000,
});

export const AFFILIATE_TIER_LABEL: Readonly<Record<AffiliateTier, string>> = Object.freeze({
  STANDARD: "Standard (10%)",
  VOLUME_COMMITTED: "Volume Committed (25%)",
  STRATEGIC: "Strategic (50%)",
});

export const AFFILIATE_TIER_ELIGIBILITY: Readonly<Record<AffiliateTier, string>> = Object.freeze({
  STANDARD: "Any integrator — default share, no commitment.",
  VOLUME_COMMITTED: "Sustained $1M/month volume for 6+ months — ops review.",
  STRATEGIC: "Strategic partner — governance vote, token swap, or BD agreement.",
});

export function makeAffiliateConfig(input: {
  address: string;
  tier: AffiliateTier;
}): AffiliateConfig {
  if (!isValidAddress(input.address)) {
    throw new Error(
      `makeAffiliateConfig: invalid address "${input.address}" — must be 0x-prefixed 40-char hex.`,
    );
  }
  if (!Object.prototype.hasOwnProperty.call(AFFILIATE_TIER_BPS, input.tier)) {
    throw new Error(`makeAffiliateConfig: unknown tier "${String(input.tier)}".`);
  }
  return { address: input.address, feeBps: AFFILIATE_TIER_BPS[input.tier] };
}

export function classifyAffiliateTier(config: AffiliateConfig): AffiliateTier | null {
  for (const [tier, bps] of Object.entries(AFFILIATE_TIER_BPS) as Array<[AffiliateTier, number]>) {
    if (config.feeBps === bps) return tier;
  }
  return null;
}
