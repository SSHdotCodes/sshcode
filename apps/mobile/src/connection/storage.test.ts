import { describe, expect, it } from "@effect/vitest";
import { BearerConnectionProfile, ProfileStore } from "@t3tools/client-runtime/connection";
import {
  Persistence,
  removeConnectionFromCatalog,
  setConnectionEnabledInCatalog,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

import {
  CONNECTION_CATALOG_KEY,
  DAMAGED_CONNECTION_CATALOG_KEY,
  LEGACY_CONNECTIONS_KEY,
  make,
} from "./catalog-store";
import * as ConnectionStorage from "./storage";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage";

function makeStorage(initial: Readonly<Record<string, string>>) {
  const values = new Map(Object.entries(initial));
  const deleted: Array<string> = [];
  const storage = MobileSecureStorage.MobileSecureStorage.of({
    getItem: (key) => Effect.sync(() => values.get(key) ?? null),
    setItem: (key, value) =>
      Effect.sync(() => {
        values.set(key, value);
      }),
    removeItem: (key) =>
      Effect.sync(() => {
        deleted.push(key);
        values.delete(key);
      }),
  });
  return { deleted, storage, values };
}

describe("mobile connection catalog storage", () => {
  it.effect("leaves a corrupt current catalog untouched instead of silently deleting it", () =>
    Effect.gen(function* () {
      const memory = makeStorage({
        [CONNECTION_CATALOG_KEY]: "{not-json",
      });
      const notices: string[] = [];
      const catalog = yield* make({ onUnreadable: (notice) => notices.push(notice) }).pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );

      expect((yield* catalog.read).targets).toEqual([]);
      expect(memory.deleted).toEqual([]);
      expect(memory.values.get(CONNECTION_CATALOG_KEY)).toBe("{not-json");
      expect(notices).toHaveLength(1);
    }),
  );

  it.effect("keeps the other computers when one saved entry can't be read", () =>
    Effect.gen(function* () {
      const saved = {
        schemaVersion: 1,
        targets: [
          { _tag: "RelayConnectionTarget", environmentId: "environment-1", label: "Mac" },
          { _tag: "FromANewerVersion", environmentId: "environment-2", label: "Other" },
        ],
        profiles: [],
        credentials: [],
        remoteDpopTokens: [],
        disabledEnvironmentIds: [],
      };
      const memory = makeStorage({ [CONNECTION_CATALOG_KEY]: JSON.stringify(saved) });
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );

      expect((yield* catalog.read).targets.map((target) => target.label)).toEqual(["Mac"]);
      expect(memory.deleted).toEqual([]);
      expect(memory.values.get(CONNECTION_CATALOG_KEY)).toBe(JSON.stringify(saved));
    }),
  );

  it.effect("keeps a copy before saving over fields from a newer phone app", () =>
    Effect.gen(function* () {
      const raw = JSON.stringify({
        schemaVersion: 1,
        targets: [
          { _tag: "RelayConnectionTarget", environmentId: "desk", label: "Desk", color: "blue" },
        ],
        profiles: [],
        credentials: [],
        remoteDpopTokens: [],
      });
      const memory = makeStorage({ [CONNECTION_CATALOG_KEY]: raw });
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );
      expect((yield* catalog.read).targets).toHaveLength(1);
      expect(memory.values.size).toBe(1);
      yield* catalog.update((doc) =>
        setConnectionEnabledInCatalog(doc, EnvironmentId.make("desk"), false),
      );
      expect(memory.values.get(DAMAGED_CONNECTION_CATALOG_KEY)).toBe(raw);
      expect((yield* catalog.read).disabledEnvironmentIds).toEqual(["desk"]);
    }),
  );

  it.effect("keeps both damaged lists when a save runs out of space and is retried", () =>
    Effect.gen(function* () {
      const memory = makeStorage({
        [DAMAGED_CONNECTION_CATALOG_KEY]: "{first",
        [CONNECTION_CATALOG_KEY]: "{second",
      });
      let full: "backup" | "main" | null = "backup";
      const catalog = yield* make({ onUnreadable: () => {} }).pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, {
          ...memory.storage,
          setItem: (key, value) =>
            full === (key === CONNECTION_CATALOG_KEY ? "main" : "backup")
              ? Effect.fail(
                  new MobileSecureStorage.MobileSecureStorageError({
                    operation: "write",
                    key,
                    cause: "full",
                  }),
                )
              : memory.storage.setItem(key, value),
        }),
      );
      const save = catalog.update((document) => document);
      yield* Effect.flip(save);
      expect(memory.values.get(CONNECTION_CATALOG_KEY)).toBe("{second");

      full = "main";
      yield* Effect.flip(save);
      expect(memory.values.get(CONNECTION_CATALOG_KEY)).toBe("{second");
      expect(memory.values.get(DAMAGED_CONNECTION_CATALOG_KEY)).toBe("{first");

      full = null;
      yield* save;
      const copies = [...memory.values].filter(([key]) => key !== CONNECTION_CATALOG_KEY);
      expect(copies.map(([, value]) => value)).toEqual(["{first", "{second"]);
      expect(JSON.parse(memory.values.get(CONNECTION_CATALOG_KEY)!)).toMatchObject({ targets: [] });
    }),
  );

  it.effect("keeps a removal if the caller goes away while native storage acknowledges it", () =>
    Effect.gen(function* () {
      const first = EnvironmentId.make("first");
      const second = EnvironmentId.make("second");
      const memory = makeStorage({
        [CONNECTION_CATALOG_KEY]: JSON.stringify({
          schemaVersion: 1,
          targets: [first, second].map((id) => ({
            _tag: "RelayConnectionTarget",
            environmentId: id,
            label: id,
          })),
          profiles: [],
          credentials: [],
          remoteDpopTokens: [],
        }),
      });
      const written = yield* Deferred.make<void>();
      const acknowledge = yield* Deferred.make<void>();
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, {
          ...memory.storage,
          setItem: (key, value) =>
            memory.storage
              .setItem(key, value)
              .pipe(
                Effect.andThen(Deferred.succeed(written, undefined)),
                Effect.andThen(Deferred.await(acknowledge)),
              ),
        }),
      );
      const removal = yield* catalog
        .update((doc) => removeConnectionFromCatalog(doc, first))
        .pipe(Effect.forkChild);
      yield* Deferred.await(written);
      const cancel = yield* Fiber.interrupt(removal).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(acknowledge, undefined);
      yield* Fiber.join(cancel);
      yield* catalog.update((doc) => setConnectionEnabledInCatalog(doc, second, false));
      const restarted = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );
      const saved = yield* restarted.read;
      expect(saved.targets.map((target) => target.environmentId)).toEqual([second]);
      expect(saved.disabledEnvironmentIds).toEqual([second]);
    }),
  );

  it.effect("replaces and removes a corrupt legacy catalog", () =>
    Effect.gen(function* () {
      const memory = makeStorage({
        [LEGACY_CONNECTIONS_KEY]: JSON.stringify({ connections: [{ invalid: true }] }),
      });
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );

      expect((yield* catalog.read).targets).toEqual([]);
      expect(memory.deleted).toEqual([LEGACY_CONNECTIONS_KEY]);
      expect(memory.values.has(CONNECTION_CATALOG_KEY)).toBe(true);
    }),
  );

  it.effect.each(["{not-json", "", "   "])(
    "does not resurrect legacy computers when the current catalog is %j",
    (raw) =>
      Effect.gen(function* () {
        const memory = makeStorage({
          [CONNECTION_CATALOG_KEY]: raw,
          [LEGACY_CONNECTIONS_KEY]: JSON.stringify({
            connections: [
              {
                environmentId: "legacy-environment",
                environmentLabel: "Legacy",
                pairingUrl: "https://legacy.example.test/pair",
                displayUrl: "https://legacy.example.test",
                httpBaseUrl: "https://legacy.example.test",
                wsBaseUrl: "wss://legacy.example.test",
                bearerToken: "legacy-token",
                authenticationMethod: "bearer",
              },
            ],
          }),
        });
        const notices: string[] = [];
        const catalog = yield* make({ onUnreadable: (notice) => notices.push(notice) }).pipe(
          Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
        );

        expect((yield* catalog.read).targets).toEqual([]);
        expect(memory.deleted).toEqual([]);
        expect(memory.values.get(CONNECTION_CATALOG_KEY)).toBe(raw);
        expect(notices).toHaveLength(1);

        yield* catalog.update((document) => document);
        expect(memory.values.get(`${CONNECTION_CATALOG_KEY}.damaged`)).toBe(raw);
        expect(memory.values.has(CONNECTION_CATALOG_KEY)).toBe(true);
      }),
  );

  it.effect(
    "does not resurrect removed legacy computers when an empty v1 catalog has an unreadable field",
    () =>
      Effect.gen(function* () {
        const emptyWithFutureField = JSON.stringify({
          schemaVersion: 1,
          targets: [],
          profiles: [],
          credentials: [],
          remoteDpopTokens: [],
          disabledEnvironmentIds: [],
          githubRoutingPermissions: [{ _tag: "FromANewerVersion" }],
        });
        const memory = makeStorage({
          [CONNECTION_CATALOG_KEY]: emptyWithFutureField,
          [LEGACY_CONNECTIONS_KEY]: JSON.stringify({
            connections: [
              {
                environmentId: "removed-computer",
                environmentLabel: "Removed Mac",
                pairingUrl: "https://removed.example.test/pair",
                displayUrl: "https://removed.example.test",
                httpBaseUrl: "https://removed.example.test",
                wsBaseUrl: "wss://removed.example.test",
                bearerToken: "removed-bearer-token",
                authenticationMethod: "bearer",
              },
            ],
          }),
        });
        const catalog = yield* make().pipe(
          Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
        );

        const loaded = yield* catalog.read;
        expect(loaded.targets).toEqual([]);
        expect(loaded.credentials).toEqual([]);
        expect(memory.deleted).toEqual([]);
      }),
  );

  it.effect(
    "leaves a damaged catalog untouched on read, never resurrects legacy computers, tells the owner one plain sentence, and backs it up before a real save",
    () =>
      Effect.gen(function* () {
        const damaged = JSON.stringify({
          schemaVersion: 1,
          targets: [{ _tag: "RelayConnectionTarget", label: "Mac" }],
          profiles: [],
          credentials: [],
          remoteDpopTokens: [],
          disabledEnvironmentIds: [],
        });
        const memory = makeStorage({
          [CONNECTION_CATALOG_KEY]: damaged,
          [LEGACY_CONNECTIONS_KEY]: JSON.stringify({
            connections: [
              {
                environmentId: "removed-computer",
                environmentLabel: "Removed Mac",
                pairingUrl: "https://removed.example.test/pair",
                displayUrl: "https://removed.example.test",
                httpBaseUrl: "https://removed.example.test",
                wsBaseUrl: "wss://removed.example.test",
                bearerToken: "removed-bearer-token",
                authenticationMethod: "bearer",
              },
            ],
          }),
        });
        const notices: string[] = [];
        const catalog = yield* make({ onUnreadable: (notice) => notices.push(notice) }).pipe(
          Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
        );

        const loaded = yield* catalog.read;
        expect(loaded.targets).toEqual([]);
        expect(memory.deleted).toEqual([]);
        expect(memory.values.get(CONNECTION_CATALOG_KEY)).toBe(damaged);
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatch(/^[^.]+\.$/);

        yield* catalog.update((doc) => doc);
        expect(memory.values.get(`${CONNECTION_CATALOG_KEY}.damaged`)).toBe(damaged);
      }),
  );

  it.effect("a late route update cannot restore a removed computer", () =>
    Effect.gen(function* () {
      const id = EnvironmentId.make("desk");
      const studio = EnvironmentId.make("studio");
      const memory = makeStorage({
        [CONNECTION_CATALOG_KEY]: JSON.stringify({
          schemaVersion: 1,
          targets: [
            {
              _tag: "BearerConnectionTarget",
              environmentId: id,
              label: "Desk",
              connectionId: "c1",
            },
            { _tag: "RelayConnectionTarget", environmentId: studio, label: "Studio" },
          ],
          profiles: [],
          credentials: [],
          remoteDpopTokens: [],
        }),
      });
      yield* Effect.gen(function* () {
        const targets = yield* Persistence.ConnectionTargetStore;
        const registrations = yield* Persistence.ConnectionRegistrationStore;
        const profiles = yield* ProfileStore.ConnectionProfileStore;
        const desk = (yield* targets.list).find((target) => target.environmentId === id)!;
        if (desk._tag !== "BearerConnectionTarget") throw new Error("Expected saved route");
        yield* registrations.remove(id);
        const removed = memory.values.get(CONNECTION_CATALOG_KEY);
        const learned = new BearerConnectionProfile({
          environmentId: id,
          connectionId: "learned",
          label: "Desk",
          httpBaseUrl: "https://desk.example.test",
          wsBaseUrl: "wss://desk.example.test",
          learned: true,
        });
        const profile = yield* Effect.exit(profiles.put(learned));
        const routes = yield* Effect.exit(registrations.setRoutes(id, [desk]));
        expect(memory.values.get(CONNECTION_CATALOG_KEY)).toBe(removed);
        expect(profile._tag).toBe("Failure");
        expect(routes._tag).toBe("Failure");
      }).pipe(
        Effect.provide(
          ConnectionStorage.layer.pipe(
            Layer.provide(Layer.succeed(MobileSecureStorage.MobileSecureStorage, memory.storage)),
          ),
        ),
      );
    }),
  );
});
