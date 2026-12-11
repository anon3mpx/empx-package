import { Interface, Signature, type Provider, type Signer } from "ethers";
import type { PermitSignature } from "../types.js";

const PERMIT_IFACE = new Interface([
  "function name() view returns (string)",
  "function version() view returns (string)",
  "function nonces(address owner) view returns (uint256)",
]);
const NAME_DATA = PERMIT_IFACE.encodeFunctionData("name");
const VERSION_DATA = PERMIT_IFACE.encodeFunctionData("version");

const MAX_STATIC_CACHE_PER_PROVIDER = 512;
const staticMetaCache = new WeakMap<Provider, Map<string, { tokenName: string; tokenVersion: string }>>();

export interface PermitTypedDataInput {
  tokenName: string;
  tokenVersion?: string;
  chainId: number | bigint;
  verifyingContract: string;
  owner: string;
  spender: string;
  value: string | bigint;
  nonce: string | bigint;
  deadline: string | bigint;
}

export interface PermitMetadataInput {
  provider: Provider;
  tokenAddress: string;
  owner: string;
}

export interface PermitMetadata {
  tokenName: string;
  tokenVersion: string;
  nonce: bigint;
}

export interface SignPermitInput {
  signer: Signer;
  owner: string;
  spender: string;
  tokenAddress: string;
  value: string | bigint;
  chainId: number | bigint;
  deadline: string | bigint;
  tokenName?: string;
  tokenVersion?: string;
  nonce?: string | bigint;
  provider?: Provider;
}

export function buildPermitTypedData(input: PermitTypedDataInput) {
  return {
    domain: {
      name: input.tokenName,
      version: input.tokenVersion ?? "1",
      chainId: Number(input.chainId),
      verifyingContract: input.verifyingContract,
    },
    types: {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    message: {
      owner: input.owner,
      spender: input.spender,
      value: BigInt(input.value),
      nonce: BigInt(input.nonce),
      deadline: BigInt(input.deadline),
    },
  };
}

async function readStaticTokenPermitMeta(
  provider: Provider,
  tokenAddress: string,
): Promise<{ tokenName: string; tokenVersion: string }> {
  const key = tokenAddress.toLowerCase();
  let cache = staticMetaCache.get(provider);
  const cached = cache?.get(key);
  if (cached) return cached;

  const [nameRaw, versionRaw] = await Promise.all([
    provider.call({ to: tokenAddress, data: NAME_DATA }),
    provider.call({ to: tokenAddress, data: VERSION_DATA }).catch(() => null),
  ]);

  const [tokenName] = PERMIT_IFACE.decodeFunctionResult("name", nameRaw);
  let tokenVersion = "1";
  if (versionRaw && versionRaw !== "0x") {
    try {
      const [decodedVersion] = PERMIT_IFACE.decodeFunctionResult("version", versionRaw);
      if (typeof decodedVersion === "string" && decodedVersion.length > 0) {
        tokenVersion = decodedVersion;
      }
    } catch {
      tokenVersion = "1";
    }
  }

  const entry = { tokenName: String(tokenName), tokenVersion };
  if (!cache) {
    cache = new Map();
    staticMetaCache.set(provider, cache);
  }
  if (cache.size >= MAX_STATIC_CACHE_PER_PROVIDER) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, entry);
  return entry;
}

async function readPermitNonce(
  provider: Provider,
  tokenAddress: string,
  owner: string,
): Promise<bigint> {
  const raw = await provider.call({
    to: tokenAddress,
    data: PERMIT_IFACE.encodeFunctionData("nonces", [owner]),
  });
  const [nonce] = PERMIT_IFACE.decodeFunctionResult("nonces", raw);
  return BigInt(nonce);
}

export async function readPermitMetadata(input: PermitMetadataInput): Promise<PermitMetadata> {
  const [{ tokenName, tokenVersion }, nonce] = await Promise.all([
    readStaticTokenPermitMeta(input.provider, input.tokenAddress),
    readPermitNonce(input.provider, input.tokenAddress, input.owner),
  ]);
  return { tokenName, tokenVersion, nonce };
}

export async function signPermit(input: SignPermitInput): Promise<PermitSignature> {
  const provider = input.provider ?? input.signer.provider;
  const needNameOrVersion = input.tokenName == null || (input.tokenVersion == null && provider != null);
  const needNonce = input.nonce == null;

  if ((input.tokenName == null || needNonce) && !provider) {
    throw new Error("signPermit requires a connected signer or explicit provider when tokenName or nonce is omitted");
  }

  const [staticMeta, fetchedNonce] = await Promise.all([
    needNameOrVersion && provider
      ? readStaticTokenPermitMeta(provider, input.tokenAddress)
      : Promise.resolve(undefined),
    needNonce && provider
      ? readPermitNonce(provider, input.tokenAddress, input.owner)
      : Promise.resolve(undefined),
  ]);

  const tokenName = input.tokenName ?? staticMeta!.tokenName;
  const tokenVersion = input.tokenVersion ?? staticMeta?.tokenVersion ?? "1";
  const nonce = input.nonce ?? fetchedNonce!;

  const typed = buildPermitTypedData({
    tokenName,
    tokenVersion,
    chainId: input.chainId,
    verifyingContract: input.tokenAddress,
    owner: input.owner,
    spender: input.spender,
    value: input.value,
    nonce,
    deadline: input.deadline,
  });

  const signature = await input.signer.signTypedData(
    typed.domain,
    typed.types,
    typed.message,
  );
  return splitPermitSignature(signature, input.deadline);
}

export function splitPermitSignature(signature: string, deadline?: string | bigint): PermitSignature {
  const split = Signature.from(signature);
  return {
    deadline: deadline ?? 0n,
    v: split.v,
    r: split.r,
    s: split.s,
  };
}
