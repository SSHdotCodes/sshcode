import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

const openDatabaseAsync = vi.hoisted(() => vi.fn());

vi.mock("expo-sqlite", () => ({ openDatabaseAsync }));

import { makeThreadCacheReader } from "./thread-cache-reader";
import { retainThreadCache } from "./thread-cache-retention";
import * as MobileDatabase from "./mobile-database";

describe("mobile database legacy cache migration", () => {
  it.effect("keeps acquisition failures typed on database operations", () =>
    Effect.scoped(
      Effect.gen(function* () {
        openDatabaseAsync.mockRejectedValueOnce(new Error("SQLite unavailable"));

        const database = yield* MobileDatabase.make;
        const result = yield* Effect.result(database.loadPreferencesJson);

        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "MobileDatabaseError", operation: "open" },
        });
      }),
    ),
  );

  it("maps legacy thread records to their SQLite identity", () => {
    const payload = JSON.stringify({
      schemaVersion: 2,
      environmentId: "environment-1",
      threadId: "thread-1",
      snapshot: {},
    });

    expect(MobileDatabase.decodeLegacyCacheRecord("connection-thread-snapshots", payload)).toEqual({
      environmentId: "environment-1",
      kind: "thread",
      cacheKey: "thread-1",
      schemaVersion: 2,
      payload,
    });
  });

  it("preserves the old shell payload for schema decoding after migration", () => {
    const payload = JSON.stringify({
      schemaVersion: 1,
      environmentId: "environment-1",
      snapshotReceivedAt: "2026-07-01T00:00:00.000Z",
      snapshot: {},
    });

    expect(MobileDatabase.decodeLegacyCacheRecord("shell-snapshots", payload)).toEqual({
      environmentId: "environment-1",
      kind: "shell",
      cacheKey: "snapshot",
      schemaVersion: 1,
      payload,
    });
  });

  it("skips malformed legacy records", () => {
    expect(MobileDatabase.decodeLegacyCacheRecord("connection-vcs-refs", "{not-json")).toBeNull();
    expect(
      MobileDatabase.decodeLegacyCacheRecord(
        "connection-vcs-refs",
        JSON.stringify({ schemaVersion: 1, environmentId: "environment-1" }),
      ),
    ).toBeNull();
  });
});

// Exercise the production SQL against SQLite, including the eviction window functions.
describe("offline pull request cache", () => {
  const environmentId = "cached-environment" as import("@t3tools/contracts").EnvironmentId;
  const otherEnvironment = "other-environment" as import("@t3tools/contracts").EnvironmentId;

  async function sqliteDatabase(userVersion = 1) {
    const { DatabaseSync } = await import("node:sqlite");
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`PRAGMA user_version = ${userVersion}`);
    const database = {
      execAsync: async (sql: string) => {
        sqlite.exec(sql);
      },
      runAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).run(...args),
      getFirstAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).get(...args),
      getAllAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).all(...args),
      withExclusiveTransactionAsync: async (run: (transaction: unknown) => Promise<void>) => {
        await run(database);
      },
      closeAsync: async () => {
        sqlite.close();
      },
    };
    openDatabaseAsync.mockResolvedValueOnce(database);
    return sqlite;
  }

  it.effect("restores saved records and clears them with the environment", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.promise(() => sqliteDatabase());
        const database = yield* MobileDatabase.make;
        yield* database.saveCache(environmentId, "pull-request", "v1:list", 1, '{"entries":[]}');
        yield* database.saveCache(otherEnvironment, "pull-request", "v1:list", 1, "other");
        expect(yield* database.loadCache(environmentId, "pull-request", "v1:list")).toEqual(
          Option.some('{"entries":[]}'),
        );
        yield* database.clearEnvironmentCache(environmentId);
        expect((yield* database.loadCache(environmentId, "pull-request", "v1:list"))._tag).toBe(
          "None",
        );
        expect((yield* database.loadCache(otherEnvironment, "pull-request", "v1:list"))._tag).toBe(
          "Some",
        );
      }),
    ),
  );

  it.effect("returns a bounded iOS transcript before its visit and defers larger UTF-8 rows", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sqlite = yield* Effect.promise(() => sqliteDatabase());
        const database = yield* MobileDatabase.make;
        const boundary = "🦋".repeat(128 * 1024);
        yield* database.saveCache(environmentId, "thread", "chat", 6, boundary, "preview");
        yield* database.saveCache(otherEnvironment, "thread", "chat", 6, boundary + "x");
        const ready = Promise.withResolvers<void>();
        const asyncReads: string[] = [];
        const directReads: (string | null | undefined)[] = [];
        let visits = 0;
        const reader = makeThreadCacheReader(
          {
            getFirstSync(sql: string, ...args: Array<string | number>) {
              const row = sqlite.prepare(sql).get(...args);
              const payload = row?.payload === null ? null : row && String(row.payload);
              directReads.push(payload);
              return payload === undefined ? null : { payload };
            },
            async getFirstAsync(sql: string, ...args: Array<string | number>) {
              asyncReads.push(String(args[0]));
              const row = sqlite.prepare(sql).get(...args);
              return row ? { payload: String(row.payload) } : null;
            },
            async runAsync(sql: string, ...args: Array<string | number>) {
              await ready.promise;
              visits++;
              return sqlite.prepare(sql).run(...args);
            },
          },
          true,
          () => Date.now() + 10_000,
        );
        const read = (id: typeof environmentId, key: string) =>
          Effect.promise(() => reader.read(id, key));
        expect(yield* read(environmentId, "chat")).toBe(boundary);
        expect(yield* read(otherEnvironment, "chat")).toBe(boundary + "x");
        expect(yield* read(environmentId, "missing")).toBeUndefined();
        expect(asyncReads).toEqual([otherEnvironment]);
        expect(directReads).toEqual([boundary, null, undefined]);
        expect(visits).toBe(0);

        // One chat is removed and the other replaced before the queued writes land.
        yield* database.clearEnvironmentCache(environmentId);
        sqlite
          .prepare("UPDATE client_cache SET updated_at = ? WHERE environment_id = ?")
          .run(Date.now() + 30_000, otherEnvironment);
        ready.resolve();
        yield* Effect.promise(reader.flushVisits);
        expect(visits).toBe(2);
        expect(sqlite.prepare("SELECT count(*) AS n FROM client_thread_access").get()?.n).toBe(0);
      }),
    ),
  );

  it.effect("a failed visit does not lose an offline chat or block subsequent visits", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sqlite = yield* Effect.promise(() => sqliteDatabase());
        const database = yield* MobileDatabase.make;
        yield* database.saveCache(environmentId, "thread", "cached", 6, "saved");
        sqlite.exec(`CREATE TRIGGER reject_visit BEFORE INSERT ON client_thread_access
          BEGIN SELECT RAISE(ABORT, 'busy'); END;`);
        expect(yield* database.loadCache(environmentId, "thread", "cached")).toEqual(
          Option.some("saved"),
        );
        yield* database.listCache("thread");
        expect(sqlite.prepare("SELECT count(*) AS n FROM client_thread_access").get()?.n).toBe(0);
        sqlite.exec("DROP TRIGGER reject_visit");
        expect(yield* database.loadCache(environmentId, "thread", "cached")).toEqual(
          Option.some("saved"),
        );
        yield* database.listCache("thread");
        expect(sqlite.prepare("SELECT count(*) AS n FROM client_thread_access").get()?.n).toBe(1);
      }),
    ),
  );

  it.effect(
    "reads a new preview without parsing the transcript and records visits without rewriting it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sqlite = yield* Effect.promise(() => sqliteDatabase(2));
          const database = yield* MobileDatabase.make;
          const preview = '{"first":"🦋"}';
          const full = JSON.stringify({ history: "older".repeat(100_000) });
          yield* database.saveCache(environmentId, "thread", "chat", 6, full, preview);
          let parses = 0;
          sqlite.function("json_valid", () => {
            parses++;
            return 0;
          });
          sqlite.exec(`CREATE TRIGGER forbid_rewrite BEFORE UPDATE ON client_cache
            BEGIN SELECT RAISE(ABORT, 'opened chat rewrote the transcript'); END;`);
          expect(yield* database.loadCache(environmentId, "thread", "chat", "firstScreen")).toEqual(
            Option.some(preview),
          );
          expect(parses).toBe(0);
          expect(yield* database.loadCache(environmentId, "thread", "chat")).toEqual(
            Option.some(full),
          );
          const usage = (yield* database.inspectCaches).find((row) => row.kind === "thread");
          expect(usage?.payloadBytes).toBe(new TextEncoder().encode(full + preview).byteLength);
          sqlite.exec("DROP TRIGGER forbid_rewrite");
          yield* database.saveCache(otherEnvironment, "thread", "chat", 6, full, "other");
          yield* database.saveCache(environmentId, "thread", "chat", 6, full, "newer");
          expect(yield* database.loadCache(environmentId, "thread", "chat", "firstScreen")).toEqual(
            Option.some("newer"),
          );
          yield* database.clearEnvironmentCache(environmentId);
          expect(yield* database.loadCache(environmentId, "thread", "chat", "firstScreen")).toEqual(
            Option.none(),
          );
          expect(
            yield* database.loadCache(otherEnvironment, "thread", "chat", "firstScreen"),
          ).toEqual(Option.some("other"));
          yield* database.clearAllCaches;
          expect(sqlite.prepare("SELECT count(*) AS n FROM client_thread_access").get()?.n).toBe(0);
        }),
      ),
  );

  it.effect(
    "reads only the atomically saved first screen and preserves the complete offline copy",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.promise(() => sqliteDatabase());
          const database = yield* MobileDatabase.make;
          const first = '{"threadId":"one","snapshotSequence":2}';
          const full = JSON.stringify({ firstScreen: first, history: "older".repeat(100_000) });
          yield* database.saveCache(environmentId, "thread", "one", 6, full);
          expect(yield* database.loadCache(environmentId, "thread", "one", "firstScreen")).toEqual(
            Option.some(first),
          );
          expect(
            yield* database.loadCache(otherEnvironment, "thread", "one", "firstScreen"),
          ).toEqual(Option.none());
          expect(yield* database.loadCache(environmentId, "thread", "two", "firstScreen")).toEqual(
            Option.none(),
          );
          expect(yield* database.loadCache(environmentId, "thread", "one")).toEqual(
            Option.some(full),
          );
          yield* database.saveCache(environmentId, "thread", "one", 6, '{"snapshotSequence":3}');
          expect(yield* database.loadCache(environmentId, "thread", "one", "firstScreen")).toEqual(
            Option.some('{"snapshotSequence":3}'),
          );
          yield* database.saveCache(environmentId, "thread", "one", 6, "invalid");
          expect(yield* database.loadCache(environmentId, "thread", "one", "firstScreen")).toEqual(
            Option.none(),
          );
          yield* database.removeCache(environmentId, "thread", "one");
          expect(yield* database.loadCache(environmentId, "thread", "one", "firstScreen")).toEqual(
            Option.none(),
          );
        }),
      ),
  );

  it.effect(
    "expires old records and bounds count and payload size without evicting other cache kinds",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sqlite = yield* Effect.promise(() => sqliteDatabase());
          const database = yield* MobileDatabase.make;
          yield* database.saveCache(environmentId, "thread", "thread", 1, "thread");
          yield* database.saveCache(environmentId, "pull-request", "old", 1, "old");
          sqlite.prepare("UPDATE client_cache SET updated_at = 0 WHERE cache_key = 'old'").run();
          expect((yield* database.loadCache(environmentId, "pull-request", "old"))._tag).toBe(
            "None",
          );
          for (let i = 0; i < 260; i++)
            yield* database.saveCache(environmentId, "pull-request", `page-${i}`, 1, "page");
          expect((yield* database.listCache("pull-request")).length).toBe(256);
          const large = "x".repeat(4 * 1024 * 1024);
          for (let i = 0; i < 10; i++)
            yield* database.saveCache(environmentId, "pull-request", `diff-${i}`, 1, large);
          const summary = yield* database.inspectCaches;
          const prs = summary.find((row) => row.kind === "pull-request");
          expect(prs?.payloadBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
          expect(prs?.recordCount).toBeLessThanOrEqual(256);
          expect((yield* database.loadCache(environmentId, "thread", "thread"))._tag).toBe("Some");
          yield* database.saveCache(environmentId, "pull-request", "oversized", 1, large + "x");
          expect((yield* database.loadCache(environmentId, "pull-request", "oversized"))._tag).toBe(
            "None",
          );
        }),
      ),
  );
  it.effect("bounds thread caches with LRU eviction while retaining the open chat", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.promise(() => sqliteDatabase());
        const database = yield* MobileDatabase.make;
        const releaseFirst = retainThreadCache(environmentId, "thread-0");
        const releaseSecond = retainThreadCache(environmentId, "thread-0");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            releaseFirst();
            releaseSecond();
          }),
        );
        for (let index = 0; index < 100; index++) {
          yield* database.saveCache(
            environmentId,
            "thread",
            `thread-${index}`,
            1,
            `payload-${index}`,
          );
        }
        // Reading an old chat makes it recent; the next oldest unprotected chat goes.
        yield* database.loadCache(environmentId, "thread", "thread-1");
        releaseFirst();
        yield* database.saveCache(otherEnvironment, "thread", "thread-100", 1, "other");
        expect((yield* database.listCache("thread")).length).toBe(100);
        expect((yield* database.loadCache(environmentId, "thread", "thread-2"))._tag).toBe("None");
        expect((yield* database.loadCache(environmentId, "thread", "thread-1"))._tag).toBe("Some");
        // Inspect the pinned record without refreshing its LRU position.
        expect(yield* database.listCache("thread")).toContain("payload-0");
        releaseSecond();
        yield* database.saveCache(otherEnvironment, "thread", "thread-101", 1, "new");
        expect((yield* database.loadCache(environmentId, "thread", "thread-0"))._tag).toBe("None");
      }),
    ),
  );

  it.effect("bounds thread payload bytes without evicting the open chat or other cache kinds", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.promise(() => sqliteDatabase());
        const database = yield* MobileDatabase.make;
        const release = retainThreadCache(environmentId, "open");
        yield* Effect.addFinalizer(() => Effect.sync(release));
        const payload = "é".repeat(4 * 1024 * 1024);
        yield* database.saveCache(environmentId, "thread", "open", 1, "open chat");
        yield* database.saveCache(environmentId, "shell", "shell", 1, "shell");
        for (let index = 0; index < 9; index++) {
          yield* database.saveCache(environmentId, "thread", `large-${index}`, 1, payload);
        }
        const summary = (yield* database.inspectCaches).find((row) => row.kind === "thread");
        expect(summary?.payloadBytes).toBeLessThanOrEqual(64 * 1024 * 1024);
        expect(yield* database.loadCache(environmentId, "thread", "open")).toEqual(
          Option.some("open chat"),
        );
        expect(yield* database.loadCache(environmentId, "shell", "shell")).toEqual(
          Option.some("shell"),
        );
        yield* database.saveCache(environmentId, "thread", "oversized", 1, payload + "é");
        expect((yield* database.loadCache(environmentId, "thread", "oversized"))._tag).toBe("None");
        expect((yield* database.loadCache(environmentId, "thread", "large-8"))._tag).toBe("Some");
      }),
    ),
  );
});
