import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { toViemTransaction } from "./viem.js";
import { toWagmiTransaction } from "./wagmi.js";

describe("viem & wagmi transaction adapters", () => {
  const sample = {
    to: "0x0000000000000000000000000000000000000001",
    data: "0x1234",
    value: "42",
  };

  it("converts CalldataResult to ViemTransactionRequest", () => {
    assert.deepEqual(toViemTransaction(sample), {
      to: "0x0000000000000000000000000000000000000001",
      data: "0x1234",
      value: 42n,
    });
  });

  it("converts CalldataResult to WagmiTransactionRequest", () => {
    assert.deepEqual(toWagmiTransaction(sample), {
      to: "0x0000000000000000000000000000000000000001",
      data: "0x1234",
      value: 42n,
    });
  });
});
