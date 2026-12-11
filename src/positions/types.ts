// ─── Position adapter types ────────────────────────────────────────────────────
// Shared shapes for the 4 standard-interface position adapters (ERC-4626,
// Aave-V3-style aTokens, Uniswap-V2-style LP, Uniswap-V3-style NFT positions).
//
// Two different problems, kept separate:
//   VALUATION — "I found this token/position, what's it worth?" — the adapters
//               below generalize across any protocol/fork implementing the
//               interface, with no protocol-specific code.
//   DISCOVERY — "which of a wallet's holdings even are a position?" — fungible
//               positions (4626/Aave/V2-LP) are discovered by PROBING any
//               candidate ERC-20 the wallet holds (zero seed list). NFT
//               positions (V3/Slipstream/Algebra) require a short seed list
//               of position-manager contract addresses per chain (see
//               clPositionManagers.ts) — that is the one place this module
//               needs chain-specific config; the variant itself is
//               auto-classified at runtime, not pre-sorted in the seed list.

export interface UnderlyingAmount {
  tokenAddress: string;
  symbol: string;
  decimals: number;
  amountRaw: bigint;
  /** Human-readable amount (amountRaw / 10**decimals). */
  amount: number;
}

/** A position represented by an ERC-20 the wallet directly holds
 *  (vault share, aToken, or LP token). */
export interface FungiblePosition {
  type: "fungible";
  kind: "erc4626-vault" | "aave-atoken" | "uniswap-v2-lp" | "curve-pool" | "compound-v2-ctoken" | "balancer-bpt" | "sovryn-itoken" | "layerbank-ltoken" | "sovryn-dex-pool-token";
  chainId: number;
  positionTokenAddress: string;
  positionTokenSymbol: string;
  positionTokenDecimals: number;
  balanceRaw: bigint;
  balance: number;
  /** True when the receipt represents a debt liability (e.g. Aave V3 variable/stable debt token). */
  isDebt?: boolean;
  /** 1 entry for 4626/aToken, 2 entries (token0, token1) for an LP. */
  underlying: UnderlyingAmount[];
}

/** A position represented by an NFT (Uniswap-V3-style concentrated liquidity). */
export interface NftPosition {
  type: "nft";
  kind: "uniswap-v3-position" | "slipstream-position" | "algebra-position" | "ramses-v3-position" | "algebra-integral-position";
  chainId: number;
  positionManagerAddress: string;
  positionManagerLabel: string;
  tokenId: bigint;
  /** Fee tier in bps. Present for Uniswap-V3-style positions (pool key IS the
   *  fee). Omitted for Slipstream positions, which key pools by `tickSpacing`
   *  and carry a dynamic fee — see `tickSpacing` instead. */
  feeTierBps?: number;
  /** Pool tickSpacing. Present for Slipstream-style positions (their pool key);
   *  omitted for Uniswap-V3 (which keys by fee). */
  tickSpacing?: number;
  tickLower: number;
  tickUpper: number;
  inRange: boolean;
  /** Principal currently in the position (token0, token1). Excludes
   *  uncollected fees — see `uncollectedFees`. Values are APPROXIMATE
   *  (floating-point tick math) — fine for portfolio display, NOT for
   *  execution/settlement. See tickMath.ts header for the precision note. */
  underlying: UnderlyingAmount[];
  /** Accrued-but-uncollected fees, read directly off the position (cheap,
   *  no extra calls) — token0, token1. */
  uncollectedFees: UnderlyingAmount[];
}

/** A CDP-style position (Liquity-V2-family "Trove"): collateral locked in,
 *  stablecoin debt borrowed out. Unlike an LP's `underlying` (100% owned),
 *  a Trove has one owned leg (collateral) and one owed leg (debt). */
export interface TrovePosition {
  type: "trove";
  kind: "liquity-v2-trove";
  chainId: number;
  troveManagerAddress: string;
  troveManagerLabel: string;
  troveId: bigint;
  /** "zombie" = redemption-shielded (debt fell below MIN_DEBT) but still open. */
  status: "active" | "zombie";
  collateral: UnderlyingAmount;
  /** The branch's stablecoin debt (e.g. BOLD, feUSD) — entireDebt (principal
   *  + accrued interest + any redistributed debt), not just recordedDebt. */
  debt: UnderlyingAmount;
  annualInterestRateBps: number;
}

/** A Morpho-Blue-style isolated lending-market position. Unlike a vault
 *  share (ERC-4626), this is a raw entry in the singleton Morpho contract's
 *  `position(marketId, user)` mapping — not tokenized at all. A wallet can
 *  simultaneously be a lender (`supplied`), a borrower with collateral
 *  locked (`collateral` + `debt`), both, or neither in a given market. */
export interface MorphoBluePosition {
  type: "morpho-blue";
  kind: "morpho-blue-market";
  chainId: number;
  morphoAddress: string;
  marketId: string;
  marketLabel: string;
  /** Lending side — the wallet's share of the market's supplied loanToken. */
  supplied?: UnderlyingAmount;
  /** Collateral locked against an open borrow (loanToken/collateralToken
   *  are two different assets by construction in Morpho Blue). */
  collateral?: UnderlyingAmount;
  /** Borrowed loanToken debt outstanding. */
  debt?: UnderlyingAmount;
}

/** A Compound-III ("Comet") position. Architecturally distinct from
 *  Compound V2 despite the name: one contract PER base asset (not a
 *  Comptroller + many cTokens), with the base-asset supply/borrow tracked
 *  as a single net `principal` (mutually exclusive — a wallet is either
 *  supplying or borrowing the base asset, never both) plus separately
 *  trackable multi-collateral balances. */
export interface CompoundV3Position {
  type: "compound-v3";
  kind: "compound-v3-comet";
  chainId: number;
  cometAddress: string;
  cometLabel: string;
  /** Base-asset supply position (net positive principal), if any. */
  supplied?: UnderlyingAmount;
  /** Base-asset borrow position (net negative principal), if any. */
  debt?: UnderlyingAmount;
  /** Collateral locked, per asset — Comet supports multiple simultaneous
   *  collateral types backing one base-asset borrow. */
  collateral: UnderlyingAmount[];
}

/** A MakerDAO-style CDP position (Lista/Helio, and other Vat/CdpManager
 *  forks). One collateral token = one "ilk"/ceiling; a wallet's own address
 *  IS the urn key (no NFT/handle needed here, unlike MakerDAO-mainnet's
 *  DssCdpManager wrapper) — read directly via the fork's convenience
 *  `locked(token, user)` / `borrowed(token, user)` getters. */
export interface CdpVaultPosition {
  type: "cdp-vault";
  kind: "makerdao-style-cdp";
  chainId: number;
  interactionAddress: string;
  protocolLabel: string;
  collateral: UnderlyingAmount;
  /** Debt in the protocol's own stablecoin (e.g. lisUSD/HAY) — already
   *  converted from normalized debt × rate by the fork's own getter. */
  debt: UnderlyingAmount;
}

/** A Liquity-V1-style CDP position (LiquidLoans and similar 0%-interest V1
 *  forks). Simpler than the V2 "Trove" model above: no NFT/tokenization at
 *  all — a single TroveManager contract keys positions directly by the
 *  wallet's own address (`Troves(address)` / `Vaults(address)` mapping,
 *  depending on the fork's renaming), one collateral type per deployment
 *  (usually the chain's native gas token), no ongoing interest rate. */
export interface LiquityV1Position {
  type: "trove-v1";
  kind: "liquity-v1-vault";
  chainId: number;
  troveManagerAddress: string;
  protocolLabel: string;
  status: "active";
  collateral: UnderlyingAmount;
  debt: UnderlyingAmount;
}

export type DetectedPosition = FungiblePosition | NftPosition | TrovePosition | MorphoBluePosition | CompoundV3Position | CdpVaultPosition | LiquityV1Position;

/** A wallet's raw ERC-20 balance — the candidate list adapters probe against. */
export interface CandidateToken {
  address: string;
  balanceRaw: bigint;
}
