// ─── Concentrated-liquidity position-manager registry (the ONE seed list) ────────
//
// A single, unified list of known NonfungiblePositionManager + factory pairs
// per chain — NOT pre-sorted by variant (Uniswap-V3 / Slipstream / Algebra).
// The adapter (`uniV3PositionAdapter.ts`) probes each factory at runtime to
// self-classify which CL family it belongs to (see `classifyManager`), so
// adding a new fork here never requires knowing or guessing its variant up
// front — just the two verified addresses.
//
// Same discipline as before: every address here is verified via an on-chain
// getter (bytecode present + `factory()`/`poolByPair()` cross-check) or a
// protocol's own official docs — never guessed from memory. Empty for a
// chain = graceful no-op (that chain's CL scan yields nothing, not an error).

export interface ClPositionManagerEntry {
  /** Display label, e.g. "Uniswap V3", "Aerodrome Slipstream", "Camelot V3 (Algebra)". */
  label: string;
  /** The NonfungiblePositionManager (ERC-721) contract address. */
  positionManager: string;
  /** The factory — used both to derive pool addresses and to self-classify
   *  the variant (see `classifyManager`). Uniswap-V3-style: getPool(a,b,fee).
   *  Slipstream-style: getPool(a,b,tickSpacing). Algebra-style: poolByPair(a,b). */
  factory: string;
}

/**
 * chainId → known CL position-manager deployments, merged from the prior
 * per-variant lists (verified 2026-07-02; see Lessons/EmpX.md for the
 * verification trail of each entry).
 */
export const CL_POSITION_MANAGERS: Record<number, ClPositionManagerEntry[]> = {
  1: [
    { label: "Uniswap V3", factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984", positionManager: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88" },
  ],
  42161: [
    { label: "Uniswap V3", factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984", positionManager: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88" },
    { label: "Camelot V3 (Algebra)", factory: "0x1a3c9B1d2F0529D97f2afC5136Cc23e58f1FD35B", positionManager: "0x00c7f3082833e796A5b3e4Bd59f6642FF44DCD15" },
    { label: "SushiSwap V3", factory: "0x1af415a1EbA07a4986a52B6f2e7dE7003D82231e", positionManager: "0xF0cBce1942A68BEB3d1b73F0dd86C8DCc363eF49" },
    { label: "PancakeSwap V3", factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865", positionManager: "0x46A15B0b27311cedF172AB29E4f4766fbE7F4364" },
  ],
  10: [
    { label: "Uniswap V3", factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984", positionManager: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88" },
    { label: "Velodrome Slipstream", factory: "0xCc0bDDB707055e04e497aB22a59c2aF4391cd12F", positionManager: "0x416b433906b1B72FA758e166e239c43d68dC6F29" },
    { label: "Velodrome Slipstream V2", factory: "0xe13Dd1fbA721Aa81a1826D9523AC9BC7d260c879", positionManager: "0xf7f8ccce99Ca2896eC75D3A399D152dB96808399" },
  ],
  137: [
    { label: "Uniswap V3", factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984", positionManager: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88" },
    { label: "QuickSwap V3 (Algebra)", factory: "0x411b0fAcC3489691f28ad58c47006AF5E3Ab3A28", positionManager: "0x8eF88E4c7CfbbaC1C163f7eddd4B578792201de6" },
    { label: "SushiSwap V3", factory: "0x917933899c6a5F8E37F31E19f92CdBFF7e8FF0e2", positionManager: "0xb7402ee99F0A008e461098AC3A27F4957Df89a40" },
    { label: "Ramses V3", factory: "0x2Bef16A0081565E72100D73CBe19B1Bd2d802380", positionManager: "0xcc543a9EDBa25cEB2922b165047b6A7bE861C55b" },
  ],
  56: [
    { label: "Uniswap V3", factory: "0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7", positionManager: "0x7b8A01B39D58278b5DE7e48c8449c9f4F5170613" },
    { label: "PancakeSwap V3", factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865", positionManager: "0x46A15B0b27311cedF172AB29E4f4766fbE7F4364" },
    { label: "THENA (Algebra)", factory: "0x306F06C147f064A010530292A1EB6737c3e378e4", positionManager: "0xa51ADb08Cbe6Ae398046A23bec013979816B77Ab" },
  ],
  143: [
    { label: "Uniswap V3", factory: "0x204faca1764b154221e35c0d20abb3c525710498", positionManager: "0x7197e214c0b767cfb76fb734ab638e2c192f4e53" },
    { label: "PancakeSwap V3", factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865", positionManager: "0x46A15B0b27311cedF172AB29E4f4766fbE7F4364" },
  ],
  8453: [
    { label: "Uniswap V3", factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD", positionManager: "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1" },
    { label: "Aerodrome Slipstream", factory: "0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A", positionManager: "0x827922686190790b37229fd06084350e74485b72" },
    { label: "SushiSwap V3", factory: "0xc35DADB65012eC5796536bD9864eD8773aBc74C4", positionManager: "0x80C7DD17B01855a6D2347444a0FCC36136a314de" },
    { label: "AlienBase V3", factory: "0x0Fd83557b2be93617c9C1C1B6fd549401C74558C", positionManager: "0xB7996D1ECD07fB227e8DcA8CD5214bDfb04534E5" },
    { label: "Hydrex Integral (Algebra)", factory: "0x36077D39cdC65E1e3FB65810430E5b2c4D5fA29E", positionManager: "0xC63E9672f8e93234C73cE954a1d1292e4103Ab86" },
  ],
  43114: [
    { label: "Uniswap V3", factory: "0x740b1c1de25031C31FF4fC9A62f554A55cdC1baD", positionManager: "0x655C406EBFa14EE2006250925e54ec43AD184f8B" },
    // Pharaoh runs TWO coexisting CL deployments — confirmed via on-chain
    // sampling 2026-07-04, NOT a guess: the "legacy" PM has totalSupply ~109k
    // and self-classifies as genuine 10-word Ramses-V3-shape (no nonce/
    // operator, tickSpacing-keyed). The newer "0xAAA..."-branded PM has
    // totalSupply ~24k and self-classifies as standard 12-word Uniswap-V3
    // shape (fee-keyed getPool(a,b,uint24) succeeds) — this is Pharaoh's own
    // newer, vanilla-Uniswap-V3-style rewrite, NOT a Slipstream/Ramses fork.
    // Found via a real live pool's own factory() getter (GeckoTerminal
    // WAVAX/USDC 0.025%), then the factory's own nfpManager() getter, then a
    // full bidirectional round-trip (new factory.nfpManager() === new PM,
    // new PM.factory() === new factory). Live-verified against a real
    // wallet's 5 positions (sane token symbols/amounts/inRange flags across
    // WAVAX/ARENA, stAVAX/WAVAX, XSGD/USDC, USDt/USDC pairs). Both
    // deployments are real, active, non-empty.
    { label: "Pharaoh V3 (legacy)", factory: "0xAE6E5c62328ade73ceefD42228528b70c8157D0d", positionManager: "0x0B4478e810D48B5882D4019D435A2f864Bab4F39" },
    { label: "Pharaoh V3", factory: "0xAAA32926fcE6bE95ea2c51cB4Fcb60836D320C42", positionManager: "0xAAA78E8C4241990B4ce159E105dA08129345946A" },
  ],
  80094: [
    { label: "Kodiak V3", factory: "0xD84CBf0B02636E7f53dB9E5e45A616E05d710990", positionManager: "0xFE5E8C83FFE4d9627A75EaA7Fee864768dB989bD" },
  ],
  146: [
    // Shadow Exchange CLMM — factory confirmed via a real live pool's own
    // factory() getter (GeckoTerminal USDC.e/wS 0.15%). The factory has no
    // plain factory()-round-trippable getter on its PM (Ramses-family
    // PoolDeployer split, same pattern as Pharaoh/Ramses V3), so of the two
    // candidate PMs found, disambiguated by totalSupply: the seeded one has
    // 451,646 minted positions (clearly the real, active deployment) vs the
    // other candidate's 56 (likely abandoned/legacy — not seeded). Both
    // sample as genuine 10-word Ramses-V3-shape.
    { label: "Shadow Exchange (CLMM)", factory: "0xcD2d0637c94fe77C2896BbCBB174cefFb08DE6d7", positionManager: "0x12E66C8F215DdD5d48d150c8f46aD0c6fB0F4406" },
  ],
  1329: [
    { label: "Saphyre V3", factory: "0x179D9a5592Bc77050796F7be28058c51cA575df4", positionManager: "0xa7FDcBe645d6b2B98639EbacbC347e2B575f6F70" },
  ],
  999: [
    { label: "HyperSwap V3", factory: "0xB1c0fa0B789320044A6F623cFe5eBda9562602E3", positionManager: "0x6eDA206207c09e5428F281761DdC0D300851fBC8" },
    { label: "Project X", factory: "0xFf7B3e8C00e57ea31477c32A5B52a58Eea47b072", positionManager: "0xeaD19AE861c29bBb2101E834922B2FEee69B9091" },
    { label: "Nest", factory: "0xF77Bd082c627aA54591cF2f2EaA811fd1AB3b1F3", positionManager: "0xEAF58788a405F3253814b4559391a22bE8616250" },
    { label: "Ramses V3", factory: "0x07E60782535752be279929e2DFfDd136Db2e6b45", positionManager: "0xB3F77C5134D643483253D22E0Ca24627aE42ED51" },
    { label: "Kittenswap Algebra (Integral)", factory: "0x5f95E92c338e6453111Fc55ee66D4AafccE661A7", positionManager: "0x9ea4459c8DefBF561495d95414b9CF1E2242a3E2" },
  ],
  369: [
    { label: "9mm V3", factory: "0xe50DbDC88E87a2C92984d794bcF3D1d76f619C68", positionManager: "0xCC05bf158202b4F461Ede8843d76dcd7Bbad07f2" },
  ],
  30: [
    // Rootstock addresses were found via rootstock.blockscout.com's own
    // contract-name search (its Etherscan-style checksum differs from EIP-55
    // — RSKIP60 — so these must be treated as lowercase/case-insensitive;
    // ethers.getAddress() rejects the Blockscout-displayed casing directly).
    // Cross-verified via each PM's own factory() getter matching one of two
    // "UniswapV3Factory"-named contracts found by the same search.
    { label: "Uniswap V3", factory: "0xaf37ec98a00fd63689cf3060bf3b6784e00cad82", positionManager: "0x9d9386c042f194b460ec424a1e57acde25f5c4b1" },
    { label: "SushiSwap V3", factory: "0x46b3fdf7b5cde91ac049936bf0bdb12c5d22202e", positionManager: "0x0389879e0156033202c44bf784ac18fc02edee4f" },
    // Unidentified Algebra Integral deployment — totalSupply 3 at time of
    // verification (tiny/likely abandoned or brand new), but real bytecode +
    // correct factory() cross-check. Seeded anyway — matches the shape.
    { label: "Algebra Integral (unidentified)", factory: "0xace08222ddc8e57a8c86c6229901405d4eee6673", positionManager: "0x08ca4b851ebcde6711833ab7d3912fa48f612a58" },
  ],

  // ── Honest gaps (NOT populated — do not guess-fill) ──────────────────────
  // - "Algebra Integral" variant is now built and seeded (Hydrex/base,
  //   Kittenswap/hyperevm, unidentified/rootstock above) — confirmed across 3
  //   independent live deployments (identical 12-word layout: nonce, operator,
  //   token0, token1, key@4(=0), tickLower@5, tickUpper@6, liquidity@7,
  //   feeGrowth0@8, feeGrowth1@9, owed0@10, owed1@11).
  // - "Ramses V3" variant is now built and seeded (Pharaoh V3/avalanche,
  //   Ramses V3/hyperevm+polygon, Shadow Exchange CLMM/sonic above) —
  //   verified against RamsesExchange's AND PharaohExchange's own
  //   RamsesV3PositionManager.sol source (byte-identical).
  // - PancakeSwap V3 on Avalanche/other smaller EmpX chains: not yet checked
  //   for the same deterministic-address pattern confirmed on BSC/Arbitrum/Monad.
  // - CHAIN-KEY BUG FIXED (2026-07-03) in the DefiLlama audit scripts
  //   (scripts/defillama-*.mjs): PulseChain's real DefiLlama chain key is
  //   "Pulse" (not "Pulsechain") and Rootstock's is "RSK" (not "Rootstock") —
  //   the wrong keys silently hid ~$70M+ combined real TVL on these two
  //   chains from every earlier coverage pass this session (PulseX V1 $17.9M,
  //   PulseX V2 $14.3M, RIF ON CHAIN $30.6M, MoneyOnChain $25.4M, Sovryn Zero
  //   $16.1M, Sovryn Dex $8.3M, Uniswap V3 (RSK) $2.99M, etc.). Both chains'
  //   fungible-adapter-eligible protocols (Aave/Compound-V2/UniV2-LP/Curve-
  //   shaped) still need a full pass — this file only closes the CL gap for
  //   Rootstock's Uniswap V3 + SushiSwap V3, and PulseChain's 9mm V3, so far.
  // - PulseChain (369) remaining: PulseX V1 ($17.9M) and PulseX V2 ($14.3M)
  //   are Uniswap-V2-style (confirmed via GeckoTerminal pool naming — no fee
  //   tier shown, unlike CL pools) — already AUTO-COVERED by uniV2LpAdapter,
  //   no seed needed. PulseX StableSwap ($1.0M) is likely Curve-shaped
  //   (auto-covered, unverified) and PHUX ($0.75M) is unclassified — both
  //   worth a quick check. LiquidLoans/POWERCITY/Incprinter (CDP, ~$4.7M
  //   combined) and Phiat Protocol (Lending, $1.77M) are NOT yet classified
  //   as Aave/Compound-shaped — likely genuine gaps (CDP protocols usually
  //   are), not yet investigated.
};

/** Returns the configured entries for a chain, or `[]` if none are set up
 *  yet (the CL adapter treats this as "no CL positions scanned on this
 *  chain", not an error). */
export function getClPositionManagers(chainId: number): ClPositionManagerEntry[] {
  return CL_POSITION_MANAGERS[chainId] ?? [];
}
