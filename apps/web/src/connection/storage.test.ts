import {
  BearerConnectionProfile,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  ProfileStore,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  ConnectionCatalogDocument,
  Persistence,
  setConnectionEnabledInCatalog,
  StoredOrchestrationShellSnapshot,
} from "@t3tools/client-runtime/platform";
import { describe, expect, it } from "@effect/vitest";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import { projectFaviconCache } from "../assets/projectFaviconCache";
import { receiveWindowMessage } from "../chatWindow/windowMessages";
import * as ConnectionStorage from "./storage";

const compiledReads = vi.hoisted(() => ({ results: [] as Array<unknown> }));
vi.mock("@t3tools/client-runtime/rpc/fast-codec", async (original) => {
  const actual = await original<typeof import("@t3tools/client-runtime/rpc/fast-codec")>();
  return {
    ...actual,
    makeFastEffectDecoder: (schema: typeof StoredOrchestrationShellSnapshot) => {
      const compiled = actual.compileFastJsonDecoder(schema);
      const decode = actual.makeFastEffectDecoder(schema);
      return (raw: unknown) => {
        const read = compiled?.(raw);
        compiledReads.results.push(read === actual.FAST_DECODE_FAILED ? "refused" : "read");
        return decode(raw);
      };
    },
  };
});

const emptyCatalog = {
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
} as const;
const decodeCatalog = Schema.decodeUnknownSync(Schema.fromJsonString(ConnectionCatalogDocument));
const readSavedListWithSchema = Schema.decodeUnknownEffect(
  Schema.fromJsonString(StoredOrchestrationShellSnapshot),
);
const encodeCatalog = Schema.encodeSync(Schema.fromJsonString(ConnectionCatalogDocument));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("thread cache draft protection", () => {
  it("protects persisted unsent prompts and attachments without pinning model-only preferences", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: () =>
          JSON.stringify({
            state: {
              draftsByThreadKey: {
                "first:prompt": { prompt: "unsent prompt" },
                "second:attachment": { prompt: "", attachments: [{ id: "upload" }] },
                "first:model-only": { prompt: "", modelSelectionByProvider: { codex: {} } },
              },
            },
          }),
      },
    });
    expect(ConnectionStorage.readPersistedThreadCacheProtection()).toEqual(
      new Set(["first:prompt", "second:attachment"]),
    );
  });

  it("disables eviction if draft protection cannot be read", () => {
    vi.stubGlobal("window", { localStorage: { getItem: () => "invalid json" } });
    expect(ConnectionStorage.readPersistedThreadCacheProtection()).toBeNull();
  });
});

describe("ConnectionStorage.makeCatalogStore", () => {
  it.effect.each(["{not-json", "", "   "])(
    "leaves a malformed catalog %j untouched on read and quarantines it before a real save",
    (damaged) =>
      Effect.gen(function* () {
        const writes: string[] = [];
        const quarantined: string[] = [];
        const notices: string[] = [];
        const store = yield* ConnectionStorage.makeCatalogStore({
          read: Effect.succeed(damaged),
          write: (raw, expected, keepOriginal) =>
            Effect.sync(() => {
              if (keepOriginal && expected != null) quarantined.push(expected);
              writes.push(raw);
            }),
          onUnreadable: (notice) => notices.push(notice),
        });

        expect(yield* store.read).toEqual(emptyCatalog);
        expect(quarantined).toEqual([]);
        expect(writes).toEqual([]);
        expect(notices).toHaveLength(1);

        yield* store.update((document) => document);
        expect(quarantined).toEqual([damaged]);
        expect(writes).toHaveLength(1);
        expect(decodeCatalog(writes[0]!)).toEqual(emptyCatalog);
      }),
  );

  const savedComputer = (name: string) => ({
    _tag: "BearerConnectionTarget",
    environmentId: name,
    label: name,
    connectionId: `bearer:${name}`,
  });

  it.effect("keeps every computer it can read when one entry is unreadable", () =>
    Effect.gen(function* () {
      const raw = JSON.stringify({
        schemaVersion: 1,
        targets: [savedComputer("mac"), { _tag: "FromANewerVersion" }, savedComputer("tower")],
        profiles: [],
        credentials: [
          {
            connectionId: "bearer:tower",
            credential: { _tag: "BearerConnectionCredential", token: "saved" },
          },
        ],
        remoteDpopTokens: [],
        disabledEnvironmentIds: ["mac"],
      });
      const writes: string[] = [];
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed(raw),
        write: (next) =>
          Effect.sync(() => {
            writes.push(next);
          }),
      });

      const catalog = yield* store.read;
      expect(catalog.targets.map((target) => target.environmentId)).toEqual(["mac", "tower"]);
      expect(catalog.credentials).toHaveLength(1);
      expect(catalog.disabledEnvironmentIds).toEqual(["mac"]);
      // No copy of the saved list could be kept, so only a real change replaces it.
      expect(writes).toEqual([]);
    }),
  );

  it.effect("keeps a copy when an older tab saves over fields from a newer version", () =>
    Effect.gen(function* () {
      const raw = JSON.stringify({
        ...emptyCatalog,
        targets: [savedComputer("desk")],
        groups: [["desk"]],
      });
      const copies: string[] = [];
      let saved = raw;
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.sync(() => saved),
        write: (next, expected, keepOriginal) =>
          Effect.sync(() => {
            if (keepOriginal && expected != null) copies.push(expected);
            saved = next;
          }),
      });
      expect((yield* store.read).targets).toHaveLength(1);
      expect(copies).toEqual([]);
      yield* store.update((doc) =>
        setConnectionEnabledInCatalog(doc, EnvironmentId.make("desk"), false),
      );
      expect(copies).toEqual([raw]);
      expect(decodeCatalog(saved).disabledEnvironmentIds).toEqual(["desk"]);
    }),
  );

  it.effect("checks a removal against the saved list before dropping a cached computer", () =>
    Effect.gen(function* () {
      let saved = JSON.stringify({
        ...emptyCatalog,
        targets: [savedComputer("one"), savedComputer("two")],
      });
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.sync(() => saved),
        write: () => Effect.die("must not write back"),
      });
      expect((yield* store.read).targets).toHaveLength(2);
      const listening = yield* store.removedElsewhere.pipe(
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      saved = JSON.stringify({ ...emptyCatalog, targets: [savedComputer("two")] });
      receiveWindowMessage({
        type: "connection-removed",
        environmentId: EnvironmentId.make("two"),
      });
      receiveWindowMessage({
        type: "connection-removed",
        environmentId: EnvironmentId.make("one"),
      });
      expect(Option.getOrThrow(yield* Fiber.join(listening))).toBe("one");
      expect((yield* store.read).targets.map((t) => t.environmentId)).toEqual(["two"]);
    }),
  );

  it.effect(
    "updates a pop-out on a new pairing and a rename without losing its refreshed token",
    () =>
      Effect.gen(function* () {
        const computer = savedComputer("one");
        const credential = (token: string) => ({
          connectionId: computer.connectionId,
          credential: { _tag: "BearerConnectionCredential", token },
        });
        let saved = JSON.stringify({
          ...emptyCatalog,
          targets: [computer],
          credentials: [credential("original")],
        });
        const store = yield* ConnectionStorage.makeCatalogStore({
          keepsChangesInWindow: true,
          read: Effect.sync(() => saved),
          write: () => Effect.void,
        });
        yield* store.update((doc) => ({
          ...doc,
          credentials: decodeCatalog(
            JSON.stringify({ ...doc, credentials: [credential("renewed")] }),
          ).credentials,
        }));
        const refresh = Effect.gen(function* () {
          receiveWindowMessage({ type: "connections-changed" });
          yield* Stream.runHead(store.changedElsewhere);
          return yield* store.read;
        });
        const targets = [{ ...computer, label: "Updated" }, savedComputer("two")];
        saved = JSON.stringify({ ...emptyCatalog, targets, credentials: [credential("original")] });
        const next = yield* refresh;
        expect(next.targets.map((target) => target.label)).toEqual(["Updated", "two"]);
        expect(next.credentials).toMatchObject([credential("renewed")]);
        saved = JSON.stringify({ ...emptyCatalog, targets, credentials: [credential("replaced")] });
        expect((yield* refresh).credentials).toMatchObject([credential("replaced")]);
      }),
  );

  it.effect("a pop-out keeps the sign-in it made itself when another computer changes", () =>
    Effect.gen(function* () {
      const relay = { _tag: "RelayConnectionTarget", environmentId: "one", label: "one" };
      const token = (accessToken: string) => ({
        environmentId: "one",
        label: "one",
        endpoint: {
          httpBaseUrl: "https://one.example.test",
          wsBaseUrl: "wss://one.example.test",
          providerKind: "cloudflare_tunnel",
        },
        accessToken,
        expiresAtEpochMs: 9_000_000_000_000,
        dpopThumbprint: "thumbprint",
      });
      const document = (remoteDpopTokens: readonly unknown[], targets: readonly unknown[]) =>
        JSON.stringify({ ...emptyCatalog, targets, remoteDpopTokens });
      let saved = document([], [relay]);
      const store = yield* ConnectionStorage.makeCatalogStore({
        keepsChangesInWindow: true,
        read: Effect.sync(() => saved),
        write: () => Effect.void,
      });
      const keep = (tokens: readonly unknown[]) =>
        store.update((doc) => ({
          ...doc,
          remoteDpopTokens: decodeCatalog(document(tokens, [relay])).remoteDpopTokens,
        }));
      const tokensAfter = (next: string) =>
        Effect.gen(function* () {
          saved = next;
          receiveWindowMessage({ type: "connections-changed" });
          yield* Stream.runHead(store.changedElsewhere);
          return (yield* store.read).remoteDpopTokens.map((item) => item.accessToken);
        });
      const local = {
        connectionId: "local:wsl",
        credential: { _tag: "BearerConnectionCredential", token: "here" },
      };
      yield* store.update((doc) => ({
        ...doc,
        credentials: decodeCatalog(JSON.stringify({ ...emptyCatalog, credentials: [local] }))
          .credentials,
      }));
      yield* keep([token("own")]);
      // The main window reaches this computer another way, so it never saved a token.
      expect(yield* tokensAfter(document([], [relay, savedComputer("two")]))).toEqual(["own"]);
      expect(yield* tokensAfter(document([token("main")], [relay]))).toEqual(["main"]);
      // Refused here and dropped: the saved copy must not bring it back.
      yield* keep([]);
      expect(yield* tokensAfter(document([token("main")], [relay, savedComputer("two")]))).toEqual(
        [],
      );
      yield* keep([token("renewed")]);
      // Signed out in the main window, and then removed there.
      expect(yield* tokensAfter(document([], [relay]))).toEqual([]);
      yield* keep([token("late")]);
      expect(yield* tokensAfter(document([], [savedComputer("two")]))).toEqual([]);
      expect((yield* store.read).credentials).toMatchObject([local]);
    }),
  );

  it.effect("a pop-out keeps the sign-in of a computer removed and added again elsewhere", () =>
    Effect.gen(function* () {
      const computer = savedComputer("one");
      const credentials = [
        {
          connectionId: computer.connectionId,
          credential: { _tag: "BearerConnectionCredential", token: "same" },
        },
      ];
      const paired = JSON.stringify({ ...emptyCatalog, targets: [computer], credentials });
      let saved = paired;
      const store = yield* ConnectionStorage.makeCatalogStore({
        keepsChangesInWindow: true,
        read: Effect.sync(() => saved),
        write: () => Effect.void,
      });
      yield* store.read;
      saved = JSON.stringify(emptyCatalog);
      receiveWindowMessage({
        type: "connection-removed",
        environmentId: EnvironmentId.make("one"),
      });
      yield* Stream.runHead(store.removedElsewhere);
      expect((yield* store.read).credentials).toEqual([]);
      saved = paired;
      receiveWindowMessage({ type: "connections-changed" });
      expect(yield* Stream.runHead(store.changedElsewhere)).toEqual(Option.some(new Set(["one"])));
      expect((yield* store.read).credentials).toMatchObject(credentials);
    }),
  );

  it.effect("reports another window's sign-in also when a save here saw it first", () =>
    Effect.gen(function* () {
      const list = (token: string) =>
        JSON.stringify({
          ...emptyCatalog,
          targets: [savedComputer("one"), savedComputer("two")],
          credentials: [
            {
              connectionId: "bearer:one",
              credential: { _tag: "BearerConnectionCredential", token },
            },
          ],
        });
      let saved = list("old");
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.sync(() => saved),
        write: (next) =>
          Effect.sync(() => {
            saved = next;
          }),
      });
      yield* store.read;
      saved = list("new");
      yield* store.update((doc) =>
        setConnectionEnabledInCatalog(doc, EnvironmentId.make("two"), false),
      );
      receiveWindowMessage({ type: "connections-changed" });
      expect(yield* Stream.runHead(store.changedElsewhere)).toEqual(Option.some(new Set(["one"])));
      receiveWindowMessage({ type: "connections-changed" });
      expect(yield* Stream.runHead(store.changedElsewhere)).toEqual(Option.some(new Set()));
    }),
  );

  it.effect("follows a change and a removal whose first read of the saved list fails", () =>
    Effect.gen(function* () {
      const list = (...names: string[]) =>
        JSON.stringify({ ...emptyCatalog, targets: names.map(savedComputer) });
      let saved = list("one");
      let failures = 0;
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.suspend(() =>
          failures-- > 0
            ? Effect.fail(new ConnectionTransientError({ reason: "transport", detail: "busy" }))
            : Effect.succeed(saved),
        ),
        write: () => Effect.die("must not write back"),
      });
      yield* store.read;
      const names = store.read.pipe(Effect.map((doc) => doc.targets.map((t) => t.label)));
      saved = list("one", "two");
      failures = 2;
      receiveWindowMessage({ type: "connections-changed" });
      const change = yield* Effect.forkChild(Stream.runHead(store.changedElsewhere));
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(change);
      expect(yield* names).toEqual(["one", "two"]);
      saved = list("two");
      failures = 2;
      receiveWindowMessage({
        type: "connection-removed",
        environmentId: EnvironmentId.make("one"),
      });
      const removal = yield* Effect.forkChild(Stream.runHead(store.removedElsewhere));
      yield* TestClock.adjust("2 seconds");
      expect(Option.getOrThrow(yield* Fiber.join(removal))).toBe("one");
      expect(yield* names).toEqual(["two"]);
    }),
  );

  it.effect("keeps both computers when two windows add one from the same snapshot", () =>
    Effect.gen(function* () {
      let saved = JSON.stringify(emptyCatalog);
      const bothWriting = yield* Deferred.make<void>();
      let attempts = 0;
      const open = () =>
        ConnectionStorage.makeCatalogStore({
          read: Effect.sync(() => saved),
          write: (next, expected) =>
            Effect.gen(function* () {
              attempts++;
              if (attempts === 2) yield* Deferred.succeed(bothWriting, undefined);
              yield* Deferred.await(bothWriting);
              if (saved !== expected) return "changed" as const;
              saved = next;
            }),
        });
      const first = yield* open();
      const second = yield* open();
      const add = (store: typeof first, name: string) =>
        store.update((doc) => ({
          ...doc,
          targets: [
            ...doc.targets,
            ...decodeCatalog(JSON.stringify({ ...emptyCatalog, targets: [savedComputer(name)] }))
              .targets,
          ],
        }));
      yield* Effect.all([add(first, "one"), add(second, "two")], { concurrency: 2 });
      expect(attempts).toBe(3);
      receiveWindowMessage({ type: "connections-changed" });
      for (const store of [first, second]) {
        yield* Stream.runHead(store.changedElsewhere);
        expect((yield* store.read).targets.map((t) => t.label).sort()).toEqual(["one", "two"]);
      }
    }),
  );

  it.effect("keeps a computer another tab added since this one started", () =>
    Effect.gen(function* () {
      let saved: string | null = null;
      const open = () =>
        ConnectionStorage.makeCatalogStore({
          read: Effect.sync(() => saved),
          write: (raw) =>
            Effect.sync(() => {
              saved = raw;
            }),
        });
      const oldTab = yield* open();
      expect(yield* oldTab.read).toEqual(emptyCatalog);
      const newTab = yield* open();
      const tower = decodeCatalog(
        JSON.stringify({ ...emptyCatalog, targets: [savedComputer("tower")] }),
      ).targets;
      yield* newTab.update((catalog) => ({ ...catalog, targets: tower }));

      yield* oldTab.update((catalog) => ({
        ...catalog,
        disabledEnvironmentIds: [EnvironmentId.make("mac")],
      }));

      expect(decodeCatalog(saved!)).toMatchObject({
        targets: [{ environmentId: "tower" }],
        disabledEnvironmentIds: ["mac"],
      });
    }),
  );

  it.effect("a late route update cannot restore a computer another window removed", () =>
    Effect.gen(function* () {
      const id = EnvironmentId.make("desk");
      let saved = JSON.stringify({
        ...emptyCatalog,
        targets: [savedComputer("desk"), savedComputer("studio")],
      });
      vi.stubGlobal("window", {
        desktopBridge: {
          getConnectionCatalog: async () => saved,
          setConnectionCatalog: async (next: string) => {
            saved = next;
            return true;
          },
        },
      });
      yield* Effect.gen(function* () {
        const targets = yield* Persistence.ConnectionTargetStore;
        const registrations = yield* Persistence.ConnectionRegistrationStore;
        const profiles = yield* ProfileStore.ConnectionProfileStore;
        const desk = (yield* targets.list).find((target) => target.environmentId === id)!;
        if (desk._tag !== "BearerConnectionTarget") throw new Error("Expected saved route");
        // Its last server config arrives before this window hears of the removal.
        saved = JSON.stringify({ ...emptyCatalog, targets: [savedComputer("studio")] });
        const removed = saved;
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
        expect(saved).toBe(removed);
        expect(profile._tag).toBe("Failure");
        expect(routes._tag).toBe("Failure");
      }).pipe(Effect.provide(ConnectionStorage.layer));
    }),
  );

  it.effect("keeps a removal committed between another tab reading and saving its switch", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      let saved = JSON.stringify({
        ...emptyCatalog,
        targets: [savedComputer("desk"), savedComputer("studio")],
      });
      let removeDesk = true;
      const database = {
        transaction: (_name: string, mode: IDBTransactionMode) => {
          if (mode === "readwrite" && removeDesk) {
            removeDesk = false;
            saved = JSON.stringify({ ...emptyCatalog, targets: [savedComputer("studio")] });
          }
          let reading = false;
          const transaction = Object.assign(new EventTarget(), {
            objectStore: () => ({
              get: () => {
                reading = true;
                const request = Object.assign(new EventTarget(), { result: saved });
                queueMicrotask(() => {
                  request.dispatchEvent(new Event("success"));
                  transaction.dispatchEvent(new Event("complete"));
                });
                return request;
              },
              put: (value: string) => {
                saved = value;
                if (!reading)
                  queueMicrotask(() => transaction.dispatchEvent(new Event("complete")));
              },
            }),
          });
          return transaction;
        },
      } as unknown as IDBDatabase;
      const store = yield* ConnectionStorage.makeCatalogStore(
        ConnectionStorage.makeCatalogBackend(fixedHandle(database)),
      );
      yield* store.read;
      yield* store.update((catalog) =>
        setConnectionEnabledInCatalog(catalog, EnvironmentId.make("studio"), false),
      );
      expect(decodeCatalog(saved)).toMatchObject({
        targets: [{ environmentId: "studio" }],
        disabledEnvironmentIds: ["studio"],
      });
      expect(yield* store.read).toEqual(decodeCatalog(saved));
    }),
  );

  it.effect("does not restore a removed computer if refreshing the list fails during a save", () =>
    Effect.gen(function* () {
      let saved = JSON.stringify({
        ...emptyCatalog,
        targets: [savedComputer("desk"), savedComputer("studio")],
      });
      const failure = new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "Temporary read failure",
      });
      let failRead = false;
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.suspend(() => (failRead ? Effect.fail(failure) : Effect.succeed(saved))),
        write: (raw) =>
          Effect.sync(() => {
            saved = raw;
          }),
      });
      yield* store.read;
      saved = JSON.stringify({ ...emptyCatalog, targets: [savedComputer("studio")] });
      const afterRemoval = saved;
      failRead = true;
      const change = store.update((catalog) =>
        setConnectionEnabledInCatalog(catalog, EnvironmentId.make("studio"), false),
      );
      const result = yield* Effect.exit(change);
      expect(saved).toBe(afterRemoval);
      expect(result._tag).toBe("Failure");

      failRead = false;
      yield* change;
      expect(decodeCatalog(saved)).toMatchObject({
        targets: [{ environmentId: "studio" }],
        disabledEnvironmentIds: ["studio"],
      });
    }),
  );

  it.effect("does not hide catalog read failures", () =>
    Effect.gen(function* () {
      const failure = new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "permission denied",
      });
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.fail(failure),
        write: () => Effect.void,
      });

      expect(yield* Effect.flip(store.read)).toBe(failure);
    }),
  );

  it.effect(
    "leaves a damaged catalog untouched on read without quarantine backend, reports one plain sentence, and quarantines before overwriting on update",
    () =>
      Effect.gen(function* () {
        let stored = "{not-json";
        const writes: string[] = [];
        const notices: string[] = [];
        const noQuarantineStore = yield* ConnectionStorage.makeCatalogStore({
          read: Effect.sync(() => stored),
          write: (raw) =>
            Effect.sync(() => {
              writes.push(raw);
              stored = raw;
            }),
          onUnreadable: (notice) => notices.push(notice),
        });

        expect(yield* noQuarantineStore.read).toEqual(emptyCatalog);
        expect(writes).toEqual([]);
        expect(stored).toBe("{not-json");
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatch(/^[^.]+\.$/);

        // With quarantine backend (IndexedDB): read still leaves it untouched, and update refuses to overwrite if quarantine fails.
        let idbStored = JSON.stringify({
          ...emptyCatalog,
          targets: [savedComputer("mac"), { _tag: "BearerConnectionTarget" }],
        });
        const idbWrites: string[] = [];
        const idbQuarantined: string[] = [];
        let failQuarantine = true;
        const idbStore = yield* ConnectionStorage.makeCatalogStore({
          read: Effect.sync(() => idbStored),
          write: (raw, expected, keepOriginal) =>
            keepOriginal && failQuarantine
              ? Effect.fail(
                  new ConnectionTransientError({
                    reason: "remote-unavailable",
                    detail: "quota exceeded",
                  }),
                )
              : Effect.sync(() => {
                  if (keepOriginal && expected != null) idbQuarantined.push(expected);
                  idbWrites.push(raw);
                  idbStored = raw;
                }),
          onUnreadable: (notice) => notices.push(notice),
        });

        expect((yield* idbStore.read).targets).toHaveLength(1);
        expect(notices).toHaveLength(1);
        expect(idbWrites).toEqual([]);
        expect(idbQuarantined).toEqual([]);

        const failedUpdate = yield* Effect.exit(
          idbStore.update((catalog) => ({
            ...catalog,
            disabledEnvironmentIds: [EnvironmentId.make("fresh")],
          })),
        );
        expect(failedUpdate._tag).toBe("Failure");
        expect(idbWrites).toEqual([]);

        failQuarantine = false;
        yield* idbStore.update((catalog) => ({
          ...catalog,
          disabledEnvironmentIds: [EnvironmentId.make("fresh")],
        }));
        expect(idbQuarantined).toHaveLength(1);
        expect(idbWrites).toHaveLength(1);
        expect(decodeCatalog(idbWrites[0]!).targets).toHaveLength(1);
      }),
  );
});

const fixedHandle = (database: IDBDatabase) => ({
  get: Effect.succeed(database),
  invalidate: () => Effect.void,
});

describe("thread cache IndexedDB accounting", () => {
  it("does not reopen storage for background maintenance after the owning runtime closes", async () => {
    const transaction = vi.fn();
    const controller = new AbortController();
    const backend = ConnectionStorage.makeThreadCacheBackend(
      fixedHandle({ transaction } as unknown as IDBDatabase),
      controller.signal,
    );
    controller.abort();
    await expect(backend.readIndex(EnvironmentId.make("env"))).rejects.toBeDefined();
    expect(transaction).not.toHaveBeenCalled();
  });

  it("counts legacy snapshots without decoding their histories and preserves the environment boundary", async () => {
    const bound = vi.fn(() => ({}));
    vi.stubGlobal("IDBKeyRange", { bound });
    const request = <A>(result: A) => {
      const next = Object.assign(new EventTarget(), { result, error: null });
      queueMicrotask(() => next.dispatchEvent(new Event("success")));
      return next;
    };
    const cursor = Object.assign(new EventTarget(), { result: null as unknown });
    const rows = [
      { key: "env:old", value: "history" },
      { key: "env:old#preview", value: { version: 1, preview: null } },
    ];
    const advance = () =>
      queueMicrotask(() => {
        const row = rows.shift();
        cursor.result = row ? { ...row, continue: advance } : null;
        cursor.dispatchEvent(new Event("success"));
      });
    const database = {
      transaction: () => ({
        objectStore: () => ({
          get: () => request(undefined),
          openCursor: () => {
            advance();
            return cursor;
          },
        }),
      }),
    } as unknown as IDBDatabase;
    const backend = ConnectionStorage.makeThreadCacheBackend(fixedHandle(database));
    const index = await backend.readIndex(EnvironmentId.make("env"));
    expect(Object.keys(index.entries)).toEqual(["env:old"]);
    expect(index.entries["env:old"]!.bytes).toBeGreaterThan("history".length);
    expect(bound).toHaveBeenCalledWith("env:", "env:\uffff");
  });

  it("rejects an aborted snapshot/index commit so quota failures cannot be reported as successful", async () => {
    const transaction = Object.assign(new EventTarget(), {
      error: new DOMException("Quota exceeded", "QuotaExceededError"),
      objectStore: () => ({
        delete: vi.fn(),
        put: () => queueMicrotask(() => transaction.dispatchEvent(new Event("abort"))),
      }),
    });
    const database = { transaction: () => transaction } as unknown as IDBDatabase;
    const backend = ConnectionStorage.makeThreadCacheBackend(fixedHandle(database));
    await expect(
      backend.commit(
        EnvironmentId.make("env"),
        {
          version: 1,
          clock: 1,
          entries: {},
        },
        ["env:old"],
        {
          key: "env:new",
          snapshot: "new",
          preview: null,
        },
      ),
    ).rejects.toThrow("QuotaExceededError");
  });
});

describe("ConnectionStorage.makeCatalogBackend", () => {
  it.effect("does not fill remaining storage with backup copies when the replacement fails", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const damaged = "{partial";
      let rows = new Map([["document", damaged]]);
      let full = true;
      const database = {
        transaction: () => {
          const staged = new Map(rows);
          let replacing = false;
          const put = (value: string, key: string) => {
            if (key === "document") replacing = true;
            staged.set(key, value);
          };
          const tx = Object.assign(new EventTarget(), {
            error: null as DOMException | null,
            objectStore: () => ({
              get: (key: string) => {
                const request = Object.assign(new EventTarget(), { result: staged.get(key) });
                queueMicrotask(() => request.dispatchEvent(new Event("success")));
                return request;
              },
              add: put,
              put,
            }),
          });
          queueMicrotask(() =>
            queueMicrotask(() => {
              if (replacing && full) {
                tx.error = new DOMException("Quota exceeded", "QuotaExceededError");
                tx.dispatchEvent(new Event("abort"));
              } else {
                rows = staged;
                tx.dispatchEvent(new Event("complete"));
              }
            }),
          );
          return tx;
        },
      } as unknown as IDBDatabase;
      const store = yield* ConnectionStorage.makeCatalogStore({
        ...ConnectionStorage.makeCatalogBackend(fixedHandle(database)),
        onUnreadable: () => {},
      });
      const save = store.update((doc) => doc);
      expect((yield* Effect.flip(save)).message).toContain("QuotaExceededError");
      expect([...rows]).toEqual([["document", damaged]]);
      full = false;
      yield* save;
      expect(decodeCatalog(rows.get("document")!)).toEqual(emptyCatalog);
      expect([...rows.values()].filter((value) => value === damaged)).toEqual([damaged]);
    }),
  );

  it.effect("reports a closed IndexedDB connection as a typed read and write failure", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const database = {
        transaction: () => {
          throw new DOMException("The database connection is closing.", "InvalidStateError");
        },
      } as unknown as IDBDatabase;
      const backend = ConnectionStorage.makeCatalogBackend(fixedHandle(database));

      const readError = yield* Effect.flip(backend.read);
      const writeError = yield* Effect.flip(backend.write("{}"));

      expect(readError).toBeInstanceOf(ConnectionTransientError);
      expect(readError.message).toContain("The database connection is closing.");
      expect(writeError).toBeInstanceOf(ConnectionTransientError);
    }),
  );

  it.effect("fails writes when desktop secure storage declines the catalog", () =>
    Effect.gen(function* () {
      const setConnectionCatalog = vi.fn().mockResolvedValue(false);
      vi.stubGlobal("window", {
        desktopBridge: {
          getConnectionCatalog: vi.fn().mockResolvedValue(null),
          setConnectionCatalog,
        },
      });
      const backend = ConnectionStorage.makeCatalogBackend(fixedHandle({} as IDBDatabase));

      const error = yield* backend.write("{}").pipe(Effect.flip);

      expect(error).toBeInstanceOf(ConnectionTransientError);
      expect(error.message).toContain("Desktop secure storage is unavailable");
      expect(setConnectionCatalog).toHaveBeenCalledWith("{}");
    }),
  );

  it.effect("lets a chat's own window read the computers but never save them", () =>
    Effect.gen(function* () {
      const setConnectionCatalog = vi.fn().mockResolvedValue(true);
      vi.stubGlobal("window", {
        desktopBridge: {
          chatWindow: {},
          getConnectionCatalog: vi.fn().mockResolvedValue("saved computers"),
          setConnectionCatalog,
        },
      });
      const backend = ConnectionStorage.makeCatalogBackend(fixedHandle({} as IDBDatabase));

      expect(yield* backend.read).toBe("saved computers");
      yield* backend.write("{}");

      expect(setConnectionCatalog).not.toHaveBeenCalled();
    }),
  );

  it.effect("keeps every change a chat's own window makes until it closes", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {
        desktopBridge: {
          chatWindow: {},
          getConnectionCatalog: vi.fn().mockResolvedValue(JSON.stringify(emptyCatalog)),
          setConnectionCatalog: vi.fn(),
        },
      });
      const store = yield* ConnectionStorage.makeCatalogStore(
        ConnectionStorage.makeCatalogBackend(fixedHandle({} as IDBDatabase)),
      );
      const [mac, tower] = [EnvironmentId.make("mac"), EnvironmentId.make("tower")];

      yield* store.update((catalog) => ({
        ...catalog,
        disabledEnvironmentIds: [...catalog.disabledEnvironmentIds, mac],
      }));
      yield* store.update((catalog) => ({
        ...catalog,
        disabledEnvironmentIds: [...catalog.disabledEnvironmentIds, tower],
      }));

      expect((yield* store.read).disabledEnvironmentIds).toEqual([mac, tower]);
    }),
  );

  it.effect("fails IndexedDB writes whose commit aborts", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const transaction = Object.assign(new EventTarget(), {
        error: null as DOMException | null,
        objectStore: () => ({
          put: () => {
            // A failed commit aborts the transaction without an "error" event.
            queueMicrotask(() => {
              transaction.error = new DOMException("Quota exceeded", "QuotaExceededError");
              transaction.dispatchEvent(new Event("abort"));
            });
          },
        }),
      });
      const backend = ConnectionStorage.makeCatalogBackend(
        fixedHandle({ transaction: () => transaction } as unknown as IDBDatabase),
      );

      const error = yield* backend.write("{}").pipe(Effect.flip);

      expect(error.message).toContain("QuotaExceededError");
    }),
  );
});

describe("environment cache removal", () => {
  it.effect("fails both removal operations when IndexedDB aborts their commits", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      vi.stubGlobal("IDBKeyRange", { bound: () => ({}) });
      const database = Object.assign(new EventTarget(), {
        transaction: () => {
          const transaction = Object.assign(new EventTarget(), {
            error: new DOMException("Commit aborted", "AbortError"),
            objectStore: () => ({
              get: () => {
                const request = Object.assign(new EventTarget(), {
                  result: { version: 1, clock: 0, entries: {} },
                });
                queueMicrotask(() => request.dispatchEvent(new Event("success")));
                return request;
              },
              put: () => {},
              delete: () => queueMicrotask(() => transaction.dispatchEvent(new Event("abort"))),
              openCursor: () => {
                queueMicrotask(() => transaction.dispatchEvent(new Event("abort")));
                return new EventTarget();
              },
            }),
          });
          return transaction;
        },
        close: vi.fn(),
      }) as unknown as IDBDatabase;
      const openRequest = Object.assign(new EventTarget(), { result: database, error: null });
      vi.stubGlobal("indexedDB", {
        open: () => {
          queueMicrotask(() => openRequest.dispatchEvent(new Event("success")));
          return openRequest;
        },
      });

      const [threadError, refsError] = yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        return [
          yield* Effect.flip(
            cache.removeThread(EnvironmentId.make("env"), ThreadId.make("thread")),
          ),
          yield* Effect.flip(cache.clearVcsRefs(EnvironmentId.make("env"))),
        ] as const;
      }).pipe(Effect.provide(ConnectionStorage.layer));

      expect(threadError.message).toContain("Commit aborted");
      expect(refsError.message).toContain("Commit aborted");
      expect(database.close).toHaveBeenCalledOnce();
    }),
  );
});

describe("IndexedDB connection recovery", () => {
  it.effect("reports an initial open failure from the cache operation", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const open = vi.fn(() => {
        throw new DOMException("Storage is unavailable", "InvalidStateError");
      });
      vi.stubGlobal("indexedDB", { open });

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        expect(open).not.toHaveBeenCalled();
        const error = yield* Effect.flip(
          cache.loadThread(EnvironmentId.make("env"), ThreadId.make("thread")),
        );
        expect(error.message).toContain("Storage is unavailable");
      }).pipe(Effect.provide(ConnectionStorage.layer));

      expect(open).toHaveBeenCalledOnce();
    }),
  );

  it.effect("reopens after a forced close and finalizes the current connection", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const makeDatabase = () =>
        Object.assign(new EventTarget(), {
          close: vi.fn(),
          transaction: () => ({
            objectStore: () => ({
              get: () => {
                const request = Object.assign(new EventTarget(), {
                  result: undefined,
                  error: null,
                });
                queueMicrotask(() => request.dispatchEvent(new Event("success")));
                return request;
              },
            }),
          }),
        }) as unknown as IDBDatabase;
      const first = makeDatabase();
      const second = makeDatabase();
      const databases = [first, second];
      let openCount = 0;
      const open = vi.fn(() => {
        const request = Object.assign(new EventTarget(), {
          result: databases[openCount++],
          error: null,
        });
        queueMicrotask(() => request.dispatchEvent(new Event("success")));
        return request;
      });
      vi.stubGlobal("indexedDB", { open });

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const environmentId = EnvironmentId.make("env");
        const threadId = ThreadId.make("thread");
        expect(Option.isNone(yield* cache.loadThread(environmentId, threadId))).toBe(true);
        expect(open).toHaveBeenCalledTimes(1);

        first.dispatchEvent(new Event("close"));
        const recovered = yield* Effect.all(
          [cache.loadThread(environmentId, threadId), cache.loadThread(environmentId, threadId)],
          { concurrency: 2 },
        );
        expect(recovered.every(Option.isNone)).toBe(true);
        expect(open).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(ConnectionStorage.layer));

      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).toHaveBeenCalledOnce();
    }),
  );
});

describe("IndexedDB connection closed without a close event", () => {
  it.effect("reopens and retries the failing operation once", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const closing = Object.assign(new EventTarget(), {
        close: vi.fn(),
        transaction: () => {
          // Chromium force-closed this connection; this tab never saw "close".
          throw new DOMException("The database connection is closing.", "InvalidStateError");
        },
      }) as unknown as IDBDatabase;
      const fresh = Object.assign(new EventTarget(), {
        close: vi.fn(),
        transaction: () => ({
          objectStore: () => ({
            get: () => {
              const request = Object.assign(new EventTarget(), { result: undefined, error: null });
              queueMicrotask(() => request.dispatchEvent(new Event("success")));
              return request;
            },
          }),
        }),
      }) as unknown as IDBDatabase;
      const databases = [closing, fresh];
      let openCount = 0;
      const open = vi.fn(() => {
        const request = Object.assign(new EventTarget(), {
          result: databases[openCount++],
          error: null,
        });
        queueMicrotask(() => request.dispatchEvent(new Event("success")));
        return request;
      });
      vi.stubGlobal("indexedDB", { open });

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const loaded = yield* cache.loadThread(EnvironmentId.make("env"), ThreadId.make("thread"));
        expect(Option.isNone(loaded)).toBe(true);
        expect(open).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(ConnectionStorage.layer));
    }),
  );
});

describe("browser GitHub routing permissions", () => {
  it.effect("revokes across runtimes before storage events and resists stale catalog writes", () =>
    Effect.gen(function* () {
      const values = new Map<string, string>();
      const localStorage: Storage = {
        get length() {
          return values.size;
        },
        key: (index) => [...values.keys()][index] ?? null,
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
          values.set(key, value);
        },
        removeItem: (key) => {
          values.delete(key);
        },
        clear: () => {
          values.clear();
        },
      };
      const firstBrowser = Object.assign(new EventTarget(), { localStorage });
      const secondBrowser = Object.assign(new EventTarget(), { localStorage });
      const first = ConnectionStorage.makeBrowserGitHubRoutingPermissions(firstBrowser);
      const second = ConnectionStorage.makeBrowserGitHubRoutingPermissions(secondBrowser);
      const entry = {
        target: new PrimaryConnectionTarget({
          environmentId: EnvironmentId.make("first"),
          label: "First",
          httpBaseUrl: "http://localhost:3000",
          wsBaseUrl: "ws://localhost:3000",
        }),
        profile: Option.none(),
        enabled: true,
      };
      const other = {
        ...entry,
        target: new PrimaryConnectionTarget({
          ...entry.target,
          environmentId: EnvironmentId.make("second"),
        }),
      };
      expect(yield* first.get(entry)).toBe("off");
      yield* first.set(entry, "read-write");
      expect(yield* second.get(entry)).toBe("read-write");
      const oldPermissions = Option.getOrThrow(yield* Stream.runHead(first.changes));
      const staleCatalog = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed(
          encodeCatalog({ ...emptyCatalog, githubRoutingPermissions: oldPermissions }),
        ),
        write: () => Effect.void,
      });
      yield* staleCatalog.read;
      const listening = yield* Deferred.make<void>();
      const revoked = yield* Deferred.make<void>();
      yield* second.changes.pipe(
        Stream.runForEach((permissions) =>
          Deferred.succeed(permissions.length > 0 ? listening : revoked, undefined),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(listening);

      yield* first.set(entry, "off");
      expect(yield* second.get(entry)).toBe("off");
      secondBrowser.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
      yield* Deferred.await(revoked);
      yield* second.set(other, "read");
      yield* staleCatalog.update((document) => ({ ...document, accountId: "updated" }));
      expect(yield* second.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      expect(
        yield* ConnectionStorage.makeBrowserGitHubRoutingPermissions(firstBrowser).get(entry),
      ).toBe("off");

      yield* first.set(entry, "read-write");
      yield* second.forget(entry.target.environmentId);
      expect(yield* first.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      vi.spyOn(localStorage, "setItem").mockImplementation(() => {
        throw new Error("Storage unavailable");
      });
      expect(yield* first.set(entry, "read-write").pipe(Effect.flip)).toBeInstanceOf(
        ConnectionTransientError,
      );
      expect(yield* second.get(entry)).toBe("off");
    }).pipe(Effect.scoped),
  );
});

describe("cached thread previews", () => {
  /** A Map-backed IndexedDB with just the calls the cache store makes. */
  const installMemoryIndexedDb = (onRead?: (key: IDBValidKey, ready: () => void) => void) => {
    const stores = new Map<string, Map<IDBValidKey, unknown>>();
    const store = (name: string) => {
      let values = stores.get(name);
      if (!values) stores.set(name, (values = new Map()));
      return values;
    };
    const succeed = <T extends EventTarget>(target: T, type = "success") => {
      queueMicrotask(() => target.dispatchEvent(new Event(type)));
      return target;
    };
    const database = Object.assign(new EventTarget(), {
      close: vi.fn(),
      objectStoreNames: { contains: () => true },
      transaction: (name: string) => {
        const transaction = Object.assign(new EventTarget(), { error: null });
        return Object.assign(transaction, {
          objectStore: () => ({
            get: (key: IDBValidKey) => {
              const request = Object.assign(new EventTarget(), {
                result: store(name).get(key),
                error: null,
              });
              if (onRead) onRead(key, () => succeed(request));
              else succeed(request);
              return request;
            },
            put: (value: unknown, key: IDBValidKey) => {
              store(name).set(key, value);
              succeed(transaction, "complete");
            },
            delete: (key: IDBValidKey) => {
              store(name).delete(key);
              succeed(transaction, "complete");
            },
            openCursor: () => {
              const request = Object.assign(new EventTarget(), { result: null, error: null });
              succeed(request, "success");
              succeed(transaction, "complete");
              return request;
            },
          }),
        });
      },
    });
    vi.stubGlobal("window", {});
    vi.stubGlobal("indexedDB", {
      open: () => succeed(Object.assign(new EventTarget(), { result: database, error: null })),
    });
    return store;
  };

  const emptyList = {
    schemaVersion: 1,
    snapshotSequence: 7,
    projects: [],
    threads: [],
    archivedThreads: [],
  };
  const savedList = (environmentId: EnvironmentId) =>
    JSON.stringify({ schemaVersion: 3, environmentId, snapshot: emptyList });

  it.effect("publishes the saved lists together when the smaller one finishes reading first", () =>
    Effect.gen(function* () {
      const small = EnvironmentId.make("small");
      const large = EnvironmentId.make("large");
      const events: string[] = [];
      const store = installMemoryIndexedDb((key, ready) => {
        if (key === small) return ready();
        setImmediate(() => {
          events.push("both read");
          ready();
        });
      });
      for (const id of [small, large]) store("shell").set(id, savedList(id));
      const lists = yield* Persistence.EnvironmentCacheStore.pipe(
        Effect.flatMap((cache) =>
          Effect.forEach(
            [small, large],
            (id) =>
              cache.loadShell(id).pipe(Effect.tap(() => Effect.sync(() => events.push("show")))),
            { concurrency: "unbounded" },
          ),
        ),
        Effect.provide(ConnectionStorage.layer),
      );
      expect(lists.every(Option.isSome)).toBe(true);
      expect(events).toEqual(["both read", "show", "show"]);
    }),
  );

  it.effect("closing one computer during its read releases the other saved list", () =>
    Effect.gen(function* () {
      const remaining = EnvironmentId.make("remaining");
      const closing = EnvironmentId.make("closing");
      const started = yield* Deferred.make<void>();
      const otherStarted = yield* Deferred.make<void>();
      const store = installMemoryIndexedDb((key, ready) => {
        if (key === closing) Deferred.doneUnsafe(started, Effect.void);
        else {
          ready();
          Deferred.doneUnsafe(otherStarted, Effect.void);
        }
      });
      store("shell").set(remaining, savedList(remaining));
      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const read = yield* Effect.forkChild(cache.loadShell(closing));
        yield* Deferred.await(started);
        const other = yield* Effect.forkChild(cache.loadShell(remaining));
        yield* Deferred.await(otherStarted);
        yield* Fiber.interrupt(read);
        expect(Option.getOrThrow(yield* Fiber.join(other))).toEqual(emptyList);
      }).pipe(Effect.provide(ConnectionStorage.layer));
    }),
  );

  it.effect("returns the saved list while the project icons are still being read", () =>
    Effect.gen(function* () {
      const store = installMemoryIndexedDb();
      const environmentId = EnvironmentId.make("env");
      store("shell").set(environmentId, savedList(environmentId));
      const finished: string[] = [];
      // The in-memory database answers in microtasks. Hold the icon read for another task.
      const icons = vi.spyOn(projectFaviconCache, "hydrate").mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            setImmediate(() => {
              finished.push("icons");
              resolve();
            });
          }),
      );
      const saved = yield* Persistence.EnvironmentCacheStore.pipe(
        Effect.flatMap((cache) => cache.loadShell(environmentId)),
        Effect.provide(ConnectionStorage.layer),
      );
      finished.push("list");
      expect(Option.getOrThrow(saved)).toEqual(emptyList);
      yield* Effect.promise(() => icons.mock.results[0]!.value);
      expect(finished).toEqual(["list", "icons"]);
    }),
  );

  it.effect("reads the saved chat list with the compiled decoder, and drops a broken one", () =>
    Effect.gen(function* () {
      const store = installMemoryIndexedDb();
      const environmentId = EnvironmentId.make("env");
      const at = "2026-06-20T00:00:00.000Z";
      const text = JSON.stringify({
        schemaVersion: 3,
        environmentId,
        snapshot: {
          schemaVersion: 1,
          snapshotSequence: 7,
          projects: [],
          threads: Array.from({ length: 3 }, (_, index) => ({
            id: `chat-${index}`,
            projectId: "project",
            title: `Chat ${index}`,
            providerInstanceId: "codex",
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              rootThreadId: `chat-${index}`,
              parentThreadId: null,
              relationshipToParent: null,
            },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            latestRunId: null,
            activeRunId: null,
            status: "idle",
            pendingRuntimeRequest: null,
            latestVisibleMessage: null,
            latestUserMessageAt: null,
            hasActionableProposedPlan: false,
            itemCount: 0,
            visibleItemCount: 0,
            createdAt: at,
            updatedAt: at,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          })),
          archivedThreads: [],
        },
      });
      const { snapshot } = yield* readSavedListWithSchema(text);
      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        yield* cache.saveShell(environmentId, snapshot);
        compiledReads.results.length = 0;
        expect(Option.getOrThrow(yield* cache.loadShell(environmentId))).toEqual(snapshot);
        expect(snapshot.threads).toHaveLength(3);
        // One the compiled decoder refuses would go through the slow one after all.
        expect(compiledReads.results).toEqual(["read"]);

        const saved = store("shell").get(environmentId) as string;
        store("shell").set(environmentId, saved.replace('"chat-1"', "1"));
        expect(Option.isNone(yield* cache.loadShell(environmentId))).toBe(true);
        expect(store("shell").has(environmentId)).toBe(false);
        store("shell").set(environmentId, saved.slice(0, -5));
        expect(Option.isNone(yield* cache.loadShell(environmentId))).toBe(true);
      }).pipe(Effect.provide(ConnectionStorage.layer));
    }),
  );

  it.effect("reads the last message of a thread cached before previews, then keeps it", () =>
    Effect.gen(function* () {
      const store = installMemoryIndexedDb();
      vi.stubGlobal("IDBKeyRange", { bound: () => ({}) });
      const environmentId = EnvironmentId.make("env");
      const threadId = ThreadId.make("thread");
      const item = (type: string, text: string) => ({ item: { type, text } });
      store("thread").set(
        "env:thread",
        JSON.stringify({
          schemaVersion: 1,
          environmentId,
          threadId,
          snapshot: {
            projection: {
              visibleTurnItems: [
                item("user_message", "Make it faster"),
                item("assistant_message", "Profiled it; the sidebar decoded whole chats."),
                item("command_execution", "ls"),
              ],
            },
          },
        }),
      );
      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const expected = {
          role: "assistant",
          text: "Profiled it; the sidebar decoded whole chats.",
        };
        expect(yield* cache.loadThreadPreview!(environmentId, threadId)).toEqual(
          Option.some(expected),
        );
        // Kept beside the thread: later reads no longer need the thread body.
        store("thread").delete("env:thread");
        expect(yield* cache.loadThreadPreview!(environmentId, threadId)).toEqual(
          Option.some(expected),
        );
        yield* cache.removeThread(environmentId, threadId);
        expect(Option.isNone(yield* cache.loadThreadPreview!(environmentId, threadId))).toBe(true);
      }).pipe(Effect.provide(ConnectionStorage.layer));
    }),
  );

  it.effect("keeps the sizes and last reads of the other chats when one is deleted", () =>
    Effect.gen(function* () {
      const store = installMemoryIndexedDb();
      const environmentId = EnvironmentId.make("env");
      const kept = { bytes: 40, usedAt: 7 };
      store("thread").set("env:gone", "history");
      store("thread").set("env:gone#preview", { version: 1, preview: null });
      store("thread").set("env:#cache-index", {
        version: 1,
        clock: 8,
        entries: { "env:kept": kept, "env:gone": { bytes: 30, usedAt: 8 } },
      });
      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        yield* cache.removeThread(environmentId, ThreadId.make("gone"));
      }).pipe(Effect.provide(ConnectionStorage.layer));
      expect([...store("thread")]).toEqual([
        ["env:#cache-index", { version: 1, clock: 8, entries: { "env:kept": kept } }],
      ]);
    }),
  );

  it("finds the last user or assistant message in decoded or plain items", () => {
    expect(
      ConnectionStorage.lastMessagePreviewFromItems([
        { item: { type: "assistant_message", text: "earlier" } },
        { item: { type: "user_message", text: "  " } },
        { item: { type: "user_message", text: "latest" } },
        { item: { type: "dynamic_tool" } },
      ]),
    ).toEqual({ role: "user", text: "latest" });
    expect(
      ConnectionStorage.lastMessagePreviewFromItems([
        { item: { type: "assistant_message", text: "earlier" } },
        {
          item: {
            type: "user_message",
            text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
            attachments: [{ type: "image" }, { type: "image" }],
          },
        },
      ]),
    ).toEqual({ role: "user", text: "2 attachments" });
    expect(ConnectionStorage.lastMessagePreviewFromItems(undefined)).toBeNull();
  });

  it.effect("persists and clears the last good route per environment", () =>
    Effect.gen(function* () {
      installMemoryIndexedDb();
      vi.stubGlobal("IDBKeyRange", { bound: () => ({}) });
      const environmentId = EnvironmentId.make("env-remote");
      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        expect(Option.isNone(yield* cache.loadLastRoute!(environmentId))).toBe(true);
        yield* cache.saveLastRoute!(environmentId, "relay:env-remote");
        expect(yield* cache.loadLastRoute!(environmentId)).toEqual(Option.some("relay:env-remote"));
        yield* cache.clear(environmentId);
        expect(Option.isNone(yield* cache.loadLastRoute!(environmentId))).toBe(true);
      }).pipe(Effect.provide(ConnectionStorage.layer));
    }),
  );
});
