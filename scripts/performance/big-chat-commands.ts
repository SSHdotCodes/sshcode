// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalConsoleInEffect:off globalDate:off globalDateInEffect:off globalTimers:off globalTimersInEffect:off preferSchemaOverJson:off - Standalone benchmark of what each chat command costs in a small and a huge chat.
//
// Runs the real orchestrator in this process with a scripted model. One database holds a small lead
// chat (12 turns, 5 subagents) and a huge one (5,750 turns, 2,300 subagents, 50,000 items), both
// copied row by row from the same really executed turns. Every command then runs on both, in turn.
//
//   node scripts/performance/big-chat-commands.ts [--rounds 5] [--cycles 2300] [--events]
//     [--dir /tmp/sshcode-big-chat] [--only send,stop] [--statements 6] [--out result.json]
//
// "cpu" is what the command cost the server's one JS thread until the server was quiet again, and
// "block" the longest piece of it during which no other chat could be served.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- Calls registered tools as an agent; registers none.
import { McpServer } from "effect/ai";

import * as Orchestrator from "../../apps/server/src/orchestration-v2/Orchestrator.ts";
import * as LeadTrace from "../../apps/server/src/orchestration-v2/testkit/LeadTrace.testkit.ts";
import * as SqlitePersistence from "../../apps/server/src/persistence/Sqlite.ts";
import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type RunId,
  RuntimeRequestId,
  ThreadId,
} from "../../packages/contracts/src/index.ts";

const { values: cli } = NodeUtil.parseArgs({
  options: {
    rounds: { type: "string", default: "5" },
    cycles: { type: "string", default: "2300" },
    dir: { type: "string", default: NodePath.join(NodeOS.tmpdir(), "sshcode-big-chat") },
    events: { type: "boolean", default: false },
    only: { type: "string" },
    statements: { type: "string", default: "0" },
    out: { type: "string" },
  },
});
const ROUNDS = Math.max(1, Number(cli.rounds));
const CYCLES = { small: 5, huge: Math.max(1, Number(cli.cycles)) } as const;
const STATEMENTS = Number(cli.statements);
type Size = keyof typeof CYCLES;
const SIZES = ["small", "huge"] as const;
const leadId = (size: Size) => ThreadId.make(`thread:${size}`);

const directory = NodePath.resolve(cli.dir);
const workspace = NodePath.join(directory, "workspace");
const seeded = NodePath.join(
  directory,
  `seeded-${CYCLES.huge}${cli.events ? "-events" : ""}.sqlite`,
);
NodeFS.mkdirSync(workspace, { recursive: true });
if (!NodeFS.existsSync(NodePath.join(workspace, ".git"))) {
  const git = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", ["-C", workspace, ...args]);
  git("init", "-q");
  git("config", "user.email", "bench@test");
  git("config", "user.name", "Bench");
  git("commit", "-q", "--allow-empty", "-m", "init");
}

// ---- The scripted model -------------------------------------------------------------------------

interface Arrival {
  readonly text: string;
  readonly finish: Deferred.Deferred<void>;
  readonly ask: (question: string) => Effect.Effect<void>;
}
const report = `Verdict: done.\n${"- changed one module, ran its tests, all pass.\n".repeat(40)}`;

/** One server lifetime over `file`. Turns of a chat and of its subagents arrive in two queues. */
const life = <A>(
  file: string,
  body: (bench: {
    readonly turn: (size: Size) => Effect.Effect<Arrival>;
    readonly child: (size: Size) => Effect.Effect<Arrival>;
    readonly call: (size: Size, tool: string, args: Record<string, unknown>) => Effect.Effect<any>;
    readonly dispatch: (command: OrchestrationV2Command) => Effect.Effect<unknown>;
    readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  }) => Effect.Effect<A>,
) =>
  Effect.gen(function* () {
    const monitorEvents = yield* Queue.unbounded<never>();
    const turns = {
      small: yield* Queue.unbounded<Arrival>(),
      huge: yield* Queue.unbounded<Arrival>(),
    };
    const children = {
      small: yield* Queue.unbounded<Arrival>(),
      huge: yield* Queue.unbounded<Arrival>(),
    };
    const next = (queue: Queue.Queue<Arrival>, what: string) =>
      Queue.take(queue).pipe(
        Effect.timeoutOrElse({
          duration: "10 minutes",
          orElse: () => Effect.die(new Error(`${what} never started`)),
        }),
      );
    const database = SqlitePersistence.layerFromPath(file).pipe(
      Layer.provide(NodeServices.layer),
      Layer.orDie,
    );
    return yield* Effect.gen(function* () {
      const tools: Context.Context<McpServer.McpServer> =
        yield* Effect.context<McpServer.McpServer>();
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      return yield* body({
        orchestrator,
        turn: (size) => next(turns[size], `the ${size} chat's turn`),
        child: (size) => next(children[size], `a subagent of the ${size} chat`),
        call: (size, tool, args) =>
          LeadTrace.callTool(leadId(size), tool, args).pipe(
            Effect.provide(tools),
            Effect.flatMap((result) =>
              result.isError ? Effect.die(new Error(result.text)) : Effect.succeed(result.value),
            ),
          ),
        dispatch: (command) => orchestrator.dispatch(command).pipe(Effect.orDie),
      });
    }).pipe(
      Effect.provide(
        LeadTrace.traceRuntime({
          name: "big-chat",
          cwd: workspace,
          leadThreadId: leadId("huge"),
          onInput: () => {},
          monitorEvents: monitorEvents as never,
          database,
          stopsWhenAsked: true,
          script: (turn) =>
            Effect.gen(function* () {
              const size = turn.threadId.includes("small") ? "small" : "huge";
              const finish = yield* Deferred.make<void>();
              yield* Queue.offer((turn.threadId === leadId(size) ? turns : children)[size], {
                text: turn.text,
                finish,
                ask: turn.ask,
              });
              yield* Deferred.await(finish);
              return { reply: report };
            }),
        }),
      ),
    );
  }).pipe(
    Effect.updateService(Clock.Clock, LeadTrace.scaledClock),
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  );

const finish = (arrival: Arrival) => Deferred.succeed(arrival.finish, undefined);
const realSleep = (ms: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

/** Waits until the server has had nothing to do for a moment. */
const quiet = Effect.gen(function* () {
  let calm = 0;
  for (let tries = 0; tries < 400 && calm < 3; tries += 1) {
    const before = NodePerfHooks.performance.eventLoopUtilization();
    yield* realSleep(25);
    const { active } = NodePerfHooks.performance.eventLoopUtilization(before);
    calm = active < 4 ? calm + 1 : 0;
  }
});

let sent = 0;
const message = (
  size: Size,
  text: string,
  dispatchMode: Extract<OrchestrationV2Command, { type: "message.dispatch" }>["dispatchMode"] = {
    type: "start_immediately",
  },
): OrchestrationV2Command => {
  sent += 1;
  const key = `${size}-${Date.now()}-${sent}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`send:${key}`),
    threadId: leadId(size),
    messageId: MessageId.make(`message:${key}`),
    text,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    dispatchMode,
  };
};
const delegate = (key: string) => ({
  task: `${key}: do your part and report.`,
  title: key,
  target: { providerInstanceId: "codex", model: "fixture-model" },
  clientRequestId: key,
});

// ---- Seeding ------------------------------------------------------------------------------------

/** Marks the parts of a template row that must differ between copies. */
const TOKEN = "seedtoken0000000";
const SEP = "(?::|%(?:25)*3A)";

/** Really runs one cycle in each chat: a turn that delegates, the wake it causes, a plain turn. */
const runTemplate = (file: string) =>
  life(file, ({ turn, child, call, dispatch }) =>
    Effect.gen(function* () {
      for (const size of SIZES) {
        yield* LeadTrace.createScriptedThread(leadId(size), `The ${size} chat`, workspace).pipe(
          Effect.provideService(Orchestrator.OrchestratorV2, { dispatch } as never),
          Effect.orDie,
        );
        const say = (n: number) => ({
          ...message(size, `Please do part ${n}. Keep it small and test it.`),
          messageId: MessageId.make(`message:${size}:${TOKEN}:${n}`),
        });
        yield* dispatch(say(1) as OrchestrationV2Command);
        const first = yield* turn(size);
        yield* call(size, "delegate_task", delegate(TOKEN));
        const worker = yield* child(size);
        yield* finish(first);
        yield* quiet;
        yield* finish(worker);
        yield* finish(yield* turn(size));
        yield* quiet;
        yield* dispatch(say(3) as OrchestrationV2Command);
        yield* finish(yield* turn(size));
        yield* quiet;
      }
    }),
  );

type Row = Record<string, string | number | null>;
const PREFIX = "orchestration_v2_projection_";

/** Copies the template cycle `cycles` times, as if the chat had really run that long. */
function cloneCycles(file: string) {
  const db = new NodeSqlite.DatabaseSync(file);
  db.exec("PRAGMA synchronous = OFF; PRAGMA journal_mode = WAL; BEGIN;");
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '${PREFIX}%'`)
    .all()
    .map((row) => String(row.name))
    .filter((name) => !name.endsWith("metadata"));
  const inserts = new Map<string, NodeSqlite.StatementSync>();
  const insert = (table: string, row: Row) => {
    const columns = Object.keys(row);
    let statement = inserts.get(table);
    if (statement === undefined) {
      statement = db.prepare(
        `INSERT OR IGNORE INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      );
      inserts.set(table, statement);
    }
    statement.run(...columns.map((column) => row[column]!));
  };

  for (const size of SIZES) {
    const lead = leadId(size);
    const runIds = new RegExp(
      `(pending${SEP}run${SEP}thread${SEP})?(thread${SEP}${size}${SEP}ordinal${SEP})(\\d+)`,
      "g",
    );
    const native = new RegExp(`(codex:thread:${size}:)(\\d+)`, "g");
    const checkpoints = new RegExp(`(${size}${SEP}name${SEP}root${SEP}name${SEP})(\\d+)`, "g");
    const copy = (value: string, cycle: number, shift: number, ageMs: number) =>
      value
        .replaceAll(runIds, (all, pending: string | undefined, head: string, ordinal: string) =>
          pending === undefined ? `${head}${Number(ordinal) + shift}` : all,
        )
        .replaceAll(
          native,
          (_, head: string, ordinal: string) => `${head}${Number(ordinal) + shift}`,
        )
        .replaceAll(checkpoints, (_, head: string, n: string) => `${head}${Number(n) + shift}`)
        .replaceAll(TOKEN, `seedtoken${String(cycle).padStart(7, "0")}`)
        .replaceAll(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, (iso) =>
          new Date(Date.parse(iso) - ageMs).toISOString(),
        );

    // Rows of the template cycle: the chat's own three runs, and the subagent's chat.
    const template: Array<{ table: string; row: Row; run: number; lead: boolean }> = [];
    for (const table of tables) {
      for (const row of db.prepare(`SELECT * FROM ${table}`).all() as Array<Row>) {
        const text = JSON.stringify(row);
        const owner = String(row.thread_id ?? row.target_thread_id ?? "");
        const isLead = owner === lead;
        if (
          !isLead &&
          !(owner.includes(`Athread%3A${size}`) || owner.includes(`Athread%253A${size}`))
        )
          continue;
        // One of these exists per chat, not per turn.
        if (isLead && /(threads|sessions|bindings|scopes)$/.test(table)) continue;
        const ordinal = new RegExp(`${size}${SEP}ordinal${SEP}(\\d+)`).exec(
          String(row.run_id ?? row.target_run_id ?? text),
        );
        const run = isLead ? Number(ordinal?.[1] ?? 1) : 1;
        template.push({ table, row, run, lead: isLead });
        // What a real turn also has: tool calls with their nodes.
        if (table === `${PREFIX}turn_items` && isLead && row.type === "assistant_message") {
          for (let tool = 0; tool < 5; tool += 1) {
            const id = `${String(row.turn_item_id)}:tool-${tool}`;
            const nodeId = `${String(row.node_id)}:tool-${tool}`;
            const payload = JSON.parse(String(row.payload_json));
            delete payload.text;
            delete payload.messageId;
            delete payload.streaming;
            template.push({
              table,
              run,
              lead: true,
              row: {
                ...row,
                turn_item_id: id,
                node_id: nodeId,
                type: "command_execution",
                ordinal: Number(row.ordinal) + 10 + tool,
                payload_json: JSON.stringify({
                  ...payload,
                  id,
                  nodeId,
                  type: "command_execution",
                  ordinal: Number(row.ordinal) + 10 + tool,
                  input: `rg -n "part-${tool}" src/part-${tool}.ts`,
                  output: "src/part.ts:12: export const part\n".repeat(20),
                  exitCode: 0,
                }),
              },
            });
            const root = db
              .prepare(`SELECT * FROM ${PREFIX}nodes WHERE node_id = ?`)
              .get(row.node_id!) as Row;
            const node = {
              ...root,
              node_id: nodeId,
              parent_node_id: row.node_id!,
              kind: "tool_call",
              checkpoint_scope_id: null,
            };
            template.push({
              table: `${PREFIX}nodes`,
              run,
              lead: true,
              row: {
                ...node,
                payload_json: JSON.stringify({
                  ...JSON.parse(String(root.payload_json)),
                  id: nodeId,
                  parentNodeId: row.node_id,
                  kind: "tool_call",
                  countsForRun: false,
                  checkpointScopeId: null,
                }),
              },
            });
          }
        }
      }
    }
    // The template's own turns get their tool calls too.
    for (const entry of template) insert(entry.table, entry.row);

    // A plain turn in every second cycle: 2.5 turns for each subagent, as in a real lead chat.
    let shift = 3;
    const cycles = CYCLES[size];
    const NUMBERS: Record<string, string> = {
      ordinal: "ordinal",
      ordinal_within_scope: "ordinalWithinScope",
      app_run_ordinal: "appRunOrdinal",
    };
    for (let cycle = 1; cycle < cycles; cycle += 1) {
      const plain = cycle % 2 === 0;
      for (const entry of template) {
        if (entry.lead && entry.run === 3 && !plain) continue;
        const row: Row = {};
        // The newest copies must stay older than the turns that really ran.
        const ageMs = (cycles - cycle) * 600_000;
        for (const [key, value] of Object.entries(entry.row))
          row[key] = typeof value === "string" ? copy(value, cycle, shift, ageMs) : value;
        if (entry.lead) {
          const by = entry.table === `${PREFIX}turn_items` ? shift * 1_000_000 : shift;
          const payload = JSON.parse(String(row.payload_json));
          for (const [column, field] of Object.entries(NUMBERS)) {
            if (typeof row[column] !== "number" || entry.table.endsWith("run_attempts")) continue;
            row[column] += by;
            if (typeof payload[field] === "number") payload[field] = row[column];
          }
          row.payload_json = JSON.stringify(payload);
        }
        insert(entry.table, row);
      }
      shift += plain ? 3 : 2;
    }
    // The chat's provider conversation spans every turn.
    db.prepare(
      `UPDATE ${PREFIX}provider_threads SET last_run_ordinal = ?,
         payload_json = json_set(payload_json, '$.lastRunOrdinal', ?) WHERE thread_id = ? AND owner_node_id IS NULL`,
    ).run(shift, shift, lead);
  }
  if (cli.events) {
    // The event log behind it, as a real database has: about 60 events a turn.
    db.exec(`
      WITH RECURSIVE copies(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM copies WHERE n < ${CYCLES.huge})
      INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, command_id, causation_event_id, correlation_id, actor_kind, payload_json,
        metadata_json, application_event_version)
      SELECT event_id || ':' || n, aggregate_kind, stream_id, stream_version + n * 1000, event_type,
        occurred_at, NULL, NULL, NULL, actor_kind, payload_json, metadata_json, application_event_version
      FROM copies CROSS JOIN orchestration_events WHERE stream_id = '${leadId("huge")}'`);
  }
  db.exec("COMMIT; ANALYZE; PRAGMA wal_checkpoint(TRUNCATE);");
  for (const size of SIZES) {
    const total = (table: string) =>
      db
        .prepare(`SELECT COUNT(*) AS n FROM ${PREFIX}${table} WHERE thread_id = ?`)
        .get(leadId(size))!.n;
    console.log(
      `${size} chat: ${total("runs")} turns, ${total("turn_items")} items, ${total("nodes")} nodes, ${total("subagents")} subagents`,
    );
  }
  db.close();
}

// ---- Measuring ----------------------------------------------------------------------------------

const statements = new Map<string, { ms: number; count: number; rows: number }>();
let recording = false;
if (STATEMENTS > 0) {
  const prototype = NodeSqlite.StatementSync.prototype as unknown as Record<
    string,
    (...args: Array<unknown>) => unknown
  >;
  for (const method of ["all", "get", "run"]) {
    const original = prototype[method]!;
    prototype[method] = function (this: NodeSqlite.StatementSync, ...args) {
      if (!recording) return original.apply(this, args);
      const started = NodePerfHooks.performance.now();
      const result = original.apply(this, args);
      const ms = NodePerfHooks.performance.now() - started;
      const key = this.sourceSQL.replaceAll(/\s+/g, " ").trim();
      const entry = statements.get(key) ?? { ms: 0, count: 0, rows: 0 };
      entry.ms += ms;
      entry.count += 1;
      entry.rows += Array.isArray(result) ? result.length : 0;
      statements.set(key, entry);
      return result;
    };
  }
}

const cpuMs = () => {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
};
interface Sample {
  readonly cpu: number;
  readonly block: number;
}
const samples = new Map<string, Record<Size, Array<Sample>>>();
const statementReport = new Map<string, Map<string, { ms: number; count: number; rows: number }>>();

/** Runs `effect`, waits until the server is quiet again, and records what that cost the thread. */
const measure = <A>(name: string, size: Size, effect: Effect.Effect<A>) =>
  Effect.gen(function* () {
    yield* quiet;
    let block = 0;
    let last = cpuMs();
    const before = last;
    const timer = setInterval(() => {
      const now = cpuMs();
      block = Math.max(block, now - last);
      last = now;
    }, 1);
    statements.clear();
    recording = true;
    const value = yield* effect;
    yield* quiet;
    recording = false;
    clearInterval(timer);
    block = Math.max(block, cpuMs() - last);
    const entry = samples.get(name) ?? { small: [], huge: [] };
    entry[size].push({ cpu: cpuMs() - before, block });
    samples.set(name, entry);
    if (STATEMENTS > 0) {
      const key = `${name} / ${size}`;
      const all = statementReport.get(key) ?? new Map();
      for (const [text, cost] of statements) {
        const known = all.get(text) ?? { ms: 0, count: 0, rows: 0 };
        known.ms += cost.ms;
        known.count += cost.count;
        known.rows += cost.rows;
        all.set(text, known);
      }
      statementReport.set(key, all);
    }
    return value;
  });

const only = cli.only?.split(",");
const wants = (group: string) => only === undefined || only.includes(group);

const benchmark = (file: string) =>
  life(file, ({ turn, child, call, dispatch, orchestrator }) =>
    Effect.gen(function* () {
      const activeRun = (size: Size) =>
        orchestrator.getThreadRecords(leadId(size), ["runs"], { activeRunsOnly: true }).pipe(
          Effect.orDie,
          Effect.map(({ runs }) => runs.find((run) => run.status !== "queued")!.id as RunId),
        );
      const command = () => {
        sent += 1;
        return CommandId.make(`bench:${Date.now()}:${sent}`);
      };
      yield* quiet;
      // Nothing happens for a while: what the periodic sweeps cost. The clock runs ten times faster.
      if (wants("idle")) {
        const before = cpuMs();
        let block = 0;
        let last = before;
        const timer = setInterval(() => {
          const now = cpuMs();
          block = Math.max(block, now - last);
          last = now;
        }, 1);
        recording = STATEMENTS > 0;
        yield* realSleep(6_000);
        recording = false;
        clearInterval(timer);
        console.log(
          `idle: ${(cpuMs() - before).toFixed(0)} ms of thread time in one minute of server time, longest block ${block.toFixed(1)} ms`,
        );
        if (STATEMENTS > 0) statementReport.set("idle", new Map(statements));
      }
      for (let round = 0; round < ROUNDS; round += 1) {
        for (const size of round % 2 === 0 ? SIZES : SIZES.toReversed()) {
          const threadId = leadId(size);
          if (wants("send")) {
            const running = yield* measure(
              "send to an idle chat, turn starts",
              size,
              dispatch(message(size, "hold")).pipe(Effect.andThen(turn(size))),
            );
            const targetRunId = yield* activeRun(size);
            yield* measure(
              "steer a running turn",
              size,
              dispatch(message(size, "also this", { type: "steer_active", targetRunId })),
            );
            yield* measure(
              "queue behind a running turn",
              size,
              dispatch(message(size, "then this", { type: "queue_after_active" })),
            );
            const queued = yield* measure(
              "turn ends, queued turn starts",
              size,
              finish(running).pipe(Effect.andThen(turn(size))),
            );
            yield* measure("turn ends", size, finish(queued));
          }
          if (wants("delegate")) {
            yield* dispatch(message(size, "delegate"));
            const running = yield* turn(size);
            yield* quiet;
            const key = `work-${Date.now()}-${round}`;
            const start = (name: string) =>
              Effect.gen(function* () {
                const { taskId } = yield* call(size, "delegate_task", delegate(`${key}-${name}`));
                return { taskId: String(taskId), arrival: yield* child(size) };
              });
            const first = yield* measure("delegate_task, subagent starts", size, start("a"));
            const second = yield* start("b");
            yield* measure(
              "task_status",
              size,
              call(size, "task_status", { taskId: first.taskId }),
            );
            yield* measure("subagent ends, lead is working", size, finish(first.arrival));
            yield* finish(running);
            yield* quiet;
            // The first result may have started its own turn once the lead went idle.
            const woken = yield* measure(
              "subagent ends, lead wakes",
              size,
              finish(second.arrival).pipe(Effect.andThen(turn(size))),
            );
            yield* finish(woken);
            yield* quiet;
          }
          if (wants("question")) {
            yield* dispatch(message(size, "ask"));
            const running = yield* turn(size);
            const pending = yield* Effect.forkChild(running.ask("Which path?"));
            yield* quiet;
            const { runtimeRequests } = yield* orchestrator
              .getThreadRecords(threadId, ["runtimeRequests"], { pendingRuntimeRequestsOnly: true })
              .pipe(Effect.orDie);
            yield* measure(
              "answer a question card",
              size,
              dispatch({
                type: "runtime-request.respond",
                commandId: command(),
                threadId,
                requestId: RuntimeRequestId.make(runtimeRequests[0]!.id),
                answers: { choice: "First" },
              }),
            );
            pending.interruptUnsafe();
            yield* finish(running);
            yield* quiet;
          }
          if (wants("stop")) {
            yield* dispatch(message(size, "work until stopped"));
            yield* turn(size);
            const runId = yield* activeRun(size);
            yield* measure(
              "stop",
              size,
              dispatch({
                type: "run.interrupt",
                commandId: command(),
                threadId,
                runId,
                holdQueue: true,
              }),
            );
          }
          if (wants("other")) {
            yield* measure(
              "rename",
              size,
              dispatch({
                type: "thread.metadata.update",
                commandId: command(),
                threadId,
                title: `Renamed ${round}`,
              }),
            );
            yield* measure(
              "archive",
              size,
              dispatch({ type: "thread.archive", commandId: command(), threadId }),
            );
            yield* measure(
              "unarchive",
              size,
              dispatch({ type: "thread.unarchive", commandId: command(), threadId }),
            );
          }
        }
      }
    }),
  );

const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

if (!NodeFS.existsSync(seeded)) {
  const template = `${seeded}.new`;
  for (const suffix of ["", "-wal", "-shm"]) NodeFS.rmSync(`${template}${suffix}`, { force: true });
  await Effect.runPromise(runTemplate(template));
  cloneCycles(template);
  NodeFS.renameSync(template, seeded);
}
const live = NodePath.join(directory, `live-${process.pid}.sqlite`);
NodeFS.copyFileSync(seeded, live);
try {
  await Effect.runPromise(benchmark(live));
} finally {
  for (const suffix of ["", "-wal", "-shm"]) NodeFS.rmSync(`${live}${suffix}`, { force: true });
}

const table = [...samples].map(([name, sizes]) => {
  const of = (size: Size, key: keyof Sample) => median(sizes[size].map((sample) => sample[key]));
  return {
    command: name,
    "small cpu": Number(of("small", "cpu").toFixed(1)),
    "huge cpu": Number(of("huge", "cpu").toFixed(1)),
    ratio: Number((of("huge", "cpu") / of("small", "cpu")).toFixed(2)),
    "small block": Number(of("small", "block").toFixed(1)),
    "huge block": Number(of("huge", "block").toFixed(1)),
  };
});
console.table(table);
// The statements that grow with the chat: what the huge one pays beyond the small one.
for (const [name, costs] of STATEMENTS > 0 ? statementReport : []) {
  if (name.endsWith(" / small")) continue;
  const small = statementReport.get(name.replace(" / huge", " / small"));
  const growing = [...costs]
    .map(([text, cost]) => ({ text, ...cost, extra: cost.ms - (small?.get(text)?.ms ?? 0) }))
    .filter(({ text, extra, rows, count }) => {
      const before = small?.get(text);
      return (
        extra / ROUNDS > 1 || rows / count > 50 + 3 * ((before?.rows ?? 0) / (before?.count ?? 1))
      );
    })
    .sort((left, right) => right.extra - left.extra)
    .slice(0, STATEMENTS);
  console.log(`\n== ${name}`);
  for (const { text, extra, count, rows } of growing)
    console.log(
      `${(extra / ROUNDS).toFixed(1)} ms, ${(count / ROUNDS).toFixed(1)}x, ${Math.round(rows / ROUNDS)} rows: ${text.slice(0, 420)}`,
    );
}
if (cli.out) NodeFS.writeFileSync(cli.out, JSON.stringify(table, null, 2));
process.exit(0);
