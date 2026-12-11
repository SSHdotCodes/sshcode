import {
  createClientTrustStore,
  ClientTrustError,
  type ClientTrustStorage,
} from "@t3tools/shared/e2e/client/trustStore";

const DATABASE = "t3code-e2e";
const ITEMS = "items";

interface BrowserTrustStorage {
  readonly indexedDB: Pick<IDBFactory, "open">;
  readonly locks: {
    request<A>(name: string, run: () => Promise<A>): Promise<A>;
  };
  readonly openChannel: (
    name: string,
  ) => Pick<BroadcastChannel, "postMessage" | "addEventListener" | "removeEventListener" | "close">;
}

function browserStorage(): BrowserTrustStorage {
  if (!globalThis.indexedDB || !globalThis.navigator?.locks || !globalThis.BroadcastChannel) {
    throw new ClientTrustError("unavailable");
  }
  return {
    indexedDB: globalThis.indexedDB,
    locks: globalThis.navigator.locks,
    openChannel: (name) => new BroadcastChannel(name),
  };
}

/** Call from the browser or Electron renderer. Each instance owns its channel and DB connection. */
export function createBrowserTrustStore(platform: BrowserTrustStorage = browserStorage()) {
  const channel = platform.openChannel(DATABASE);
  let handle: Promise<IDBDatabase> | undefined;
  let closed = false;

  function open() {
    if (closed) throw new ClientTrustError("unavailable");
    if (handle) return handle;
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      const request = platform.indexedDB.open(DATABASE, 1);
      let abandoned = false;
      function fail() {
        abandoned = true;
        reject(new ClientTrustError("unavailable"));
      }
      request.addEventListener("error", fail, { once: true });
      request.addEventListener("blocked", fail, { once: true });
      request.addEventListener(
        "upgradeneeded",
        () => {
          if (abandoned || closed) request.transaction?.abort();
          else request.result.createObjectStore(ITEMS);
        },
        { once: true },
      );
      request.addEventListener(
        "success",
        () => {
          const db = request.result;
          if (abandoned || closed) {
            db.close();
            fail();
            return;
          }
          function release() {
            db.close();
            if (handle === pending) handle = undefined;
          }
          db.addEventListener("versionchange", release, { once: true });
          db.addEventListener("close", release, { once: true });
          resolve(db);
        },
        { once: true },
      );
    });
    handle = pending;
    void pending.catch(() => {
      if (handle === pending) handle = undefined;
    });
    return pending;
  }

  const transact: ClientTrustStorage["transact"] = (keys, mode, decide) => {
    async function run() {
      const pending = open();
      const db = await pending;
      if (closed) throw new ClientTrustError("unavailable");
      let tx: IDBTransaction;
      try {
        tx = db.transaction(ITEMS, mode);
      } catch (error) {
        if (handle === pending) handle = undefined;
        db.close();
        throw error;
      }
      return new Promise<ReturnType<typeof decide>>((resolve, reject) => {
        const store = tx.objectStore(ITEMS);
        const values = new Map<string, unknown>();
        let left = keys.length;
        let result: ReturnType<typeof decide>;
        let failure: unknown;
        function clearReads() {
          for (const item of values.values()) {
            if (item instanceof Uint8Array) item.fill(0);
          }
          values.clear();
        }
        tx.addEventListener(
          "abort",
          () => {
            clearReads();
            reject(failure ?? new ClientTrustError("unavailable"));
          },
          { once: true },
        );
        tx.addEventListener("complete", () => resolve(result), { once: true });
        for (const key of keys) {
          const req = store.get(key);
          req.addEventListener(
            "success",
            () => {
              const value: unknown = req.result;
              values.set(key, value);
              if (--left !== 0) return;
              try {
                result = decide({
                  get: (id) => values.get(id),
                  set: (id, item) => {
                    store.put(item, id);
                  },
                  delete: (id) => {
                    store.delete(id);
                  },
                });
              } catch (error) {
                failure = error;
                try {
                  tx.abort();
                } catch {
                  reject(error);
                }
              } finally {
                clearReads();
              }
            },
            { once: true },
          );
        }
      });
    }
    return mode === "readwrite" ? platform.locks.request(DATABASE, run) : run();
  };

  const store = createClientTrustStore({
    keyFormat: "bytes",
    transact,
    announcePinChange: (environmentId) => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel already targets this origin.
      if (!closed) channel.postMessage({ environmentId });
    },
    watchPin(environmentId, onChange) {
      const listener = (event: MessageEvent<unknown>) => {
        const data = event.data;
        if (
          typeof data === "object" &&
          data &&
          "environmentId" in data &&
          data.environmentId === environmentId
        ) {
          onChange();
        }
      };
      channel.addEventListener("message", listener);
      return () => channel.removeEventListener("message", listener);
    },
  });

  return {
    ...store,
    close() {
      if (closed) return;
      closed = true;
      channel.close();
      void handle?.then(
        (db) => db.close(),
        () => {},
      );
    },
  };
}

/**
 * The key store of a browser that cannot keep keys (no IndexedDB, Web Locks or BroadcastChannel:
 * every plain-http LAN page, some private windows). It holds nothing: reads find nothing, so
 * direct routes connect as they always have, and anything that would store a key fails. Pair
 * it with no primitives, so T3 Connect, which needs both, is refused with a reason.
 */
export function createUnavailableTrustStore() {
  const nothing = {
    get: () => undefined,
    set: () => {
      throw new ClientTrustError("unavailable");
    },
    delete: () => {
      throw new ClientTrustError("unavailable");
    },
  };
  return {
    ...createClientTrustStore({
      keyFormat: "bytes",
      transact: async (_keys, mode, operation) => {
        if (mode === "readwrite") throw new ClientTrustError("unavailable");
        return operation(nothing);
      },
      announcePinChange: () => {},
      watchPin: () => () => {},
    }),
    close() {},
  };
}
