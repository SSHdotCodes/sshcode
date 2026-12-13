// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone benchmark creates synthetic SQLite histories.
// Run with node scripts/performance/opencode-usage.ts [--busy] from the repository root.
import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimers from "node:timers";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { readOpenCodeUsage } from "../../packages/provider-opencode/src/server/usage.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const busy = process.argv.includes("--busy");

// A worker response and an extra scheduler yield can each queue behind
// unrelated server activity. Simulate half a millisecond of work per turn.
function occupyServer() {
  let turns = 0;
  const tick = () => {
    const end = performance.now() + 0.5;
    do {
      JSON.stringify({ turns, end });
    } while (performance.now() < end);
    turns++;
    timer = NodeTimers.setImmediate(tick);
  };
  let timer = NodeTimers.setImmediate(tick);
  return () => {
    NodeTimers.clearImmediate(timer);
    return turns;
  };
}

const measure = Effect.fnUntraced(function* (size: number, bytes: number, recent: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-usage-" });
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(path.join(directory, "opencode.db"))),
    (connection) => Effect.sync(() => connection.close()),
  );
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
    CREATE INDEX session_message_time_created_idx ON session_message(time_created);
    BEGIN;
  `);
  const insert = db.prepare("INSERT INTO session_message VALUES (?, 'session', ?, ?, ?)");
  const data = encode({
    modelID: "fixture",
    tokens: { input: 100, output: 20 },
    body: "x".repeat(bytes),
  });
  const start = size - recent;
  let expected = 0;
  for (let i = 0; i < size; i++) {
    const kind = i % 5 === 0 ? "user" : "assistant";
    insert.run(String(i), kind, i, data);
    if (i >= start && kind === "assistant") expected++;
  }
  db.exec("COMMIT");
  const ms: number[] = [];
  const turns: number[] = [];
  for (let sample = 0; sample <= 9; sample++) {
    const stop = busy ? occupyServer() : undefined;
    const before = performance.now();
    const result = yield* readOpenCodeUsage(directory, start).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (!stop) return;
          const count = stop();
          if (sample > 0) turns.push(count);
        }),
      ),
    );
    const elapsed = performance.now() - before;
    NodeAssert.equal(result.error, false);
    NodeAssert.equal(result.files[0]?.records.length, expected);
    if (sample > 0) ms.push(Math.round(elapsed * 10) / 10);
  }
  ms.sort((a, b) => a - b);
  return { size, bytes, recent, expected, p50: ms[4], p90: ms[8], ms, ...(busy ? { turns } : {}) };
});

for (const [size, bytes, recent] of [
  [16_384, 512, 16_384],
  [16_384, 512, 128],
  [1_024, 65_536, 1_024],
] as const) {
  const result = await Effect.runPromise(
    measure(size, bytes, recent).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  console.log(encode(result));
}
