import { describe, expect, it } from "@effect/vitest";
import { RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import { createBrowserTrustStore } from "@t3tools/client-runtime/e2e/browserStore";
import {
  ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  removeConnectionFromCatalog,
} from "@t3tools/client-runtime/platform";
import { setManagedRelaySession } from "@t3tools/client-runtime/relay";
import { EnvironmentId } from "@t3tools/contracts";
import { DEVICE_KEY_ITEM, PIN_ITEM_PREFIX } from "@t3tools/shared/e2e/client/trustStore";
import { generateKeyPair } from "@t3tools/shared/e2e/primitives";
import { webCryptoNoisePrimitives } from "@t3tools/shared/e2e/webCrypto";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import { AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import { makeCatalogStore } from "./storage.ts";

const environmentId = "fake-mac";
const pinName = PIN_ITEM_PREFIX + environmentId;
const web = webCryptoNoisePrimitives();
const makeKey = () => generateKeyPair(web);
const pin = (n: number) => ({
  v: 1 as const,
  publicKey: new Uint8Array(32).fill(n),
  enrolledAt: "2026-01-01T00:00:00.000Z",
  deviceId: `fake-device-${n}`,
});

function browser() {
  const databases = new Map<string, Map<string, unknown>>();
  const opened: Array<string> = [];
  const modes: Array<IDBTransactionMode | undefined> = [];
  const lockNames: Array<string> = [];
  let lock = Promise.resolve();
  let abortNextWrite = false;
  const platform: Parameters<typeof createBrowserTrustStore>[0] = {
    indexedDB: {
      open(name: string) {
        opened.push(name);
        const first = !databases.has(name);
        const items = databases.get(name) ?? new Map();
        databases.set(name, items);
        const db = Object.assign(new EventTarget(), {
          close() {},
          createObjectStore(name: string) {
            expect(name).toBe("items");
          },
          transaction(name: string, mode?: IDBTransactionMode) {
            expect(name).toBe("items");
            modes.push(mode);
            const tx = new EventTarget();
            let aborted = false;
            let active = true;
            const writes = new Map<string, unknown>();
            const store = {
              get(key: string) {
                const request = Object.assign(new EventTarget(), { result: undefined as unknown });
                queueMicrotask(() => {
                  request.result = structuredClone(items.get(key));
                  active = true;
                  request.dispatchEvent(new Event("success"));
                  active = false;
                });
                return request;
              },
              put(value: unknown, key: string) {
                if (!active || mode !== "readwrite") throw new Error("Inactive transaction");
                writes.set(key, structuredClone(value));
              },
              delete(key: string) {
                if (!active || mode !== "readwrite") throw new Error("Inactive transaction");
                writes.set(key, undefined);
              },
            };
            queueMicrotask(() =>
              queueMicrotask(() => {
                if (aborted || (writes.size > 0 && abortNextWrite)) {
                  abortNextWrite = false;
                  tx.dispatchEvent(new Event("abort"));
                  return;
                }
                for (const [key, value] of writes) {
                  if (value === undefined) items.delete(key);
                  else items.set(key, value);
                }
                tx.dispatchEvent(new Event("complete"));
              }),
            );
            return Object.assign(tx, {
              objectStore: () => store,
              abort() {
                aborted = true;
              },
            });
          },
        });
        const request = Object.assign(new EventTarget(), { result: db });
        queueMicrotask(() => {
          if (first) request.dispatchEvent(new Event("upgradeneeded"));
          request.dispatchEvent(new Event("success"));
        });
        return request as unknown as IDBOpenDBRequest;
      },
    },
    locks: {
      request<A>(name: string, operation: () => Promise<A>) {
        lockNames.push(name);
        const result = lock.then(operation);
        lock = result.then(
          () => {},
          () => {},
        );
        return result;
      },
    },
    openChannel: (name) => new BroadcastChannel(name),
  };

  return {
    create: () => createBrowserTrustStore(platform),
    opened,
    modes,
    lockNames,
    databases,
    items: () => databases.get("t3code-e2e")!,
    abortWrite() {
      abortNextWrite = true;
    },
  };
}

describe("IndexedDB client trust", () => {
  it("has one installation key under competing tab initializations and rejects stale replacement", async () => {
    const platform = browser();
    const a = platform.create();
    const b = platform.create();
    try {
      const generate = vi.fn(makeKey);
      const [left, right] = await Promise.all([
        a.prepareEnrollment(environmentId, generate),
        b.prepareEnrollment(environmentId, generate),
      ]);
      expect(generate).toHaveBeenCalledOnce();
      expect(web.equal(left.key.publicKey, right.key.publicKey)).toBe(true);
      left.key.privateKey.fill(0);
      right.key.privateKey.fill(0);
      await left.commit(pin(1));
      await expect(right.commit(pin(2))).rejects.toMatchObject({ reason: "changed" });
      const stale = await b.prepareEnrollment(environmentId, generate);
      const current = await a.prepareEnrollment(environmentId, generate);
      await current.commit(pin(3));
      await expect(stale.commit(pin(1))).rejects.toMatchObject({ reason: "changed" });
      await b.removePin(environmentId, pin(1));
      expect((await b.readPin(environmentId))?.deviceId).toBe(pin(3).deviceId);
      stale.key.privateKey.fill(0);
      current.key.privateKey.fill(0);
      expect(platform.lockNames).toEqual(Array.from({ length: 9 }, () => "t3code-e2e"));
      expect(platform.modes.filter((mode) => mode === "readwrite")).toHaveLength(9);
      expect(platform.items().get(DEVICE_KEY_ITEM) instanceof Uint8Array).toBe(true);
    } finally {
      a.close();
      b.close();
    }
  });

  it("broadcasts a committed deletion to the other tab so it closes and rereads the pin", async () => {
    const platform = browser();
    const a = platform.create();
    const b = platform.create();
    try {
      const staged = await a.prepareEnrollment(environmentId, makeKey);
      await staged.commit(pin(1));
      staged.key.privateKey.fill(0);
      // A fresh tab starts with the current committed pin.
      const viewer = platform.create();
      try {
        expect((await viewer.readPin(environmentId))?.deviceId).toBe(pin(1).deviceId);
        const closeSession = vi.fn();
        let unwatch = () => {};
        const invalidated = new Promise<void>((resolve) => {
          unwatch = viewer.watchPin(environmentId, () => {
            closeSession();
            resolve();
          });
        });
        await b.removePin(environmentId);
        await invalidated;
        unwatch();
        expect(closeSession).toHaveBeenCalledOnce();
        await expect(viewer.readPin(environmentId)).resolves.toBeUndefined();
      } finally {
        viewer.close();
      }
    } finally {
      a.close();
      b.close();
    }
  });

  it("blocks on corrupt reads, leaves failed writes intact, and repairs only at enrollment commit", async () => {
    const platform = browser();
    const tab = platform.create();
    try {
      await tab.readDeviceKey();
      platform.items().set(DEVICE_KEY_ITEM, "broken-key");
      platform.items().set(pinName, "broken-pin");
      await expect(tab.readDeviceKey()).rejects.toMatchObject({ reason: "corrupt" });
      await expect(tab.readPin(environmentId)).rejects.toMatchObject({ reason: "corrupt" });
      const staged = await tab.prepareEnrollment(environmentId, makeKey);
      expect(platform.items().get(DEVICE_KEY_ITEM) === "broken-key").toBe(true);
      expect(platform.items().get(pinName) === "broken-pin").toBe(true);
      platform.abortWrite();
      await expect(staged.commit(pin(4))).rejects.toMatchObject({ reason: "unavailable" });
      expect(platform.items().get(DEVICE_KEY_ITEM) === "broken-key").toBe(true);
      expect(platform.items().get(pinName) === "broken-pin").toBe(true);
      await staged.commit(pin(4));
      const recovered = await tab.readDeviceKey();
      expect(web.equal(staged.key.publicKey, recovered!.publicKey)).toBe(true);
      expect((await tab.readPin(environmentId))?.deviceId).toBe(pin(4).deviceId);
      staged.key.privateKey.fill(0);
      recovered?.privateKey.fill(0);
    } finally {
      tab.close();
    }
  });

  it.effect("keeps key and pin through real account and catalog operations", () =>
    Effect.gen(function* () {
      const platform = browser();
      const tab = platform.create();
      const session = AtomRegistry.make();
      try {
        const staged = yield* Effect.promise(() => tab.prepareEnrollment(environmentId, makeKey));
        yield* Effect.promise(() => staged.commit(pin(1)));
        const catalog = new Map<string, string>();
        platform.databases.set("t3code:connection-runtime", catalog);
        const id = EnvironmentId.make(environmentId);
        const withTarget = {
          ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
          targets: [new RelayConnectionTarget({ environmentId: id, label: "fixture" })],
        };
        const encode = Schema.encodeEffect(Schema.fromJsonString(ConnectionCatalogDocument));
        catalog.set("document", yield* encode(withTarget));
        const backend = {
          read: Effect.sync(() => catalog.get("document") ?? null),
          write: (raw: string) =>
            Effect.sync(() => {
              catalog.set("document", raw);
            }),
        };
        const assertTrust = Effect.gen(function* () {
          const key = yield* Effect.promise(tab.readDeviceKey);
          expect(web.equal(staged.key.publicKey, key!.publicKey)).toBe(true);
          key?.privateKey.fill(0);
          const trusted = yield* Effect.promise(() => tab.readPin(environmentId));
          expect(trusted?.deviceId).toBe(pin(1).deviceId);
        });
        const account = (accountId: string) => ({ accountId, readClerkToken: async () => null });
        setManagedRelaySession(session, account("account-one"));
        setManagedRelaySession(session, null);
        yield* assertTrust;
        setManagedRelaySession(session, account("account-one"));
        setManagedRelaySession(session, account("account-two"));
        yield* assertTrust;

        const connected = yield* makeCatalogStore(backend);
        expect((yield* connected.read).targets).toHaveLength(1);
        yield* connected.update((document) => removeConnectionFromCatalog(document, id));
        expect((yield* connected.read).targets).toHaveLength(0);
        yield* assertTrust;

        catalog.set("document", "{broken");
        const repaired = yield* makeCatalogStore(backend);
        expect(yield* repaired.read).toEqual(EMPTY_CONNECTION_CATALOG_DOCUMENT);
        expect(catalog.get("document")).toBe(yield* encode(EMPTY_CONNECTION_CATALOG_DOCUMENT));
        yield* assertTrust;
        expect(platform.opened).toEqual(["t3code-e2e"]);
        staged.key.privateKey.fill(0);
      } finally {
        session.dispose();
        tab.close();
      }
    }).pipe(Effect.provide(Logger.layer([]))),
  );

  it("stores t3code.e2e.plain.<id> in IndexedDB, deletes it atomically on pin commit, and refuses writing while pinned (E17)", async () => {
    const platform = browser();
    const tab = platform.create();
    try {
      await tab.setPlaintextChoice(environmentId, {
        v: 1,
        hostPort: "192.168.1.20:3773",
        chosenAt: "2026-11-29T00:00:00.000Z",
      });
      const db = platform.databases.get("t3code-e2e")!;
      expect(db.has(`t3code.e2e.plain.${environmentId}`)).toBe(true);
      expect((await tab.readPlaintextChoice(environmentId))?.hostPort).toBe("192.168.1.20:3773");

      const staged = await tab.prepareEnrollment(environmentId, makeKey);
      try {
        await staged.commit(pin(2));
      } finally {
        staged.key.privateKey.fill(0);
      }
      expect(db.has(`t3code.e2e.plain.${environmentId}`)).toBe(false);
      expect(await tab.readPlaintextChoice(environmentId)).toBeUndefined();
      await expect(
        tab.setPlaintextChoice(environmentId, {
          v: 1,
          hostPort: "192.168.1.20:3773",
          chosenAt: "2026-11-29T00:01:00.000Z",
        }),
      ).rejects.toThrow();
    } finally {
      tab.close();
    }
  });
});
