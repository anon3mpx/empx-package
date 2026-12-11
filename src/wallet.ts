// ─── Wallet Module ────────────────────────────────────────────────────────────
// Flexible wallet connectivity for AI agents and human users.

import {
  BrowserProvider,
  HDNodeWallet,
  JsonRpcProvider,
  Wallet,
  ZeroAddress,
  formatEther,
  type Eip1193Provider,
  type Provider,
  type Signer,
} from "ethers";
import { connectViaEip6963, KNOWN_WALLET_RDNS } from "./wallet/eip6963.js";
import type {
  WalletInfo, WalletType,
  BurnerWalletOptions, PrivateKeyWalletOptions, MnemonicWalletOptions,
} from "./types.js";

export type { WalletInfo, WalletType, BurnerWalletOptions, PrivateKeyWalletOptions, MnemonicWalletOptions };

const DEFAULT_RPC = "https://arb1.arbitrum.io/rpc";
const DEFAULT_DERIVATION_PATH = "m/44'/60'/0'/0/0";

function isUserRejection(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as Record<string, unknown>;
  if (rec.code === 4001 || rec.code === "ACTION_REJECTED") return true;
  const info = rec.info as Record<string, unknown> | undefined;
  const infoErr = info?.error as Record<string, unknown> | undefined;
  return infoErr?.code === 4001;
}

async function connectEip1193(
  eip1193Provider: Eip1193Provider,
  type: WalletType,
): Promise<WalletInfo> {
  const browserProvider = new BrowserProvider(eip1193Provider);
  await browserProvider.send("eth_requestAccounts", []);
  const signer = await browserProvider.getSigner();
  return {
    type,
    address: await signer.getAddress(),
    isAgentWallet: false,
    isHumanWallet: true,
    signer,
    provider: browserProvider,
  };
}

// ─── Agent Wallets ────────────────────────────────────────────────────────────

export function createBurnerWallet(options: BurnerWalletOptions = {}): WalletInfo {
  const provider: Provider = new JsonRpcProvider(options.rpcUrl ?? DEFAULT_RPC);
  const rawWallet: HDNodeWallet = options.mnemonic
    ? HDNodeWallet.fromPhrase(options.mnemonic, undefined, options.derivationPath ?? DEFAULT_DERIVATION_PATH)
    : (Wallet.createRandom() as HDNodeWallet);
  const signer = rawWallet.connect(provider);

  return {
    type: "burner",
    address: rawWallet.address,
    isAgentWallet: true,
    isHumanWallet: false,
    mnemonic: rawWallet.mnemonic?.phrase,
    privateKey: rawWallet.privateKey,
    signer,
    provider,
  };
}

export function fromPrivateKey(options: PrivateKeyWalletOptions): WalletInfo {
  const provider: Provider = new JsonRpcProvider(options.rpcUrl ?? DEFAULT_RPC);
  const signer = new Wallet(options.privateKey, provider);
  return {
    type: "privateKey",
    address: signer.address,
    isAgentWallet: true,
    isHumanWallet: false,
    signer,
    provider,
  };
}

export function fromMnemonic(options: MnemonicWalletOptions): WalletInfo {
  const provider: Provider = new JsonRpcProvider(options.rpcUrl ?? DEFAULT_RPC);
  const hdWallet = HDNodeWallet.fromPhrase(
    options.mnemonic,
    undefined,
    options.derivationPath ?? DEFAULT_DERIVATION_PATH,
  );
  const signer = hdWallet.connect(provider);
  return {
    type: "mnemonic",
    address: hdWallet.address,
    isAgentWallet: true,
    isHumanWallet: false,
    mnemonic: options.mnemonic,
    signer,
    provider,
  };
}

// ─── Browser / Human Wallets ──────────────────────────────────────────────────

export async function connectMetaMask(): Promise<WalletInfo> {
  try {
    const discovered = await connectViaEip6963(KNOWN_WALLET_RDNS.METAMASK);
    return { ...discovered, type: "metamask" };
  } catch (err) {
    if (isUserRejection(err)) throw err;
    const win = globalThis as { ethereum?: Eip1193Provider };
    if (!win?.ethereum) {
      throw new Error("MetaMask not found. Ensure you are in a browser with MetaMask installed.");
    }
    return connectEip1193(win.ethereum, "metamask");
  }
}

export async function connectRabby(): Promise<WalletInfo> {
  try {
    const discovered = await connectViaEip6963(KNOWN_WALLET_RDNS.RABBY);
    return { ...discovered, type: "rabby" };
  } catch (err) {
    if (isUserRejection(err)) throw err;
    const win = globalThis as { ethereum?: Eip1193Provider & { isRabby?: boolean } };
    if (!win?.ethereum) {
      throw new Error("Rabby Wallet not found. Ensure you are in a browser with Rabby installed.");
    }
    return connectEip1193(win.ethereum, "rabby");
  }
}

export async function connectInjected(eip1193Provider: Eip1193Provider): Promise<WalletInfo> {
  return connectEip1193(eip1193Provider, "injected");
}

export async function connectPrivy(privyWallet: {
  address: string;
  getEthereumProvider(): Promise<Eip1193Provider>;
}): Promise<WalletInfo> {
  const eip1193 = await privyWallet.getEthereumProvider();
  const browserProvider = new BrowserProvider(eip1193);
  const signer = await browserProvider.getSigner(privyWallet.address);
  return {
    type: "privy",
    address: privyWallet.address,
    isAgentWallet: false,
    isHumanWallet: true,
    signer,
    provider: browserProvider,
  };
}

export function connectWagmi(signer: Signer, address: string, rpcUrl?: string): WalletInfo {
  const provider: Provider = rpcUrl
    ? new JsonRpcProvider(rpcUrl)
    : (signer.provider ?? new JsonRpcProvider(DEFAULT_RPC));
  return {
    type: "wagmi",
    address,
    isAgentWallet: false,
    isHumanWallet: true,
    signer,
    provider,
  };
}

export function readOnly(rpcUrl: string): WalletInfo {
  const provider = new JsonRpcProvider(rpcUrl);
  return {
    type: "readonly",
    address: ZeroAddress,
    isAgentWallet: false,
    isHumanWallet: false,
    signer: null,
    provider,
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function describeWallet(wallet: WalletInfo): string {
  return JSON.stringify({
    type: wallet.type,
    address: wallet.address,
    isAgentWallet: wallet.isAgentWallet,
    isHumanWallet: wallet.isHumanWallet,
  });
}

export async function getNativeBalance(
  addressOrWallet: string | WalletInfo,
  provider: Provider,
): Promise<{ raw: bigint; formatted: string }> {
  const address = typeof addressOrWallet === "string" ? addressOrWallet : addressOrWallet.address;
  const raw = await provider.getBalance(address);
  return { raw, formatted: formatEther(raw) };
}
