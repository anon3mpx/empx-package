import assert from "node:assert/strict";
import { getAddress } from "ethers";
import {
  BASE_CSUSDC_VAULT,
  ERC4626_VAULTS,
  getErc4626VaultAddresses,
  getErc4626Vaults,
} from "./erc4626Vaults.js";

function uniqueLowercase(addresses: readonly string[]): string[] {
  return [...new Set(addresses.map((address) => getAddress(address).toLowerCase()))];
}

async function main(): Promise<void> {
  const baseVaults = getErc4626Vaults(8453);
  const baseAddresses = getErc4626VaultAddresses(8453);
  assert.equal(baseAddresses.length, baseVaults.length);
  assert.ok(
    baseAddresses.includes(BASE_CSUSDC_VAULT),
    "Base seed list must include the documented CSUSDC canary",
  );
  assert.deepEqual(
    uniqueLowercase(baseAddresses),
    baseAddresses.map((address) => address.toLowerCase()),
    "Base vault addresses must be unique",
  );

  for (const [chainId, entries] of Object.entries(ERC4626_VAULTS)) {
    const addresses = entries.map((entry) => getAddress(entry.vaultAddress));
    assert.equal(
      uniqueLowercase(addresses).length,
      addresses.length,
      `duplicate vault address on chain ${chainId}`,
    );
    for (const entry of entries) {
      assert.equal(entry.vaultAddress, getAddress(entry.vaultAddress));
      assert.ok(entry.label.length > 0, `empty vault label on chain ${chainId}`);
    }
  }

  assert.deepEqual(getErc4626Vaults(999), []);
  assert.deepEqual(getErc4626VaultAddresses(10), []);
  console.log("erc4626 vault registry: 8 assertions passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
