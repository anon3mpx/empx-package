import { discoveryStateKey, type WalletDiscoveryStore } from "./store.js";
import { normalizeDiscoveryState } from "./state.js";
import type { WalletDiscoveryState } from "./types.js";

interface FileShape {
  version: 1;
  entries: Record<string, WalletDiscoveryState>;
}

function emptyFile(): FileShape {
  return { version: 1, entries: {} };
}

let tempCounter = 0;

/** Node-only JSON file store. Uses lazy `node:fs/promises` + `node:path`
 *  imports so importing `empx-swap-sdk/positions/sqd` stays browser-safe.
 *  Concurrent get/set calls are serialized so `getWalletPositionsAcrossChains()`
 *  cannot clobber sibling chain keys. */
export function createJsonFileDiscoveryStore(filePath: string): WalletDiscoveryStore {
  let queue = Promise.resolve();
  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = queue.then(work, work);
    queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async function readStore(): Promise<FileShape> {
    const { readFile } = await import("node:fs/promises");
    try {
      const parsed = JSON.parse(await readFile(filePath, "utf8")) as Partial<FileShape>;
      if (parsed.version !== 1 || typeof parsed.entries !== "object" || parsed.entries === null) {
        throw new Error("unsupported discovery store format");
      }
      return { version: 1, entries: parsed.entries };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyFile();
      throw error;
    }
  }

  async function writeStore(store: FileShape): Promise<void> {
    const [{ mkdir, rename, writeFile }, { dirname, join }] = await Promise.all([
      import("node:fs/promises"),
      import("node:path"),
    ]);
    await mkdir(dirname(filePath), { recursive: true });
    const suffix = `${Date.now()}-${process.pid}-${++tempCounter}-${Math.random().toString(36).slice(2, 8)}`;
    const tempPath = join(dirname(filePath), `.${suffix}.tmp`);
    await writeFile(tempPath, `${JSON.stringify(store, null, 2)}\n`, "utf8");
    await rename(tempPath, filePath);
  }

  return {
    get(chainId, walletAddress) {
      return enqueue(async () => {
        const store = await readStore();
        const stored = store.entries[discoveryStateKey(chainId, walletAddress)];
        return stored === undefined ? undefined : normalizeDiscoveryState(stored);
      });
    },
    set(chainId, walletAddress, state) {
      return enqueue(async () => {
        const store = await readStore();
        store.entries[discoveryStateKey(chainId, walletAddress)] = normalizeDiscoveryState(state);
        await writeStore(store);
      });
    },
  };
}
