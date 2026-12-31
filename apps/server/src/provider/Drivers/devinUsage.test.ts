// @effect-diagnostics-next-line nodeBuiltinImport:off - the fixture is a real SQLite file in a temp folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - fixture paths only.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { makeDevinUsageReader, readDevinUsage } from "./devinUsage.ts";
import { registryDatabaseUsage } from "./registryDatabaseUsage.ts";

const decodeConfig = Schema.decodeUnknownSync(AcpRegistrySettings);
const SECOND = 1795052675;

function makeDatabase(dataHome: string) {
  const dir = NodePath.join(dataHome, "devin", "cli");
  NodeFS.mkdirSync(dir, { recursive: true });
  const db = new NodeSqlite.DatabaseSync(NodePath.join(dir, "sessions.db"));
  db.exec(`CREATE TABLE message_nodes (
    row_id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    node_id INTEGER NOT NULL,
    parent_node_id INTEGER,
    chat_message TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    metadata TEXT
  )`);
  const insert = db.prepare(
    "INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (?, ?, ?, ?)",
  );
  const reply = (model: string, metrics: Record<string, unknown>) =>
    JSON.stringify({
      role: "assistant",
      content: "hidden",
      metadata: { generation_model: model, metrics },
    });
  insert.run("session-a", 1, JSON.stringify({ role: "user", content: "hi" }), SECOND);
  insert.run(
    "session-a",
    2,
    reply("swe-2-high", {
      input_tokens: 12298,
      output_tokens: 548,
      cache_read_tokens: 1216,
      cache_creation_tokens: null,
    }),
    SECOND + 5,
  );
  insert.run(
    "session-b",
    7,
    reply("swe-2-max", { input_tokens: 40, output_tokens: 156, cache_read_tokens: 62208 }),
    SECOND + 60,
  );
  // An old reply outside the window.
  insert.run(
    "session-b",
    3,
    reply("swe-2-max", { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 }),
    SECOND - 86_400,
  );
  db.close();
}

function instance(agentId: string, dataHome: string) {
  return {
    instanceId: ProviderInstanceId.make(`registry-${agentId}`),
    configured: true,
    config: decodeConfig({ agentId }),
    environment: { XDG_DATA_HOME: dataHome },
  };
}

describe("devinUsageReader", () => {
  it.effect("reads each Devin reply's tokens and model, only for Devin instances", () =>
    Effect.gen(function* () {
      const dataHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "devin-usage-"));
      makeDatabase(dataHome);
      const reader = makeDevinUsageReader();
      if (reader.kind !== "scan") throw new Error("Devin usage is a scan reader");
      const scans = yield* reader.scan({
        instances: [instance("devin", dataHome), instance("qwen-code", dataHome)],
        settings: {} as never,
        windowStartMs: (SECOND - 3600) * 1000,
        retentionCutoffMs: (SECOND - 3600) * 1000,
        awaitRefresh: true,
      });
      expect(scans).toHaveLength(1);
      // The account column names the plan, not the instance id.
      expect(scans[0]!.displayName).toBe("Devin");
      const records = scans[0]!.files![0]!.records;
      expect(records.map((record) => [record.model, record.sessionId, record.timestampMs])).toEqual(
        [
          ["swe-2-high", "session-a", (SECOND + 5) * 1000],
          ["swe-2-max", "session-b", (SECOND + 60) * 1000],
        ],
      );
      expect(records[0]!.provider).toBe("devin");
      expect(records[0]!.totals).toEqual({
        uncachedInputTokens: 12298,
        cachedInputTokens: 1216,
        cacheCreationTokens: 0,
        outputTokens: 548,
        reasoningTokens: 0,
      });
      expect(new Set(records.map((record) => record.dedupeKey)).size).toBe(2);
      NodeFS.rmSync(dataHome, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("matches a full read after a chat is deleted or the last reply is completed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const second = NodePath.join(home, "another");
      makeDatabase(home);
      makeDatabase(second);
      const scan = (reader: ReturnType<typeof makeDevinUsageReader>, awaitRefresh = true) => {
        if (reader.kind !== "scan") throw new Error("Expected Devin's database reader");
        return reader.scan({
          instances: [
            instance("devin", home),
            { ...instance("devin", second), instanceId: ProviderInstanceId.make("other") },
          ],
          settings: {} as never,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh,
        });
      };
      const reader = makeDevinUsageReader();
      const before = yield* scan(reader);
      const change = (dir: string, query: string) => {
        const db = new NodeSqlite.DatabaseSync(NodePath.join(dir, "devin", "cli", "sessions.db"));
        try {
          db.exec(query);
        } finally {
          db.close();
        }
      };
      const append = `INSERT INTO message_nodes (session_id, node_id, chat_message, created_at)
        VALUES ('new', 1, '{"metadata":{"metrics":{"output_tokens":8}}}', ${SECOND + 300})`;
      change(home, `DELETE FROM message_nodes WHERE session_id = 'session-a'; ${append}`);
      change(
        second,
        `UPDATE message_nodes SET chat_message = json_set(chat_message,
        '$.metadata.metrics.output_tokens', 123) WHERE row_id = 4; ${append}`,
      );
      const cached = yield* scan(reader, false);
      const refreshed = yield* scan(reader);
      expect(refreshed).toEqual(yield* scan(makeDevinUsageReader()));
      expect(cached.map((source) => source.files)).toEqual(before.map((source) => source.files));
      expect(cached.every((source) => source.refreshing)).toBe(true);
      change(
        second,
        `UPDATE message_nodes SET chat_message = json_set(chat_message,
        '$.metadata.metrics.output_tokens', 27) WHERE row_id = 2`,
      );
      expect(yield* scan(reader)).toEqual(yield* scan(makeDevinUsageReader()));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reads a database again only after Devin wrote to it, not after its own read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      makeDatabase(home);
      // As a stopped Devin leaves it: the last writes still in the log, nobody has it open.
      const file = NodePath.join(home, "devin", "cli", "sessions.db");
      const db = new NodeSqlite.DatabaseSync(file);
      db.exec("PRAGMA journal_mode = WAL; UPDATE message_nodes SET created_at = created_at + 1");
      for (const part of [file, `${file}-wal`]) NodeFS.copyFileSync(part, `${part}.kept`);
      db.close();
      for (const part of [file, `${file}-wal`]) NodeFS.renameSync(`${part}.kept`, part);

      const reader = makeDevinUsageReader();
      if (reader.kind !== "scan") throw new Error("Expected Devin's database reader");
      const scan = (awaitRefresh: boolean) =>
        reader.scan({
          instances: [instance("devin", home)],
          settings: {} as never,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh,
        });
      const [first] = yield* scan(true);
      const [again] = yield* scan(false);
      expect(again?.refreshing).toBeUndefined();
      expect(again?.files).toEqual(first?.files);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("goes on where it stopped, with counts that land after a newer reply", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      makeDatabase(home);
      const file = NodePath.join(home, "devin", "cli", "sessions.db");
      const change = (...queries: string[]) => {
        const db = new NodeSqlite.DatabaseSync(file);
        for (const query of queries) db.exec(query);
        db.close();
      };
      const rows = (from: number, count: number) => `INSERT INTO message_nodes
        (session_id, node_id, chat_message, created_at)
        WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM n WHERE i < ${from + count - 1})
        SELECT 'many', i, '{"metadata":{"metrics":{"output_tokens":' || i || '}}}', ${SECOND} + i FROM n`;
      const finish = (
        row: number,
      ) => `UPDATE message_nodes SET chat_message = json_set(chat_message,
        '$.metadata.metrics.input_tokens', 5000) WHERE row_id = ${row}`;
      const full = () => readDevinUsage(file, 0).pipe(Effect.map(({ records }) => records));

      change(rows(100, 700));
      let last = yield* readDevinUsage(file, 0);
      for (const [count, late] of [
        [1, 690],
        [40, 700],
        [600, 740],
        [0, 1300],
      ] as const) {
        change(...(count ? [rows(5000 + late, count)] : []), finish(late));
        const { cursor, records } = last;
        if (cursor === null) throw new Error("Expected a place to go on from");
        last = yield* readDevinUsage(file, 0, { cursor, records });
        expect(last.records).toEqual(yield* full());
      }
      // It did go on: what it had read long before stays as it was.
      change(finish(5));
      last = yield* readDevinUsage(file, 0, { cursor: last.cursor!, records: last.records });
      expect(last.records).toHaveLength((yield* full()).length);
      expect(last.records).not.toEqual(yield* full());
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("remembers its place when something is written while it reads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      makeDatabase(home);
      const file = NodePath.join(home, "devin", "cli", "sessions.db");
      const from: Array<number | undefined> = [];
      const reader = registryDatabaseUsage<number>({
        provider: "devin",
        name: "Devin",
        database: () => Effect.succeed({ dir: NodePath.dirname(file), database: file }),
        read: (_database, previous) =>
          Effect.sync(() => {
            from.push(previous?.cursor);
            NodeFS.appendFileSync(file, "x");
            return { cursor: from.length, records: [] };
          }),
      });
      if (reader.kind !== "scan") throw new Error("Expected a database reader");
      const scan = reader.scan({
        instances: [instance("devin", home)],
        settings: {} as never,
        windowStartMs: 0,
        retentionCutoffMs: 0,
        awaitRefresh: true,
      });
      yield* scan;
      yield* scan;
      yield* scan;
      expect(from).toEqual([undefined, 1, 2]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a read that creates an empty WAL does not start another refresh", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      makeDatabase(home);
      const db = new NodeSqlite.DatabaseSync(NodePath.join(home, "devin", "cli", "sessions.db"));
      try {
        db.exec("PRAGMA journal_mode = WAL");
      } finally {
        db.close();
      }
      const reader = makeDevinUsageReader();
      if (reader.kind !== "scan") throw new Error("Expected Devin's database reader");
      const input = {
        instances: [instance("devin", home)],
        settings: {} as never,
        windowStartMs: 0,
        retentionCutoffMs: 0,
      };
      const first = yield* reader.scan({ ...input, awaitRefresh: true });
      expect(first[0]?.files?.[0]?.records).toHaveLength(3);
      const next = yield* reader.scan({ ...input, awaitRefresh: false });
      expect(next[0]?.refreshing).toBeUndefined();
      expect(next[0]?.files).toEqual(first[0]?.files);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a missing database as no source", () =>
    Effect.gen(function* () {
      const dataHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "devin-usage-none-"));
      const reader = makeDevinUsageReader();
      if (reader.kind !== "scan") throw new Error("Devin usage is a scan reader");
      const scans = yield* reader.scan({
        instances: [instance("devin", dataHome)],
        settings: {} as never,
        windowStartMs: 0,
        retentionCutoffMs: 0,
        awaitRefresh: true,
      });
      expect(scans).toEqual([
        {
          dir: NodePath.join(dataHome, "devin", "cli"),
          instanceId: "registry-devin",
          displayName: "Devin",
          files: null,
        },
      ]);
      NodeFS.rmSync(dataHome, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses cached Devin snapshot across wider windows and marks changed DB as refreshing when not awaiting",
    () =>
      Effect.gen(function* () {
        const dataHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "devin-usage-cache-"));
        makeDatabase(dataHome);
        const reader = makeDevinUsageReader();
        if (reader.kind !== "scan") throw new Error("Devin usage is a scan reader");
        const first = yield* reader.scan({
          instances: [instance("devin", dataHome)],
          settings: {} as never,
          windowStartMs: (SECOND - 3600) * 1000,
          retentionCutoffMs: (SECOND - 3600) * 1000,
          awaitRefresh: true,
        });
        expect(first[0]?.files?.[0]?.records).toHaveLength(2);

        // Widening windowStartMs to 0 still includes the older reply from the full cached snapshot.
        const wider = yield* reader.scan({
          instances: [instance("devin", dataHome)],
          settings: {} as never,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: false,
        });
        expect(wider[0]?.refreshing).toBeUndefined();
        expect(wider[0]?.files?.[0]?.records).toHaveLength(3);

        // Unchanged read with windowStartMs = 0 reuses the exact cached array reference.
        const widerAgain = yield* reader.scan({
          instances: [instance("devin", dataHome)],
          settings: {} as never,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: false,
        });
        expect(widerAgain[0]?.files?.[0]?.records).toBe(wider[0]?.files?.[0]?.records);

        // Append a new reply after the last read.
        const dbPath = NodePath.join(dataHome, "devin", "cli", "sessions.db");
        const db = new NodeSqlite.DatabaseSync(dbPath);
        db.prepare(
          "INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (?, ?, ?, ?)",
        ).run(
          "session-c",
          9,
          JSON.stringify({
            role: "assistant",
            content: "new",
            metadata: {
              generation_model: "swe-2-high",
              metrics: { input_tokens: 10, output_tokens: 5 },
            },
          }),
          SECOND + 120,
        );
        db.close();
        yield* TestClock.adjust("65 seconds");

        const stale = yield* reader.scan({
          instances: [instance("devin", dataHome)],
          settings: {} as never,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: false,
        });
        expect(stale[0]?.refreshing).toBe(true);
        expect(stale[0]?.files?.[0]?.records).toHaveLength(3);

        const fresh = yield* reader.scan({
          instances: [instance("devin", dataHome)],
          settings: {} as never,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: true,
        });
        expect(fresh[0]?.refreshing).toBeUndefined();
        expect(fresh[0]?.files?.[0]?.records).toHaveLength(4);
        NodeFS.rmSync(dataHome, { recursive: true, force: true });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "answers cold non-awaiting Devin scans immediately with refreshing:true and falls back to full scan when DB is replaced",
    () =>
      Effect.gen(function* () {
        const dataHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "devin-usage-cold-"));
        makeDatabase(dataHome);
        const reader = makeDevinUsageReader();
        if (reader.kind !== "scan") throw new Error("Devin usage is a scan reader");

        const cold = yield* reader.scan({
          instances: [instance("devin", dataHome)],
          settings: {} as never,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: false,
        });
        expect(cold[0]?.refreshing).toBe(true);
        expect(cold[0]?.files).toEqual([]);

        const settled = yield* reader.scan({
          instances: [instance("devin", dataHome)],
          settings: {} as never,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: true,
        });
        expect(settled[0]?.refreshing).toBeUndefined();
        expect(settled[0]?.files?.[0]?.records).toHaveLength(3);

        // Replace the database with a different single-row history (anchor no longer matches).
        const dbPath = NodePath.join(dataHome, "devin", "cli", "sessions.db");
        NodeFS.rmSync(dbPath, { force: true });
        const db = new NodeSqlite.DatabaseSync(dbPath);
        db.exec(`CREATE TABLE message_nodes (
          row_id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          node_id INTEGER NOT NULL,
          parent_node_id INTEGER,
          chat_message TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          metadata TEXT
        )`);
        db.prepare(
          "INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (?, ?, ?, ?)",
        ).run(
          "session-replaced",
          1,
          JSON.stringify({
            role: "assistant",
            content: "replaced",
            metadata: {
              generation_model: "swe-2-high",
              metrics: { input_tokens: 7, output_tokens: 3 },
            },
          }),
          SECOND + 300,
        );
        db.close();

        const replaced = yield* reader.scan({
          instances: [instance("devin", dataHome)],
          settings: {} as never,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: true,
        });
        expect(replaced[0]?.files?.[0]?.records.map((r) => r.sessionId)).toEqual([
          "session-replaced",
        ]);
        NodeFS.rmSync(dataHome, { recursive: true, force: true });
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
