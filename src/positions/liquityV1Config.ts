// ─── Liquity-V1-style CDP registry (LiquidLoans and similar 0%-interest forks) ───
//
// Liquity V1's architecture (pre-V2/BOLD) is simpler than the V2 "Trove"
// NFT model: ONE TroveManager contract, positions keyed directly by the
// wallet's own address (`mapping(address => Trove) public Troves`), a
// single collateral type per deployment (the chain's native gas token in
// every known instance so far), and NO ongoing interest rate (borrowers pay
// a one-time issuance fee only — hence "0% interest" marketing).
//
// Verified 2026-07-03: LiquidLoans (PulseChain) is a confirmed V1 fork —
// every field/function renamed Trove→Vault consistently (`Vaults(address)`,
// `getVaultStatus`, etc.), addresses sourced from their own official docs
// (docs.liquidloans.io/pulsechain/contracts), cross-checked on-chain
// (bytecode present, `getVaultStatus()`/`Vaults()` resolve without
// reverting, ActivePool holds a real, large native-PLS balance).

export interface LiquityV1ChainConfig {
  label: string;
  troveManagerAddress: string;
  stablecoinAddress: string;
  /** Native gas token address convention (0x0) in every known deployment so
   *  far — kept as a field rather than hardcoded in case a fork uses an
   *  ERC-20 collateral instead. */
  collateralAddress: string;
  collateralSymbol: string;
  collateralDecimals: number;
  /** Some forks rename every Trove-prefixed identifier (LiquidLoans →
   *  "Vault"); this selects which function names to call. Add another
   *  variant here (not a new file) if a future fork uses yet another name. */
  namingScheme: "trove" | "vault";
}

export const LIQUITY_V1_CONFIG: Record<number, LiquityV1ChainConfig[]> = {
  369: [
    {
      // LiquidLoans (liquidloans.io) — genuine Liquity V1 fork on PulseChain,
      // "Vault" naming throughout. USDL is the stablecoin, PLS (native) is
      // the sole collateral type.
      label: "LiquidLoans",
      troveManagerAddress: "0xD79bfb86fA06e8782b401bC0197d92563602D2Ab",
      stablecoinAddress: "0x0dEEd1486bc52aA0d3E6f8849cEC5adD6598A162",
      collateralAddress: "0x0000000000000000000000000000000000000000",
      collateralSymbol: "PLS",
      collateralDecimals: 18,
      namingScheme: "vault",
    },
    {
      // POWERCITY Earn Protocol (earn.powercity.io) — confirmed Liquity V1
      // fork via DefiLlama's own adapter source (uses their shared
      // getLiquityTvl() helper). Standard "Trove" naming (unlike
      // LiquidLoans). Collateral is PLSX (ERC-20, not native).
      label: "POWERCITY Earn",
      troveManagerAddress: "0x118b7CF595F6476a18538EAF4Fbecbf594338B39",
      stablecoinAddress: "0xeB6b7932Da20c6D7B3a899D5887d86dfB09A6408", // PXDC
      collateralAddress: "0x95B303987A60C71504D99Aa1b13B4DA07b0790ab", // PLSX
      collateralSymbol: "PLSX",
      collateralDecimals: 18,
      namingScheme: "trove",
    },
    {
      // Incprinter (incprinter.com) — confirmed Liquity V1 fork, same
      // discovery route as POWERCITY Earn. Collateral is INC.
      label: "Incprinter",
      troveManagerAddress: "0x248262ea52198643DD1512Ce7a2c93B32a03E45F",
      stablecoinAddress: "0x144Cd22AaA2a80FEd0Bb8B1DeADDc51A53Df1d50", // INCD
      collateralAddress: "0x2fa878Ab3F87CC1C9737Fc071108F904c0B0C95d", // INC
      collateralSymbol: "INC",
      collateralDecimals: 18,
      namingScheme: "trove",
    },
    {
      // Powercity Flex Protocol (flex.powercity.io) — confirmed Liquity V1
      // fork, same discovery route. Collateral is HEX (8 decimals, matching
      // HEX's own convention — NOT the usual 18).
      label: "Powercity Flex",
      troveManagerAddress: "0xC2D0720721d48cE85e20Dc9E01B8449D7eDd14CE",
      stablecoinAddress: "0x1FE0319440A672526916C232EAEe4808254Bdb00", // HEXDC
      collateralAddress: "0x2b591e99afE9f32eAA6214f7B7629768c40Eeb39", // HEX
      collateralSymbol: "HEX",
      collateralDecimals: 8,
      namingScheme: "trove",
    },
  ],
  30: [
    {
      // Sovryn Zero (sovryn.app) — explicitly documented by Sovryn's own
      // wiki as "based on Liquity". Standard "Trove" naming (unlike
      // LiquidLoans). Native RBTC collateral, ZUSD stablecoin. Addresses
      // sourced from DistributedCollective/zero's own deployment manifest
      // (packages/lib-ethers/deployments/default/rsksovrynmainnet.json,
      // chainId 30 confirmed matching Rootstock) — zusdToken cross-checked
      // against Sovryn's own wiki page (wiki.sovryn.com/.../mainnet-contract-
      // addresses), both independently giving the identical address. On-chain
      // interface confirmed (bytecode present, Troves() resolves without
      // reverting) but NOT independently live-wallet-tested — every public
      // RSK RPC tried (public-node.rsk.co, rootstock.drpc.org) either lacks
      // eth_getLogs support or gates it behind a paid tier. Same exact code
      // path already proven correct against 4 real positions on PulseChain.
      label: "Sovryn Zero",
      troveManagerAddress: "0x82B09695ee4F214f3A0803683C4AaEc332E4E0a3",
      stablecoinAddress: "0xdB107FA69E33f05180a4C2cE9c2E7CB481645C2d",
      collateralAddress: "0x0000000000000000000000000000000000000000",
      collateralSymbol: "RBTC",
      collateralDecimals: 18,
      namingScheme: "trove",
    },
  ],

  // ── Honest gaps (NOT populated — do not guess-fill) ──────────────────────
  // - Phiat Protocol and PHAME Protocol (PulseChain, ~$2.2M combined) — no
  //   DefiLlama adapter source found at the expected paths (both 404'd);
  //   need a different lookup (their own docs/GitHub) before classifying.
  //   Do not assume Liquity-shaped just because 3 of the other 5 in this
  //   cluster turned out to be — verify each independently.
};

export function getLiquityV1Config(chainId: number): LiquityV1ChainConfig[] {
  return LIQUITY_V1_CONFIG[chainId] ?? [];
}
