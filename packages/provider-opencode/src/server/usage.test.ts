import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { openCodeUsageReader, readOpenCodeUsage } from "./usage.ts";

/** A writable connection that stays open until the test's scope closes. */
const openDatabase = (filename: string) =>
  Layer.build(NodeSqliteClient.layer({ filename })).pipe(
    Effect.map(Context.get(SqlClient.SqlClient)),
  );

describe("readOpenCodeUsage", () => {
  it.effect(
    "scans instance environments and attributes separate homes without rereading aliases",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-instances-" });
        const instances = [];
        for (const name of ["one", "two"]) {
          const root = path.join(home, name);
          const dir = path.join(root, "storage", "message", name);
          yield* fs.makeDirectory(dir, { recursive: true });
          yield* fs.writeFileString(
            path.join(dir, `${name}.json`),
            JSON.stringify({
              id: name,
              sessionID: name,
              role: "assistant",
              modelID: "model",
              time: { created: 1780000000000 },
              tokens: { input: 10, output: 5 },
            }),
          );
          instances.push({
            instanceId: ProviderInstanceId.make(name),
            displayName: `OpenCode ${name}`,
            configured: true,
            config: undefined,
            environment: { OPENCODE_DATA_DIR: root },
          });
        }
        if (openCodeUsageReader.kind !== "scan") return yield* Effect.die("expected a scan reader");
        const sources = yield* openCodeUsageReader.scan({
          instances: [
            ...instances,
            { ...instances[0]!, instanceId: ProviderInstanceId.make("alias") },
          ],
          settings: DEFAULT_SERVER_SETTINGS,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: false,
        });
        assert.deepStrictEqual(
          sources.map((source) => [
            source.instanceId,
            source.displayName,
            source.files?.flatMap((file) => file.records).length,
          ]),
          [
            ["one", "OpenCode one", 1],
            ["two", "OpenCode two", 1],
          ],
        );
      }).pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(HostProcess.Environment, { OPENCODE_DATA_DIR: "/not-an-instance" }),
      ),
  );
  it.effect("bounds raw history allocations while counting every eligible message once", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-large-test-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe(
        "CREATE TABLE message (id TEXT, session_id TEXT, data TEXT, time_created INTEGER)",
      );
      const sinceMs = 1780000000000;
      const message = {
        role: "assistant",
        modelID: "claude-sonnet-4-5",
        time: { created: sinceMs },
        tokens: { input: 100, output: 20 },
        // Transcript bodies are irrelevant to usage, but can be very large.
        body: "x".repeat(64 * 1024),
      };
      const data = JSON.stringify(message);
      const insert = (rowId: number, id: string, payload: string, created = sinceMs) =>
        db.unsafe(
          "INSERT INTO message (rowid, id, session_id, data, time_created) VALUES (?, ?, ?, ?, ?)",
          [rowId, id, "session-1", payload, created],
        );
      // Sparse IDs, including negative rowids, must not skip records at page boundaries.
      for (let index = 0; index < 130; index++) {
        yield* insert(index * 2 - 10, `msg-${index}`, data);
      }
      yield* insert(300, "old", data, sinceMs - 1);
      yield* insert(301, "user", JSON.stringify({ ...message, role: "user" }));
      yield* insert(302, "invalid", "{invalid");
      yield* insert(303, "msg-0", data);

      let largestRawResult = 0;
      const originalAll = NodeSqlite.StatementSync.prototype.all;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(NodeSqlite.StatementSync.prototype, "all").mockImplementation(function (
            this: NodeSqlite.StatementSync,
            ...params
          ) {
            const rows = originalAll.apply(this, params);
            const rawSize = rows.reduce(
              (size, row) => size + (typeof row.data === "string" ? row.data.length : 0),
              0,
            );
            largestRawResult = Math.max(largestRawResult, rawSize);
            return rows;
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const result = yield* readOpenCodeUsage(dir, sinceMs);
      assert.isFalse(result.error);
      const records = result.files.flatMap((file) => file.records);
      assert.deepStrictEqual(
        records.map((record) => record.dedupeKey),
        Array.from({ length: 130 }, (_, index) => `opencode:msg-${index}`),
      );
      assert.strictEqual(
        records.reduce((total, record) => total + record.totals.uncachedInputTokens, 0),
        13000,
      );
      // The fixture exceeds 8 MiB. No query may retain its complete bodies.
      assert.isAbove(largestRawResult, 0);
      assert.isBelow(largestRawResult, 6 * 1024 * 1024);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "pages through old OpenCode messages with sparse rowids and finds the visible tail",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
        const db = yield* openDatabase(path.join(dir, "opencode.db"));
        yield* db.unsafe(
          "CREATE TABLE message (id TEXT, session_id TEXT, data TEXT, time_created INTEGER)",
        );
        const sinceMs = 1780000000000;
        const data = JSON.stringify({
          role: "assistant",
          modelID: "claude-sonnet-4-5",
          tokens: { input: 100, output: 20 },
        });
        // OpenCode appends, so the history before the window comes first.
        yield* db.unsafe("BEGIN");
        for (let index = 0; index < 305; index++) {
          yield* db.unsafe(
            "INSERT INTO message (rowid, id, session_id, data, time_created) VALUES (?, ?, ?, ?, ?)",
            [index * 10_000 - 10, `msg-${index}`, "session-1", data, sinceMs + index - 300],
          );
        }
        yield* db.unsafe("COMMIT");

        let pageReads = 0;
        let pendingPage = false;
        let backToBack = false;
        const originalAll = NodeSqlite.StatementSync.prototype.all;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(NodeSqlite.StatementSync.prototype, "all").mockImplementation(function (
              this: NodeSqlite.StatementSync,
              ...params
            ) {
              const rows = originalAll.apply(this, params);
              if (this.sourceSQL.includes("SELECT id, session_id, data,")) {
                pageReads++;
                // The reader declines non-WAL databases. A synchronous fallback
                // still needs to let pending server work run between pages.
                if (pendingPage) backToBack = true;
                pendingPage = true;
                queueMicrotask(() => {
                  pendingPage = false;
                });
              }
              return rows;
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const result = yield* readOpenCodeUsage(dir, sinceMs);
        assert.isFalse(result.error);
        assert.deepStrictEqual(
          result.files.flatMap((file) => file.records).map((record) => record.dedupeKey),
          Array.from({ length: 5 }, (_, index) => `opencode:msg-${index + 300}`),
        );
        assert.strictEqual(pageReads, 5, "each page seeks to 64 existing messages");
        assert.isFalse(backToBack);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses only unchanged databases and applies both timestamps before deduplicating",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "usage-snapshot-" });
        const db = yield* openDatabase(path.join(dir, "opencode.db"));
        const other = yield* openDatabase(path.join(dir, "opencode-b.db"));
        const message = (output: number, created: number) =>
          JSON.stringify({
            role: "assistant",
            modelID: "test",
            tokens: { output },
            time: { created },
          });
        for (const store of [db, other]) {
          yield* store.unsafe(
            "CREATE TABLE message (id TEXT, session_id TEXT, data TEXT, time_created INTEGER)",
          );
        }
        yield* db.unsafe("INSERT INTO message VALUES ('shared', 's', ?, 10), ('old', 's', ?, 20)", [
          message(1, 20),
          message(9, 10),
        ]);
        yield* other.unsafe("INSERT INTO message VALUES ('shared', 's', ?, 20)", [message(2, 20)]);
        let pageReads = 0;
        const originalAll = NodeSqlite.StatementSync.prototype.all;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(NodeSqlite.StatementSync.prototype, "all").mockImplementation(function (
              this: NodeSqlite.StatementSync,
              ...params
            ) {
              if (this.sourceSQL.includes("SELECT id, session_id, data,")) pageReads++;
              return originalAll.apply(this, params);
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const values = (since: number) =>
          readOpenCodeUsage(dir, since).pipe(
            Effect.map((result) =>
              result.files.flatMap((file) =>
                file.records.map((record) => record.totals.outputTokens),
              ),
            ),
          );
        assert.deepStrictEqual(yield* values(20), [2]);
        assert.deepStrictEqual(yield* values(0), [1, 9]);
        assert.strictEqual(pageReads, 4);
        assert.deepStrictEqual(yield* values(20), [2]);
        assert.deepStrictEqual(yield* values(0), [1, 9]);
        assert.strictEqual(pageReads, 4);
        yield* db.unsafe("DELETE FROM message WHERE id = 'shared'");
        assert.deepStrictEqual(yield* values(0), [9, 2]);
        assert.strictEqual(pageReads, 5);
        yield* other.unsafe("UPDATE message SET data = ?", [message(3, 20)]);
        assert.deepStrictEqual(yield* values(0), [9, 3]);
        assert.strictEqual(pageReads, 6);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("counts migrated OpenCode messages once and sees subsequent WAL writes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe("PRAGMA journal_mode = WAL");
      yield* db.unsafe("PRAGMA wal_autocheckpoint = 0");
      yield* db.unsafe("CREATE TABLE message (id TEXT, session_id TEXT, data TEXT)");
      const message = {
        id: "msg-1",
        sessionID: "session-1",
        role: "assistant",
        modelID: "claude-sonnet-4-5",
        time: { created: 1780000000000 },
        cost: 0.25,
        tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 30, write: 10 } },
      };
      const insert = (id: string, sessionId: string, data: string) =>
        db.unsafe("INSERT INTO message VALUES (?, ?, ?)", [id, sessionId, data]);
      yield* insert(message.id, message.sessionID, JSON.stringify(message));
      const legacy = path.join(dir, "storage", "message", message.sessionID);
      yield* fileSystem.makeDirectory(legacy, { recursive: true });
      yield* fileSystem.writeFileString(path.join(legacy, "msg-1.json"), JSON.stringify(message));
      const mainThreadStatements = yield* Effect.acquireRelease(
        Effect.sync(() => vi.spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const first = yield* readOpenCodeUsage(dir, 0);
      assert.isFalse(first.error);
      const records = first.files.flatMap((file) => file.records);
      assert.strictEqual(records.length, 1);
      assert.deepStrictEqual(records[0]?.totals, {
        uncachedInputTokens: 100,
        cachedInputTokens: 30,
        cacheCreationTokens: 10,
        outputTokens: 25,
        reasoningTokens: 5,
      });
      assert.strictEqual(records[0]?.reportedCostUsd, 0.25);
      yield* insert(
        "msg-2",
        message.sessionID,
        JSON.stringify({ ...message, id: "msg-2", time: { created: 1780000001000 } }),
      );
      const next = yield* readOpenCodeUsage(dir, 1780000001000);
      assert.isFalse(next.error);
      assert.deepStrictEqual(
        next.files.flatMap((file) => file.records).map((record) => record.dedupeKey),
        ["opencode:msg-2"],
      );
      assert.isAbove(Number((yield* fileSystem.stat(path.join(dir, "opencode.db-wal"))).size), 0);
      assert.isFalse(
        mainThreadStatements.mock.calls.some(([sql]) => /\bFROM message\b/i.test(sql)),
        "WAL history reads must run off the server event loop",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("counts OpenCode 2 compaction requests alongside assistant replies", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe(
        "CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)",
      );
      const created = 1780000000000;
      const model = { id: "big-pickle", providerID: "opencode" };
      const insert = (seq: number, id: string, type: string, data: object) =>
        db.unsafe("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [
          id,
          "session-1",
          type,
          seq,
          created + seq,
          JSON.stringify({ time: { created: created + seq }, ...data }),
        ]);
      yield* insert(1, "user-1", "user", { text: "hello" });
      yield* insert(2, "assistant-1", "assistant", {
        agent: "build",
        model,
        content: [],
        cost: 0.02,
        tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      yield* insert(3, "compaction-1", "compaction", {
        status: "completed",
        reason: "auto",
        model,
        summary: "Summary",
        recent: "",
        cost: 0.5,
        tokens: { input: 40_000, output: 1_500, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      yield* insert(4, "compaction-2", "compaction", {
        status: "running",
        reason: "manual",
        summary: "",
        recent: "",
      });

      const result = yield* readOpenCodeUsage(dir, 0);
      assert.isFalse(result.error);
      const records = result.files.flatMap((file) => file.records);
      assert.deepStrictEqual(
        records.map((record) => [record.dedupeKey, record.model, record.reportedCostUsd]),
        [
          ["opencode:assistant-1", "big-pickle", 0.02],
          ["opencode:compaction-1", "big-pickle", 0.5],
        ],
      );
      assert.deepStrictEqual(records[1]?.totals, {
        uncachedInputTokens: 40_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 1_500,
        reasoningTokens: 0,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads only legacy OpenCode messages written since the window opened", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const sinceMs = 1780000000000;
      const legacy = path.join(dir, "storage", "message", "session-1");
      yield* fileSystem.makeDirectory(legacy, { recursive: true });
      const write = Effect.fn(function* (id: string, mtimeMs: number) {
        const file = path.join(legacy, `${id}.json`);
        yield* fileSystem.writeFileString(
          file,
          JSON.stringify({
            id,
            sessionID: "session-1",
            role: "assistant",
            modelID: "claude-sonnet-4-5",
            // In range, so an old file that was read would produce a record.
            time: { created: sinceMs + 1000 },
            tokens: { input: 100, output: 20 },
          }),
        );
        yield* fileSystem.utimes(file, mtimeMs / 1000, mtimeMs / 1000);
        return file;
      });
      yield* write("msg-old", sinceMs - 60_000);

      const stale = yield* readOpenCodeUsage(dir, sinceMs);
      assert.deepStrictEqual(stale, { files: [], missing: false, error: false });

      const recent = yield* write("msg-new", sinceMs + 60_000);
      const result = yield* readOpenCodeUsage(dir, sinceMs);
      assert.isFalse(result.missing);
      assert.isFalse(result.error);
      assert.deepStrictEqual(
        result.files.map((file) => file.path),
        [recent],
      );
      assert.deepStrictEqual(
        result.files.flatMap((file) => file.records).map((record) => record.dedupeKey),
        ["opencode:msg-new"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("never follows symlinks in the legacy OpenCode store", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const sinceMs = 1780000000000;
      const store = path.join(dir, "storage", "message");
      const session = path.join(store, "session-1");
      yield* fileSystem.makeDirectory(session, { recursive: true });
      const write = Effect.fn(function* (directory: string, id: string, mtimeMs: number) {
        const file = path.join(directory, `${id}.json`);
        yield* fileSystem.writeFileString(
          file,
          JSON.stringify({
            id,
            sessionID: "session-1",
            role: "assistant",
            modelID: "claude-sonnet-4-5",
            time: { created: sinceMs + 1000 },
            tokens: { input: 100, output: 20 },
          }),
        );
        yield* fileSystem.utimes(file, mtimeMs / 1000, mtimeMs / 1000);
        return file;
      });
      const target = yield* write(outside, "msg-linked", sinceMs + 60_000);
      const stale = yield* write(outside, "msg-stale", sinceMs - 60_000);
      yield* fileSystem.symlink(target, path.join(session, "msg-linked.json"));
      yield* fileSystem.symlink(stale, path.join(session, "msg-stale.json"));
      yield* fileSystem.symlink(outside, path.join(store, "session-linked"));
      yield* fileSystem.symlink(store, path.join(session, "cycle"));
      yield* fileSystem.symlink(path.join(outside, "gone.json"), path.join(session, "gone.json"));
      yield* fileSystem.symlink(path.join(session, "loop.json"), path.join(session, "loop.json"));

      // Links alone are not a store, even when one points at a stale message.
      const linksOnly = yield* readOpenCodeUsage(dir, sinceMs);
      assert.deepStrictEqual(linksOnly, { files: [], missing: true, error: false });

      const real = yield* write(session, "msg-real", sinceMs + 60_000);
      const result = yield* readOpenCodeUsage(dir, sinceMs);
      assert.isFalse(result.missing);
      assert.isFalse(result.error);
      assert.deepStrictEqual(
        result.files.map((file) => file.path),
        [real],
      );
      assert.deepStrictEqual(
        result.files.flatMap((file) => file.records).map((record) => record.dedupeKey),
        ["opencode:msg-real"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads a large legacy OpenCode session in directory order", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const session = path.join(dir, "storage", "message", "session-1");
      yield* fileSystem.makeDirectory(session, { recursive: true });
      // More entries than the walk stats at once.
      yield* Effect.forEach(
        Array.from({ length: 600 }, (_, index) => `msg-${index}`),
        (id) =>
          fileSystem.writeFileString(
            path.join(session, `${id}.json`),
            JSON.stringify({
              id,
              sessionID: "session-1",
              role: "assistant",
              modelID: "claude-sonnet-4-5",
              time: { created: 1780000000000 },
              tokens: { input: 100, output: 20 },
            }),
          ),
        { concurrency: 16, discard: true },
      );
      const names = yield* fileSystem.readDirectory(session);

      const result = yield* readOpenCodeUsage(dir, 0);
      assert.isFalse(result.error);
      assert.deepStrictEqual(
        result.files.map((file) => file.path),
        names.map((name) => path.join(session, name)),
      );
      assert.strictEqual(result.files.flatMap((file) => file.records).length, 600);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "returns cached OpenCode records with refreshing:true when a database changes and refreshes on awaitRefresh",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-refresh-" });
        const dbPath = path.join(dir, "opencode.db");
        const db = yield* openDatabase(dbPath);
        yield* db.unsafe(
          "CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, time_created INTEGER, data TEXT)",
        );
        const sinceMs = 1780000000000;
        const insertRow = (id: string, output: number, ts: number) =>
          db.unsafe("INSERT INTO session_message VALUES (?, 's1', 'assistant', ?, ?)", [
            id,
            ts,
            JSON.stringify({ role: "assistant", modelID: "m1", tokens: { input: 10, output } }),
          ]);
        yield* insertRow("m1", 20, sinceMs + 1_000);
        if (openCodeUsageReader.kind !== "scan") return yield* Effect.die("expected scan reader");
        const instance = {
          instanceId: ProviderInstanceId.make("opencode"),
          displayName: "OpenCode",
          configured: true,
          config: undefined,
          environment: { OPENCODE_DATA_DIR: dir },
        };
        const first = yield* openCodeUsageReader.scan({
          instances: [instance],
          settings: DEFAULT_SERVER_SETTINGS,
          windowStartMs: sinceMs,
          retentionCutoffMs: sinceMs,
          awaitRefresh: true,
        });
        assert.strictEqual(first[0]?.refreshing, undefined);
        assert.strictEqual(first[0]?.files?.[0]?.records.length, 1);

        // Mutate DB: non-awaiting scan returns cached snapshot with refreshing:true
        yield* insertRow("m2", 30, sinceMs + 2_000);
        const stale = yield* openCodeUsageReader.scan({
          instances: [instance],
          settings: DEFAULT_SERVER_SETTINGS,
          windowStartMs: sinceMs,
          retentionCutoffMs: sinceMs,
          awaitRefresh: false,
        });
        assert.strictEqual(stale[0]?.refreshing, true);
        assert.strictEqual(stale[0]?.files?.[0]?.records.length, 1);

        // Awaiting scan returns fresh records without refreshing
        const fresh = yield* openCodeUsageReader.scan({
          instances: [instance],
          settings: DEFAULT_SERVER_SETTINGS,
          windowStartMs: sinceMs,
          retentionCutoffMs: sinceMs,
          awaitRefresh: true,
        });
        assert.strictEqual(fresh[0]?.refreshing, undefined);
        assert.strictEqual(fresh[0]?.files?.[0]?.records.length, 2);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
import * as NodeSqlite from "node:sqlite";
