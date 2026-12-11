// ─── ABIs ─────────────────────────────────────────────────────────────────────
// Six router ABI variants composed from deduplicated BASE + native swap deltas:
//   BASE_ROUTER_ABI              — shared functions
//   PLS_ROUTER_ABI               — BASE + PulseChain native swap functions
//   ETH_ROUTER_ABI               — BASE + ETH-native swap functions
//   BASE_INTEGRATOR_ROUTER_ABI   — BASE + _integratorId on swapNoSplit
//   PLS_INTEGRATOR_ROUTER_ABI    — PLS + _integratorId on native swaps
//   ETH_INTEGRATOR_ROUTER_ABI    — ETH + _integratorId on native swaps

const abiData = require("./abi_data.json") as {
  BASE_ROUTER_ABI: object[];
  PLS_SWAP_ABI: object[];
  ETH_SWAP_ABI: object[];
  ERC20_ABI: object[];
};

export const BASE_ROUTER_ABI: object[] = abiData.BASE_ROUTER_ABI;
export const PLS_ROUTER_ABI: object[] = [...BASE_ROUTER_ABI, ...abiData.PLS_SWAP_ABI];
export const ETH_ROUTER_ABI: object[] = [...BASE_ROUTER_ABI, ...abiData.ETH_SWAP_ABI];
export const ERC20_ABI: object[] = abiData.ERC20_ABI;

const INTEGRATOR_ID_INPUT = {
  name: "_integratorId",
  internalType: "bytes32",
  type: "bytes32",
};

const INTEGRATOR_SWAP_NAMES = new Set([
  "swapNoSplit",
  "swapNoSplitFromPLS", "swapNoSplitToPLS",
  "swapNoSplitFromETH", "swapNoSplitToETH",
]);

function addIntegratorParam(abiEntry: Record<string, unknown>): object {
  if (
    abiEntry?.type === "function" &&
    typeof abiEntry.name === "string" &&
    INTEGRATOR_SWAP_NAMES.has(abiEntry.name) &&
    Array.isArray(abiEntry.inputs)
  ) {
    return { ...abiEntry, inputs: [...abiEntry.inputs, INTEGRATOR_ID_INPUT] };
  }
  return abiEntry;
}

export const BASE_INTEGRATOR_ROUTER_ABI: object[] =
  (BASE_ROUTER_ABI as Record<string, unknown>[]).map(addIntegratorParam);

export const PLS_INTEGRATOR_ROUTER_ABI: object[] =
  (PLS_ROUTER_ABI as Record<string, unknown>[]).map(addIntegratorParam);

export const ETH_INTEGRATOR_ROUTER_ABI: object[] =
  (ETH_ROUTER_ABI as Record<string, unknown>[]).map(addIntegratorParam);
