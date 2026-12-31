import { describe, expect, it } from "@effect/vitest";
import { DEVICE_KEY_ITEM, PIN_ITEM_PREFIX } from "@t3tools/shared/e2e/client/trustStore";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import { generateKeyPair } from "@t3tools/shared/e2e/primitives";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import type * as SecureStore from "expo-secure-store";
import { vi } from "vite-plus/test";

import {
  CONNECTION_CATALOG_KEY,
  LEGACY_CONNECTIONS_KEY,
  make as makeCatalogStore,
} from "../connection/catalog-store";
import { managedRelayAccessTokenStore } from "../features/cloud/managedRelayTokenStore";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage";
import { phoneTrustStore } from "./nativeSecureStore.ts";
import { createPhoneTrustStore } from "./secureStore.ts";

const active = vi.hoisted(() => ({
  bridge: undefined as Parameters<typeof createPhoneTrustStore>[0] | undefined,
}));
vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 4,
  getItemAsync: (...args: Parameters<typeof SecureStore.getItemAsync>) =>
    active.bridge!.getItemAsync(...args),
  setItemAsync: (...args: Parameters<typeof SecureStore.setItemAsync>) =>
    active.bridge!.setItemAsync(...args),
  deleteItemAsync: (...args: Parameters<typeof SecureStore.deleteItemAsync>) =>
    active.bridge!.deleteItemAsync(...args),
}));

function fakeSecureStore() {
  const items = new Map<string, string>();
  let locked = false;
  let rejectedWrite: string | undefined;
  function ensureKey(key: string) {
    if (!/^[\w.-]+$/.test(key)) throw new Error("Invalid SecureStore key");
  }
  const native = {
    AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 4,
    getItemAsync: vi.fn(async (key: string, _options?: SecureStore.SecureStoreOptions) => {
      ensureKey(key);
      if (locked) throw new Error("Protected data unavailable");
      return items.get(key) ?? null;
    }),
    setItemAsync: vi.fn(
      async (key: string, value: string, _options?: SecureStore.SecureStoreOptions) => {
        ensureKey(key);
        if (locked) throw new Error("Protected data unavailable");
        if (rejectedWrite === key) {
          rejectedWrite = undefined;
          throw new Error("Fixture write failed");
        }
        items.set(key, value);
      },
    ),
    deleteItemAsync: vi.fn(async (key: string, _options?: SecureStore.SecureStoreOptions) => {
      ensureKey(key);
      items.delete(key);
    }),
  } satisfies Parameters<typeof createPhoneTrustStore>[0];
  return {
    items,
    native,
    store: createPhoneTrustStore(native),
    lock: (value: boolean) => {
      locked = value;
    },
    failWrite: (key: string) => {
      rejectedWrite = key;
    },
  };
}

const macKey = new Uint8Array(32).fill(9);
const pin = {
  v: 1,
  publicKey: macKey,
  enrolledAt: "2026-01-01T00:00:00.000Z",
  deviceId: "fake-device",
} as const;
const makeKey = () => generateKeyPair(nodeNoisePrimitives);

describe("phone E2E storage", () => {
  it("uses this-device-only accessibility on every key and pin write, including repair", async () => {
    const { items, native, store } = fakeSecureStore();
    const first = await store.prepareEnrollment("fake-environment", makeKey);
    await first.commit(pin);
    first.key.privateKey.fill(0);

    items.set(DEVICE_KEY_ITEM, "damaged");
    await expect(store.readDeviceKey()).rejects.toMatchObject({ reason: "corrupt" });
    const repair = await store.prepareEnrollment("fake-environment", makeKey);
    expect(items.get(DEVICE_KEY_ITEM) === "damaged").toBe(true);
    await repair.commit(pin);
    repair.key.privateKey.fill(0);
    expect(native.setItemAsync.mock.calls.map(([key, , options]) => [key, options])).toEqual([
      [DEVICE_KEY_ITEM, { keychainAccessible: 4 }],
      [PIN_ITEM_PREFIX + "fake-environment", { keychainAccessible: 4 }],
      [DEVICE_KEY_ITEM, { keychainAccessible: 4 }],
      [PIN_ITEM_PREFIX + "fake-environment", { keychainAccessible: 4 }],
    ]);
  });

  it("treats a locked read as unavailable, never absent or a reason to generate a new key", async () => {
    const { store, native, lock } = fakeSecureStore();
    const original = await store.prepareEnrollment("fake-environment", makeKey);
    await original.commit(pin);
    lock(true);
    const generate = vi.fn(makeKey);
    await expect(store.readDeviceKey()).rejects.toMatchObject({ reason: "unavailable" });
    await expect(store.readPin("fake-environment")).rejects.toMatchObject({
      reason: "unavailable",
    });
    await expect(store.prepareEnrollment("fake-environment", generate)).rejects.toMatchObject({
      reason: "unavailable",
    });
    expect(generate).not.toHaveBeenCalled();
    expect(native.setItemAsync).toHaveBeenCalledTimes(2);
    lock(false);
    const recovered = await store.readDeviceKey();
    expect(nodeNoisePrimitives.equal(original.key.publicKey, recovered!.publicKey)).toBe(true);
    original.key.privateKey.fill(0);
    recovered?.privateKey.fill(0);
  });

  it("uses device-only access on reads and deletes, and guards authenticated removal", async () => {
    const { native, store } = fakeSecureStore();
    const environment = "fixture-env";
    const staged = await store.prepareEnrollment(environment, makeKey);
    await staged.commit(pin);
    staged.key.privateKey.fill(0);

    await store.removePin(environment, { ...pin, deviceId: "previous-device" });
    expect((await store.readPin(environment))?.deviceId).toBe(pin.deviceId);
    expect(native.deleteItemAsync).not.toHaveBeenCalled();
    await store.removePin(environment);
    await expect(store.readPin(environment)).resolves.toBeUndefined();
    expect(native.deleteItemAsync).toHaveBeenCalledExactlyOnceWith(PIN_ITEM_PREFIX + environment, {
      keychainAccessible: 4,
    });
    expect(
      native.getItemAsync.mock.calls.every(([, options]) => options?.keychainAccessible === 4),
    ).toBe(true);
    const device = await store.readDeviceKey();
    expect(nodeNoisePrimitives.equal(device!.publicKey, staged.key.publicKey)).toBe(true);
    device?.privateKey.fill(0);
  });

  it("escapes every non-SecureStore code unit without aliases", async () => {
    const { items, store } = fakeSecureStore();
    const ids = ["mac.03b1", "macα", "ma.c", "ma.002ec", "🐱", "\ud800", "\ufffd", "mac/a b"];
    for (const [index, id] of ids.entries()) {
      const staged = await store.prepareEnrollment(id, makeKey);
      try {
        await staged.commit({ ...pin, deviceId: `fixture-${index}` });
      } finally {
        staged.key.privateKey.fill(0);
      }
    }
    expect(items.size).toBe(ids.length + 1);
    for (const [index, id] of ids.entries()) {
      expect((await store.readPin(id))?.deviceId).toBe(`fixture-${index}`);
    }
    await store.removePin("macα");
    await expect(store.readPin("macα")).resolves.toBeUndefined();
    expect((await store.readPin("mac.03b1"))?.deviceId).toBe("fixture-0");
  });

  it("retries a corrupt-key repair when SecureStore wrote the key but failed the pin", async () => {
    const { store, items, native, failWrite } = fakeSecureStore();
    const environment = "fixture-env";
    const first = await store.prepareEnrollment(environment, makeKey);
    await first.commit(pin);
    first.key.privateKey.fill(0);
    items.set(DEVICE_KEY_ITEM, "broken");
    native.setItemAsync.mockClear();
    const staged = await store.prepareEnrollment(environment, makeKey);
    const newPin = { ...pin, deviceId: "replacement-device" };
    try {
      failWrite(PIN_ITEM_PREFIX + environment);
      await expect(staged.commit(newPin)).rejects.toMatchObject({ reason: "unavailable" });
      expect((await store.readPin(environment))?.deviceId).toBe(pin.deviceId);
      const repaired = await store.readDeviceKey();
      expect(nodeNoisePrimitives.equal(repaired!.publicKey, staged.key.publicKey)).toBe(true);
      repaired?.privateKey.fill(0);
      await staged.commit(newPin);
      expect((await store.readPin(environment))?.deviceId).toBe(newPin.deviceId);
      expect(
        native.setItemAsync.mock.calls.filter(([key]) => key === DEVICE_KEY_ITEM),
      ).toHaveLength(1);
    } finally {
      staged.key.privateKey.fill(0);
    }
  });

  it.each(["corrupt", "changed"] as const)(
    "refuses to persist a %s staged repair key",
    async (reason) => {
      const { items, native, store } = fakeSecureStore();
      items.set(DEVICE_KEY_ITEM, "broken");
      const staged = await store.prepareEnrollment("fixture-env", makeKey);
      try {
        if (reason === "corrupt") staged.key.privateKey.fill(0);
        else staged.key.privateKey[1] = staged.key.privateKey[1]! ^ 1;
        await expect(staged.commit(pin)).rejects.toMatchObject({ reason });
        expect(native.setItemAsync).not.toHaveBeenCalled();
        expect(items.get(DEVICE_KEY_ITEM) === "broken").toBe(true);
      } finally {
        staged.key.privateKey.fill(0);
      }
    },
  );

  it.effect("keeps E2E items through real relay sign-out cleanup and mobile catalog repair", () =>
    Effect.gen(function* () {
      const { items, native } = fakeSecureStore();
      active.bridge = native;
      const environment = "fixture-env";
      const store = phoneTrustStore();
      try {
        const staged = yield* Effect.promise(() => store.prepareEnrollment(environment, makeKey));
        yield* Effect.promise(() => staged.commit(pin));
        staged.key.privateKey.fill(0);
        const cacheItem = "t3code.cloud.relay-access-tokens";
        yield* managedRelayAccessTokenStore.save([]);
        expect(items.has(cacheItem)).toBe(true);
        yield* managedRelayAccessTokenStore.clear;
        expect(items.has(cacheItem)).toBe(false);
        expect((yield* Effect.promise(() => store.readPin(environment)))?.deviceId).toBe(
          pin.deviceId,
        );

        yield* MobileSecureStorage.make.setItem(CONNECTION_CATALOG_KEY, "{broken");
        yield* MobileSecureStorage.make.setItem(LEGACY_CONNECTIONS_KEY, "{legacy");
        const catalog = yield* makeCatalogStore({ onUnreadable: () => undefined }).pipe(
          Effect.provide(MobileSecureStorage.layer),
        );
        expect((yield* catalog.read).targets).toHaveLength(0);
        expect(items.get(CONNECTION_CATALOG_KEY)).toBe("{broken");
        expect(items.get(LEGACY_CONNECTIONS_KEY)).toBe("{legacy");
        expect((yield* Effect.promise(() => store.readPin(environment)))?.deviceId).toBe(
          pin.deviceId,
        );
        const device = yield* Effect.promise(store.readDeviceKey);
        expect(nodeNoisePrimitives.equal(device!.publicKey, staged.key.publicKey)).toBe(true);
        device?.privateKey.fill(0);
      } finally {
        active.bridge = undefined;
      }
    }).pipe(Effect.provide(Logger.layer([]))),
  );

  it("stores, escapes, and atomically deletes t3code.e2e.plain.<id> on pin commit with AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY (E17)", async () => {
    const items = new Map<string, string>();
    const accesses: Array<{
      readonly op: string;
      readonly key: string;
      readonly accessible: unknown;
    }> = [];
    const fakeStore = {
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 4,
      getItemAsync: async (key: string, options?: { keychainAccessible?: unknown }) => {
        accesses.push({ op: "get", key, accessible: options?.keychainAccessible });
        return items.get(key) ?? null;
      },
      setItemAsync: async (
        key: string,
        value: string,
        options?: { keychainAccessible?: unknown },
      ) => {
        accesses.push({ op: "set", key, accessible: options?.keychainAccessible });
        items.set(key, value);
      },
      deleteItemAsync: async (key: string, options?: { keychainAccessible?: unknown }) => {
        accesses.push({ op: "delete", key, accessible: options?.keychainAccessible });
        items.delete(key);
      },
    };
    const store = createPhoneTrustStore(fakeStore);
    const oddEnv = "mac:lan.1";
    await store.setPlaintextChoice(oddEnv, {
      v: 1,
      hostPort: "192.168.1.10:3773",
      chosenAt: "2026-11-29T00:00:00.000Z",
    });
    expect([...items.keys()].every((k) => /^[a-zA-Z0-9._-]+$/.test(k))).toBe(true);
    expect(accesses.every((a) => a.accessible === 4)).toBe(true);
    expect((await store.readPlaintextChoice(oddEnv))?.hostPort).toBe("192.168.1.10:3773");

    // Committing a pin atomically deletes the stored plaintext choice.
    const staged = await store.prepareEnrollment(oddEnv, () =>
      generateKeyPair(nodeNoisePrimitives),
    );
    try {
      await staged.commit({
        v: 1,
        publicKey: new Uint8Array(32).fill(9),
        enrolledAt: "2026-11-29T00:01:00.000Z",
        deviceId: "dev-phone-1",
      });
    } finally {
      staged.key.privateKey.fill(0);
    }
    expect(await store.readPlaintextChoice(oddEnv)).toBeUndefined();
    expect([...items.keys()].some((k) => k.startsWith("t3code.e2e.plain."))).toBe(false);
  });

  // Bug: SecureStore rejects a key name holding ":"; an unescaped id would fail every write.
  it("remembers a session-mode server key under an escaped, device-only item", async () => {
    const items = new Map<string, string>();
    const accessible: unknown[] = [];
    const store = createPhoneTrustStore({
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 4,
      getItemAsync: async (key, options) => {
        accessible.push(options?.keychainAccessible);
        return items.get(key) ?? null;
      },
      setItemAsync: async (key, value, options) => {
        accessible.push(options?.keychainAccessible);
        items.set(key, value);
      },
      deleteItemAsync: async (key, options) => {
        accessible.push(options?.keychainAccessible);
        items.delete(key);
      },
    });
    const key = generateKeyPair(nodeNoisePrimitives).publicKey;
    await store.rememberServerKey("mac:lan.1", key, "2026-12-03T00:00:00.000Z");
    expect([...items.keys()]).toEqual(["t3code.e2e.seen.mac.003alan.002e1"]);
    expect(await store.readServerKey("mac:lan.1")).toEqual(key);
    // The escaping has no aliases: a different id is a different item.
    expect(await store.readServerKey("mac.003alan.002e1")).toBeUndefined();
    await store.forgetServerKey("mac:lan.1");
    expect(items.size).toBe(0);
    expect(accessible.every((value) => value === 4)).toBe(true);
  });
});
