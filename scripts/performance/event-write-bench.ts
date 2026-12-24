// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalDateInEffect:off globalConsoleInEffect:off globalTimers:off preferSchemaOverJson:off - Repeatable benchmark for the SQL behind every stored event.
//
// Replays the events of a finished load run through the real EventSink into a copy of any
// database, and reports statements, main-thread CPU and SQLite time per event. It has no agents,
// sockets or streams, so its numbers move far less than those of the full load test.
//
//   node scripts/performance/subagent-stream-load.ts --keep-dir ...      # makes a recording
//   node scripts/performance/event-write-bench.ts --recording <statev2.sqlite> --db <big.sqlite>
//     [--events 12000] [--writers 60] [--rounds 3] [--work-dir <folder>] [--out <file.json>]
//
// The recording's events after its seed are replayed; `--db` is copied first and never changed.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import {
  EventId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
} from "../../packages/contracts/src/index.ts";
import * as EventSink from "../../apps/server/src/orchestration-v2/EventSink.ts";
import * as EventStore from "../../apps/server/src/orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../apps/server/src/orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../../apps/server/src/persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../apps/server/src/persistence/Sqlite.ts";

const { values: cli } = NodeUtil.parseArgs({
  options: {
    recording: { type: "string" },
    db: { type: "string" },
    events: { type: "string", default: "12000" },
    writers: { type: "string", default: "60" },
    rounds: { type: "string", default: "3" },
    "work-dir": { type: "string" },
    out: { type: "string" },
  },
});
if (!cli.recording || !cli.db) throw new Error("Needs --recording and --db.");
const workDir = cli["work-dir"] ?? NodePath.dirname(NodePath.resolve(cli.db));

// Every statement of the main connection, by its text.
const statementsBySql = new Map<string, { count: number; ms: number; maxMs: number }>();
const probe = new NodeSqlite.DatabaseSync(":memory:");
const prototype = Object.getPrototypeOf(probe.prepare("SELECT 1"));
probe.close();
const labels = new WeakMap<object, string>();
let timing = false;
for (const method of ["run", "all", "get"] as const) {
  const original = prototype[method];
  prototype[method] = function timed(this: NodeSqlite.StatementSync, ...args: unknown[]) {
    if (!timing) return original.apply(this, args);
    const startedAt = performance.now();
    try {
      return original.apply(this, args);
    } finally {
      const ms = performance.now() - startedAt;
      let label = labels.get(this);
      if (label === undefined) {
        const text = this.sourceSQL.replace(/\s+/g, " ").trim();
        label = text.length <= 200 ? text : `${text.slice(0, 130)} … ${text.slice(-60)}`;
        labels.set(this, label);
      }
      const total = statementsBySql.get(label) ?? { count: 0, ms: 0, maxMs: 0 };
      total.count += 1;
      total.ms += ms;
      total.maxMs = Math.max(total.maxMs, ms);
      statementsBySql.set(label, total);
    }
  };
}

const layerFor = (dbPath: string) =>
  EventSink.layer.pipe(
    Layer.provideMerge(EventStore.layerFromOrchestrationEventStore),
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(OrchestrationEventStore.layer),
    Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath)),
    Layer.provide(NodeServices.layer),
  );

const readRecording = Effect.gen(function* () {
  const store = yield* EventStore.EventStoreV2;
  const stored = yield* store.read({}).pipe(
    Stream.filter(({ event }) => !event.id.startsWith("seed-") && !event.id.startsWith("hist-")),
    Stream.runCollect,
  );
  return Array.from(stored);
});

/** The recorded writes of each chat: neighbouring events stored for one reason land together. */
const writesByThread = (stored: ReadonlyArray<OrchestrationV2StoredEvent>, limit: number) => {
  const threads = new Map<string, Array<Array<OrchestrationV2DomainEvent>>>();
  let events = 0;
  let previous: OrchestrationV2StoredEvent | undefined;
  for (const row of stored) {
    if (events >= limit) break;
    if (row.event.type === "thread.created") continue;
    events += 1;
    const writes = threads.get(row.event.threadId) ?? [];
    threads.set(row.event.threadId, writes);
    if (
      previous?.sequence === row.sequence - 1 &&
      previous.event.threadId === row.event.threadId &&
      String(previous.event.occurredAt) === String(row.event.occurredAt)
    )
      writes.at(-1)!.push(row.event);
    else writes.push([row.event]);
    previous = row;
  }
  return { threads: [...threads.values()], events };
};

const copy = (from: string, to: string) => {
  for (const suffix of ["", "-wal", "-shm"]) {
    NodeFS.rmSync(to + suffix, { force: true });
    if (suffix !== "-shm" && NodeFS.existsSync(from + suffix))
      NodeFS.copyFileSync(from + suffix, to + suffix, NodeFS.constants.COPYFILE_FICLONE);
  }
};

const recordingCopy = NodePath.join(workDir, `event-write-bench-recording-${process.pid}.sqlite`);
const target = NodePath.join(workDir, `event-write-bench-${process.pid}.sqlite`);
const remove = (path: string) => {
  for (const suffix of ["", "-wal", "-shm"]) NodeFS.rmSync(path + suffix, { force: true });
};

interface Round {
  readonly eventsPerSec: number;
  readonly cpuUsPerEvent: number;
  readonly sqliteUsPerEvent: number;
  readonly statementsPerEvent: number;
  readonly commits: number;
}

const rounds: Array<Round> = [];
let finalState = "";
try {
  copy(cli.recording, recordingCopy);
  const stored = await Effect.runPromise(
    readRecording.pipe(Effect.provide(layerFor(recordingCopy))),
  );
  // The chats themselves come from the recording too, so `--db` can be any database.
  const seeds = new NodeSqlite.DatabaseSync(recordingCopy, { readOnly: true });
  const chats = seeds
    .prepare(
      `SELECT * FROM orchestration_v2_projection_threads
       WHERE thread_id IN (SELECT stream_id FROM orchestration_events
         WHERE event_id NOT LIKE 'seed-%' AND event_id NOT LIKE 'hist-%')`,
    )
    .all() as Array<Record<string, NodeSqlite.SQLInputValue>>;
  seeds.close();
  const { threads, events } = writesByThread(stored, Number(cli.events));
  console.log(
    `[bench] ${events} events in ${threads.flat().length} writes of ${threads.length} chats`,
  );

  for (let round = 0; round < Number(cli.rounds); round += 1) {
    copy(cli.db, target);
    const seeding = new NodeSqlite.DatabaseSync(target);
    for (const chat of chats) {
      const columns = Object.keys(chat);
      seeding
        .prepare(
          `INSERT OR REPLACE INTO orchestration_v2_projection_threads (${columns.join(",")})
           VALUES (${columns.map(() => "?").join(",")})`,
        )
        .run(...columns.map((column) => chat[column]!));
    }
    const { base } = seeding
      .prepare("SELECT MAX(sequence) AS base FROM orchestration_events")
      .get() as { base: number };
    seeding.close();
    statementsBySql.clear();
    await Effect.runPromise(
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        // Warm the statement cache and the JIT with a slice that is not measured.
        const replay = (part: (writes: number) => readonly [number, number]) =>
          Effect.forEach(
            threads,
            (writes) =>
              Effect.gen(function* () {
                const [from, to] = part(writes.length);
                for (let index = from; index < to; index += 1)
                  yield* sink.write({
                    events: writes[index]!.map((event) => ({
                      ...event,
                      id: EventId.make(`bench:${event.id}`),
                    })),
                  });
              }),
            { concurrency: Number(cli.writers), discard: true },
          );
        yield* replay((length) => [0, Math.floor(length / 4)]);
        const warm = threads.reduce(
          (sum, writes) => sum + writes.slice(0, Math.floor(writes.length / 4)).flat().length,
          0,
        );
        timing = true;
        const cpu = process.threadCpuUsage();
        const startedAt = performance.now();
        yield* replay((length) => [Math.floor(length / 4), length]);
        const wallMs = performance.now() - startedAt;
        const used = process.threadCpuUsage(cpu);
        timing = false;
        const measured = events - warm;
        const totals = [...statementsBySql.values()];
        rounds.push({
          eventsPerSec: Math.round((measured * 1000) / wallMs),
          cpuUsPerEvent: Number(((used.user + used.system) / measured).toFixed(1)),
          sqliteUsPerEvent: Number(
            ((totals.reduce((sum, { ms }) => sum + ms, 0) * 1000) / measured).toFixed(1),
          ),
          statementsPerEvent: Number(
            (totals.reduce((sum, { count }) => sum + count, 0) / measured).toFixed(2),
          ),
          commits: statementsBySql.get("COMMIT")?.count ?? 0,
        });
        if (round === Number(cli.rounds) - 1) {
          for (const [sql, { count, ms, maxMs }] of [...statementsBySql].sort(
            (a, b) => b[1].ms - a[1].ms,
          ))
            console.log(
              `${(count / measured).toFixed(3).padStart(7)}/event ${((ms * 1000) / count).toFixed(1).padStart(8)} us, ${((ms * 1000) / measured).toFixed(1).padStart(6)} us/event, max ${maxMs.toFixed(1)} ms  ${sql}`,
            );
        }
      }).pipe(Effect.provide(layerFor(target))),
    );
    console.log(`[bench] round ${round + 1}: ${JSON.stringify(rounds.at(-1))}`);
    if (round === 0) {
      // The stored result, so two builds can be compared: same rows, same text.
      const db = new NodeSqlite.DatabaseSync(target, { readOnly: true });
      const { createHash } = NodeModule.createRequire(import.meta.url)("node:crypto");
      const hash = createHash("sha256");
      for (const table of [
        "threads",
        "runs",
        "run_attempts",
        "nodes",
        "messages",
        "turn_items",
        "provider_threads",
        "provider_turns",
        "provider_sessions",
      ])
        for (const row of db
          .prepare(
            `SELECT * FROM orchestration_v2_projection_${table}
             WHERE thread_id IN (SELECT stream_id FROM orchestration_events WHERE sequence > ?)
             ORDER BY 1, 2`,
          )
          .iterate(base))
          hash.update(JSON.stringify(row));
      for (const row of db
        .prepare(
          `SELECT event_id, stream_id, event_type, occurred_at, payload_json, metadata_json
           FROM orchestration_events WHERE sequence > ? ORDER BY event_id`,
        )
        .iterate(base))
        hash.update(JSON.stringify(row));
      finalState = hash.digest("hex").slice(0, 16);
      db.close();
    }
  }
} finally {
  remove(recordingCopy);
  remove(target);
}
const median = (pick: (round: Round) => number) =>
  rounds.map(pick).sort((a, b) => a - b)[Math.floor(rounds.length / 2)]!;
const summary = {
  eventsPerSec: median((round) => round.eventsPerSec),
  cpuUsPerEvent: median((round) => round.cpuUsPerEvent),
  sqliteUsPerEvent: median((round) => round.sqliteUsPerEvent),
  statementsPerEvent: median((round) => round.statementsPerEvent),
  commits: median((round) => round.commits),
  storedState: finalState,
};
console.log(`[bench] median ${JSON.stringify(summary)}`);
if (cli.out) NodeFS.writeFileSync(cli.out, JSON.stringify({ summary, rounds }, null, 2));
