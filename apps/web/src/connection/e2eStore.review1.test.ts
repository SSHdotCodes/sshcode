import { describe, expect, it } from "vite-plus/test";
import { createBrowserTrustStore } from "@t3tools/client-runtime/e2e/browserStore";

describe("review 1 reproductions: IndexedDB browserTrustStore", () => {
  it("recovers when the browser silently closes IDBDatabase without firing a close event", async () => {
    const items = new Map<string, unknown>();
    let openCount = 0;
    let firstDbDead = false;

    const platform: Parameters<typeof createBrowserTrustStore>[0] = {
      indexedDB: {
        open() {
          const generation = ++openCount;
          const db = Object.assign(new EventTarget(), {
            close() {},
            createObjectStore() {},
            transaction(_name: string, _mode?: IDBTransactionMode) {
              if (generation === 1 && firstDbDead) {
                throw new DOMException(
                  "The database connection is closing.",
                  "InvalidStateError",
                );
              }
              const tx = new EventTarget();
              const store = {
                get(key: string) {
                  const req = Object.assign(new EventTarget(), { result: undefined as unknown });
                  queueMicrotask(() => {
                    req.result = structuredClone(items.get(key));
                    req.dispatchEvent(new Event("success"));
                  });
                  return req;
                },
                put() {},
                delete() {},
              };
              queueMicrotask(() =>
                queueMicrotask(() => {
                  tx.dispatchEvent(new Event("complete"));
                }),
              );
              return Object.assign(tx, { objectStore: () => store, abort() {} });
            },
          });
          const req = Object.assign(new EventTarget(), { result: db });
          queueMicrotask(() => {
            if (generation === 1) req.dispatchEvent(new Event("upgradeneeded"));
            req.dispatchEvent(new Event("success"));
          });
          return req as unknown as IDBOpenDBRequest;
        },
      },
      locks: { request: (_name, fn) => fn() },
      openChannel: (name) => new BroadcastChannel(name),
    };

    const store = createBrowserTrustStore(platform);
    try {
      await expect(store.readDeviceKey()).resolves.toBeUndefined();
      // Browser silently closes the first IDBDatabase (no "close" event).
      firstDbDead = true;
      await expect(store.readDeviceKey()).rejects.toMatchObject({ reason: "unavailable" });
      // Next call should reopen a fresh connection instead of staying wedged forever.
      await expect(store.readDeviceKey()).resolves.toBeUndefined();
      expect(openCount).toBe(2);
    } finally {
      store.close();
    }
  });

  it("does not hang if tx.abort() throws synchronously after decide fails", async () => {
    const platform: Parameters<typeof createBrowserTrustStore>[0] = {
      indexedDB: {
        open() {
          const db = Object.assign(new EventTarget(), {
            close() {},
            createObjectStore() {},
            transaction() {
              const tx = new EventTarget();
              const store = {
                get() {
                  const req = Object.assign(new EventTarget(), { result: "corrupt-key" as unknown });
                  queueMicrotask(() => {
                    req.dispatchEvent(new Event("success"));
                  });
                  return req;
                },
                put() {},
                delete() {},
              };
              return Object.assign(tx, {
                objectStore: () => store,
                abort() {
                  throw new DOMException("Transaction is already finishing", "InvalidStateError");
                },
              });
            },
          });
          const req = Object.assign(new EventTarget(), { result: db });
          queueMicrotask(() => {
            req.dispatchEvent(new Event("upgradeneeded"));
            req.dispatchEvent(new Event("success"));
          });
          return req as unknown as IDBOpenDBRequest;
        },
      },
      locks: { request: (_name, fn) => fn() },
      openChannel: (name) => new BroadcastChannel(name),
    };

    const store = createBrowserTrustStore(platform);
    try {
      const outcome = await Promise.race([
        store.readDeviceKey().then(
          () => "resolved",
          (error: unknown) => `rejected:${(error as { reason?: string })?.reason}`,
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 50)),
      ]);
      expect(outcome).toBe("rejected:corrupt");
    } finally {
      store.close();
    }
  });
});
