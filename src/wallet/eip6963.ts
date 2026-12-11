// ─── EIP-6963 — Multi Injected Provider Discovery ──────────────────────────────
// Zero eager runtime dependency on ethers: BrowserProvider is loaded lazily only
// when connecting a signer, keeping discovery cold-start near ~1ms.

import type { Eip1193Provider } from "ethers";
import type { WalletInfo } from "../types.js";

export interface Eip6963ProviderInfo {
  uuid: string;
  name: string;
  icon: string;
  rdns: string;
}

export interface Eip6963ProviderDetail {
  info: Eip6963ProviderInfo;
  provider: Eip1193Provider;
}

export const KNOWN_WALLET_RDNS = {
  METAMASK: "io.metamask",
  RABBY: "io.rabby",
  COINBASE: "com.coinbase.wallet",
  BRAVE: "com.brave.wallet",
  FRAME: "sh.frame",
  TRUST: "com.trustwallet.app",
  OKX: "com.okex.wallet",
  ZERION: "io.zerion.wallet",
} as const;

interface AnnounceEvent extends Event {
  detail: Eip6963ProviderDetail;
}

export function discoverInjectedProviders(timeoutMs = 300): Promise<Eip6963ProviderDetail[]> {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return Promise.resolve([]);
  }

  return new Promise((resolve) => {
    const byRdns = new Map<string, Eip6963ProviderDetail>();

    const onAnnounce = (event: Event) => {
      const detail = (event as AnnounceEvent).detail;
      if (detail?.info?.rdns && detail.provider) {
        byRdns.set(detail.info.rdns, detail);
      }
    };

    window.addEventListener("eip6963:announceProvider", onAnnounce as EventListener);
    window.dispatchEvent(new Event("eip6963:requestProvider"));

    setTimeout(() => {
      window.removeEventListener("eip6963:announceProvider", onAnnounce as EventListener);
      resolve([...byRdns.values()]);
    }, timeoutMs);
  });
}

function discoverProviderByRdns(
  rdns: string,
  timeoutMs = 300,
): Promise<{ match: Eip6963ProviderDetail | null; all: Eip6963ProviderDetail[] }> {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return Promise.resolve({ match: null, all: [] });
  }

  return new Promise((resolve) => {
    const byRdns = new Map<string, Eip6963ProviderDetail>();
    let settled = false;
    let earlyScheduled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener("eip6963:announceProvider", onAnnounce as EventListener);
      resolve({ match: byRdns.get(rdns) ?? null, all: [...byRdns.values()] });
    };

    const onAnnounce = (event: Event) => {
      const detail = (event as AnnounceEvent).detail;
      if (detail?.info?.rdns && detail.provider) {
        byRdns.set(detail.info.rdns, detail);
        // Resolve on the next microtask once target RDNS announces so synchronous
        // replacement announcements still apply without waiting the full timeoutMs.
        if (detail.info.rdns === rdns && !earlyScheduled) {
          earlyScheduled = true;
          queueMicrotask(finish);
        }
      }
    };

    const timer = setTimeout(finish, timeoutMs);
    window.addEventListener("eip6963:announceProvider", onAnnounce as EventListener);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
  });
}

export async function getInjectedProviderByRdns(
  rdns: string,
  timeoutMs = 300,
): Promise<Eip6963ProviderDetail | null> {
  const { match } = await discoverProviderByRdns(rdns, timeoutMs);
  return match;
}

async function connectDiscoveredProvider(
  detail: Eip6963ProviderDetail,
): Promise<WalletInfo & { walletRdns: string; walletName: string }> {
  const { BrowserProvider } = await import("ethers");
  const browserProvider = new BrowserProvider(detail.provider);
  await browserProvider.send("eth_requestAccounts", []);
  const signer = await browserProvider.getSigner();
  return {
    type: "injected",
    address: await signer.getAddress(),
    isAgentWallet: false,
    isHumanWallet: true,
    signer: signer as unknown as WalletInfo["signer"],
    provider: browserProvider as unknown as WalletInfo["provider"],
    walletRdns: detail.info.rdns,
    walletName: detail.info.name,
  };
}

export async function connectViaEip6963(
  rdns?: string,
  timeoutMs = 300,
): Promise<WalletInfo & { walletRdns: string; walletName: string }> {
  if (rdns) {
    const { match, all } = await discoverProviderByRdns(rdns, timeoutMs);
    if (all.length === 0) {
      throw new Error("No EIP-6963 wallet discovered. Ensure an injected wallet is installed.");
    }
    if (!match) {
      const available = all.map((c) => c.info.rdns).join(", ") || "(none)";
      throw new Error(`Wallet "${rdns}" not found via EIP-6963. Available: ${available}`);
    }
    return connectDiscoveredProvider(match);
  }

  const found = await discoverInjectedProviders(timeoutMs);
  if (found.length === 0) {
    throw new Error("No EIP-6963 wallet discovered. Ensure an injected wallet is installed.");
  }
  return connectDiscoveredProvider(found[0]);
}
