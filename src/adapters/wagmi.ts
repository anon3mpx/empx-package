import { toViemTransaction, type ViemTransactionRequest } from "./viem.js";
import type { CalldataResult } from "../types.js";

export type WagmiTransactionRequest = ViemTransactionRequest;

export function toWagmiTransaction(calldata: CalldataResult): WagmiTransactionRequest {
  return toViemTransaction(calldata);
}
