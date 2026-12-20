import { EMPTY_CONNECTION_CATALOG_DOCUMENT } from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { beforeEach, vi } from "vite-plus/test";

const secure = vi.hoisted(() => {
  const items = new Map<string, string>();
  const optionsSeen: Array<{
    readonly op: string;
    readonly key: string;
    readonly options: unknown;
  }> = [];
  let locked = false;
  return {
    items,
    optionsSeen,
    setLocked: (next: boolean) => {
      locked = next;
    },
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
    getItem: vi.fn((key: string, options?: unknown) => {
      optionsSeen.push({ op: "getSync", key, options });
      if (locked) throw new Error("Protected data unavailable");
      return items.get(key) ?? null;
    }),
    getItemAsync: vi.fn(async (key: string, options?: unknown) => {
      optionsSeen.push({ op: "getAsync", key, options });
      if (locked) throw new Error("Protected data unavailable");
      return items.get(key) ?? null;
    }),
    setItemAsync: vi.fn(async (key: string, value: string, options?: unknown) => {
      optionsSeen.push({ op: "setAsync", key, options });
      if (locked) throw new Error("Protected data unavailable");
      items.set(key, value);
    }),
    deleteItemAsync: vi.fn(async (key: string, options?: unknown) => {
      optionsSeen.push({ op: "deleteAsync", key, options });
      items.delete(key);
    }),
  };
});

vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: secure.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  getItem: secure.getItem,
  getItemAsync: secure.getItemAsync,
  setItemAsync: secure.setItemAsync,
  deleteItemAsync: secure.deleteItemAsync,
}));

import { CONNECTION_CATALOG_KEY, make as makeCatalogStore } from "../connection/catalog-store";
import * as MobileSecureStorage from "./mobile-secure-storage";
import * as MobileStorage from "./mobile-storage";

describe("MobileSecureStorage and MobileStorage Keychain boundaries", () => {
  beforeEach(() => {
    secure.setLocked(false);
    secure.items.clear();
    secure.optionsSeen.length = 0;
    secure.getItem.mockClear();
    secure.getItemAsync.mockClear();
    secure.setItemAsync.mockClear();
    secure.deleteItemAsync.mockClear();
  });

  it.effect("pins every read, write, and delete to WHEN_UNLOCKED_THIS_DEVICE_ONLY", () =>
    Effect.gen(function* () {
      const storage = yield* MobileSecureStorage.MobileSecureStorage;
      yield* storage.setItem("t3code.connection-catalog.v1", '{"targets":[]}');
      expect(yield* storage.getItem("t3code.connection-catalog.v1")).toBe('{"targets":[]}');
      yield* storage.removeItem("t3code.connection-catalog.v1");
      expect(yield* storage.getItem("t3code.connection-catalog.v1")).toBeNull();

      expect(secure.optionsSeen).toEqual([
        { op: "setAsync", key: "t3code.connection-catalog.v1", options: { keychainAccessible: 5 } },
        { op: "getSync", key: "t3code.connection-catalog.v1", options: { keychainAccessible: 5 } },
        {
          op: "deleteAsync",
          key: "t3code.connection-catalog.v1",
          options: { keychainAccessible: 5 },
        },
        { op: "getSync", key: "t3code.connection-catalog.v1", options: { keychainAccessible: 5 } },
      ]);
    }).pipe(Effect.provide(MobileSecureStorage.layer)),
  );

  it.effect("fails locked reads recoverably without deleting or overwriting stored items", () =>
    Effect.gen(function* () {
      const storage = yield* MobileSecureStorage.MobileSecureStorage;
      yield* storage.setItem("t3code.connection-catalog.v1", '{"targets":["synthetic"]}');

      secure.setLocked(true);
      const lockedError = yield* storage.getItem("t3code.connection-catalog.v1").pipe(Effect.flip);
      expect(lockedError).toBeInstanceOf(MobileSecureStorage.MobileSecureStorageError);
      expect(lockedError.operation).toBe("read");
      expect(secure.deleteItemAsync).not.toHaveBeenCalled();

      secure.setLocked(false);
      expect(yield* storage.getItem("t3code.connection-catalog.v1")).toBe(
        '{"targets":["synthetic"]}',
      );
    }).pipe(Effect.provide(MobileSecureStorage.layer)),
  );

  it.effect("recovers the saved connection catalog after a locked read without wiping it", () =>
    Effect.gen(function* () {
      const storage = yield* MobileSecureStorage.MobileSecureStorage;
      const savedCatalog = {
        ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
        disabledEnvironmentIds: [EnvironmentId.make("env-synthetic")],
      };
      const encodedCatalog = JSON.stringify(savedCatalog);
      yield* storage.setItem(CONNECTION_CATALOG_KEY, encodedCatalog);
      const catalogStore = yield* makeCatalogStore();

      secure.setLocked(true);
      const lockedError = yield* catalogStore.read.pipe(Effect.flip);
      expect(lockedError._tag).toBe("ConnectionTransientError");
      expect(secure.deleteItemAsync).not.toHaveBeenCalled();
      expect(secure.items.get(CONNECTION_CATALOG_KEY)).toBe(encodedCatalog);

      secure.setLocked(false);
      expect(yield* catalogStore.read).toEqual(savedCatalog);
      expect(secure.deleteItemAsync).not.toHaveBeenCalled();
    }).pipe(Effect.provide(MobileSecureStorage.layer)),
  );

  it.effect("deletes the registration record on sign-out instead of leaving an empty entry", () =>
    Effect.gen(function* () {
      const storage = yield* MobileStorage.make().pipe(Effect.provide(MobileSecureStorage.layer));
      yield* storage.saveAgentAwarenessRegistrationRecord({
        identity: "acct-1",
        signature: "sig-1",
      });
      expect(secure.items.has("t3code.agent-awareness.registration")).toBe(true);

      yield* storage.clearAgentAwarenessRegistrationRecord;
      expect(secure.items.has("t3code.agent-awareness.registration")).toBe(false);
      expect(secure.deleteItemAsync).toHaveBeenCalledWith("t3code.agent-awareness.registration", {
        keychainAccessible: 5,
      });
    }),
  );

  it.effect(
    "prunes recent thread shortcuts for a removed environment and deletes empty lists",
    () =>
      Effect.gen(function* () {
        const storage = yield* MobileStorage.make().pipe(Effect.provide(MobileSecureStorage.layer));
        yield* storage.saveRecentThreadShortcuts([
          { environmentId: "env-a", threadId: "t-1", title: "Thread A" },
          { environmentId: "env-b", threadId: "t-2", title: "Thread B" },
        ]);

        yield* storage.removeRecentThreadShortcutsForEnvironment(EnvironmentId.make("env-a"));
        expect(yield* storage.loadRecentThreadShortcuts).toEqual([
          { environmentId: "env-b", threadId: "t-2", title: "Thread B" },
        ]);

        yield* storage.removeRecentThreadShortcutsForEnvironment(EnvironmentId.make("env-b"));
        expect(yield* storage.loadRecentThreadShortcuts).toEqual([]);
        expect(secure.items.has("t3code.recent-thread-shortcuts")).toBe(false);
      }),
  );
});
