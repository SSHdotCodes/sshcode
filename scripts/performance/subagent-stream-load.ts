// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalDateInEffect:off globalConsoleInEffect:off globalFetchInEffect:off globalFetch:off globalTimers:off preferSchemaOverJson:off - Repeatable load benchmark for 60 concurrent streaming subagents.
//
// Usage:
//   node scripts/performance/subagent-stream-load.ts [--runs 3] [--subagents 60] [--duration-ms 35000]
//     [--interval-ms 100] [--db-mb 200] [--template-dir /tmp/sshcode-load-template]
//     [--profile-out /tmp/load.cpuprofile] [--out /tmp/result.json]
//
// `--commands-every-ms 500` keeps sending to and stopping `--control-chats` other chats meanwhile,
// so sends and Stops have percentiles instead of one time each. `--watch N` opens N of the
// streaming chats for the text's times. `--cpus 0-7 --crowd 8` keeps the server and its agents on
// those CPUs next to 8 busy programs: what a machine full of builds and tests leaves them.
// `--trace-out FILE` keeps the server's trace.
//
// `--mode start` times how long agents take to really start: a message to a chat with and
// without a live process, a new chat, then `--subagents` delegate_task calls at once
// (`--isolation worktree` for one checkout each, `--busy N` with N chats streaming meanwhile).
// `--mode crash` kills the server `--kills` times, each at a random moment of `--duration-ms` after
// the agents start, and compares what its clients were told with what is stored. `--check-dir`
// keeps the server's output and the copies of its database that are looked at, for a server on a
// disk that is full.
//
// `--mode restart` restarts the server under `--subagents` running agents (`--signal SIGKILL`).
// `--entry dist/bin.mjs` times the packed server (`vp pack` first), which loads far faster.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

import {
  CommandId,
  EventId,
  MessageId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  type RunId,
  ThreadId,
  WsRpcGroup,
} from "../../packages/contracts/src/index.ts";
import { crashUnderLoad } from "./crash-under-load.ts";
import {
  agentLogPathFor,
  firstShellFrame,
  type LoadClient,
  restartUnderLoad,
  runStartTimeline,
  startRunningChats,
} from "./start-timeline.ts";
import * as EventSink from "../../apps/server/src/orchestration-v2/EventSink.ts";
import * as EventStore from "../../apps/server/src/orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../apps/server/src/orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../../apps/server/src/persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../apps/server/src/persistence/Sqlite.ts";

const { values: cli } = NodeUtil.parseArgs({
  options: {
    runs: { type: "string", default: "1" },
    subagents: { type: "string", default: "60" },
    "duration-ms": { type: "string", default: "35000" },
    "interval-ms": { type: "string", default: "100" },
    "db-mb": { type: "string", default: "200" },
    "template-dir": { type: "string" },
    "profile-out": { type: "string" },
    out: { type: "string" },
    "keep-dir": { type: "boolean", default: false },
    mode: { type: "string", default: "stream" },
    "soak-dir": { type: "string" },
    "idle-ms": { type: "string" },
    "snapshot-before": { type: "string" },
    "snapshot-after": { type: "string" },
    "minutes-out": { type: "string" },
    "big-cmd-bytes": { type: "string", default: "2500000" },
    "churn-clients": { type: "string", default: "2" },
    "max-cycled-threads": { type: "string", default: "60" },
    "active-done-file": { type: "string" },
    isolation: { type: "string", default: "shared" },
    busy: { type: "string", default: "0" },
    signal: { type: "string", default: "SIGTERM" },
    entry: { type: "string", default: "src/bin.ts" },
    "commands-every-ms": { type: "string", default: "0" },
    "control-chats": { type: "string", default: "3" },
    watch: { type: "string", default: "2" },
    cpus: { type: "string" },
    crowd: { type: "string", default: "0" },
    "trace-out": { type: "string" },
    kills: { type: "string", default: "10" },
    "check-dir": { type: "string" },
  },
});

const RUNS = Math.max(1, Number(cli.runs));
const SUBAGENT_COUNT = Math.max(1, Number(cli.subagents));
const DURATION_MS = Math.max(5_000, Number(cli["duration-ms"]));
const INTERVAL_MS = Math.max(20, Number(cli["interval-ms"]));
const TARGET_DB_MB = Math.max(10, Number(cli["db-mb"]));
const COMMANDS_EVERY_MS = Math.max(0, Number(cli["commands-every-ms"]));
const CONTROL_CHATS = Math.max(1, Number(cli["control-chats"]));
const WATCHED_CHATS = Math.max(2, Math.min(SUBAGENT_COUNT, Number(cli.watch)));
const CROWD = Math.max(0, Number(cli.crowd));
const IS_SOAK = cli.mode === "soak";
const IDLE_MS = Math.max(0, Number(cli["idle-ms"] ?? (IS_SOAK ? "300000" : "0")));
const BIG_CMD_BYTES = Math.max(0, Number(cli["big-cmd-bytes"]));
const CHURN_CLIENTS = Math.max(0, Number(cli["churn-clients"]));
const MAX_CYCLED_THREADS = Math.max(0, Number(cli["max-cycled-threads"]));

type AgentProfile = "short" | "long" | "bigcmd" | "tools" | "approval";

const profileForSlot = (index: number): AgentProfile => {
  const bucket = index % 20;
  if (bucket < 7) return "short";
  if (bucket < 11) return "long";
  if (bucket < 14) return "bigcmd";
  if (bucket < 17) return "tools";
  return "approval";
};

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");
const SERVER_DIR = NodePath.join(REPO_ROOT, "apps/server");
const AGENT_SCRIPT = NodePath.join(import.meta.dirname, "streaming-acp-agent.mjs");
const PROBE_SCRIPT = NodePath.join(import.meta.dirname, "server-load-probe.mjs");

const PROJECT_ID = ProjectId.make("load-project-0");
const LEAD_THREAD_ID = ThreadId.make("load-lead-chat");
const CONTROL_THREAD_ID = ThreadId.make("load-control-chat");
const INSTANCE_ID = ProviderInstanceId.make("acpRegistry_load");
const MODEL = "load-fast";
const DISPATCH = ORCHESTRATION_V2_WS_METHODS.dispatchCommand;

const subagentId = (index: number) => ThreadId.make(`load-subagent-${index}`);
/** The control chat, then open top-level chats of the seeded history. */
const controlChatId = (index: number) =>
  index === 0 ? CONTROL_THREAD_ID : ThreadId.make(`hist-thread-${299 + index * 2}`);
/** Runs a command on the CPUs of `--cpus`. */
const onCpus = (command: string, args: ReadonlyArray<string>): [string, string[]] =>
  cli.cpus === undefined
    ? [command, [...args]]
    : ["/usr/bin/taskset", ["-c", cli.cpus, command, ...args]];

async function pickFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Could not allocate port")));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

function percentile(values: ReadonlyArray<number>, p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]!;
}

const timesOf = (values: ReadonlyArray<number>) => ({
  count: values.length,
  p50Ms: Number(percentile(values, 0.5).toFixed(1)),
  p95Ms: Number(percentile(values, 0.95).toFixed(1)),
  maxMs: Number(Math.max(0, ...values).toFixed(1)),
});

function writeSettings(userdataDir: string, agentLogPath?: string) {
  const disabled = Object.fromEntries(
    ["codex", "claudeAgent", "cursor", "grok", "opencode", "antigravity", "pi", "muse"].map(
      (driver) => [driver, { driver, enabled: false, config: { enabled: false } }],
    ),
  );
  NodeFS.writeFileSync(
    NodePath.join(userdataDir, "settings.json"),
    JSON.stringify(
      {
        enableProviderUpdateChecks: false,
        enableDeviceSupport: false,
        backgroundActivity: {
          profile: "custom",
          overrides: { automaticGitFetchInterval: 0, providerHealthRefreshInterval: 0 },
        },
        defaultModelSelection: { instanceId: INSTANCE_ID, model: MODEL },
        providerInstances: {
          ...disabled,
          [INSTANCE_ID]: {
            driver: "acpRegistry",
            displayName: "Load Test Agent",
            enabled: true,
            config: {
              source: "local",
              commandPath: process.execPath,
              commandArgs: [
                AGENT_SCRIPT,
                ...(agentLogPath === undefined ? [] : ["--log", agentLogPath]),
              ],
            },
          },
        },
      },
      null,
      2,
    ),
  );
}

/**
 * The project folder of every run, made anew each time. A run leaves its checkpoint refs, branches
 * and worktrees in the repository, and each next run would be slower by reading past them.
 */
function resetWorkspace(workspaceRoot: string) {
  NodeFS.rmSync(workspaceRoot, { recursive: true, force: true });
  NodeFS.mkdirSync(NodePath.join(workspaceRoot, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(workspaceRoot, "src/index.ts"), "export const ok = true;\n");
  NodeChildProcess.execFileSync("git", ["init", "-q", workspaceRoot]);
  NodeChildProcess.execFileSync("git", ["-C", workspaceRoot, "config", "user.email", "load@test"]);
  NodeChildProcess.execFileSync("git", ["-C", workspaceRoot, "config", "user.name", "Load Test"]);
  NodeChildProcess.execFileSync("git", ["-C", workspaceRoot, "add", "."]);
  NodeChildProcess.execFileSync("git", ["-C", workspaceRoot, "commit", "-q", "-m", "init"]);
}

/** Seeds a realistic synthetic large database with 1 lead chat, N subagents, 1 control chat, and large history. */
async function seedTemplate(templateDir: string) {
  const marker = NodePath.join(templateDir, "template.json");
  const expectedMeta = {
    subagents: SUBAGENT_COUNT,
    targetDbMb: TARGET_DB_MB,
    mixed: IS_SOAK,
  };
  if (NodeFS.existsSync(marker)) {
    try {
      const existing = JSON.parse(NodeFS.readFileSync(marker, "utf8"));
      if (
        existing.subagents === expectedMeta.subagents &&
        existing.targetDbMb === expectedMeta.targetDbMb &&
        Boolean(existing.mixed) === expectedMeta.mixed &&
        NodeFS.existsSync(NodePath.join(templateDir, "statev2.sqlite"))
      ) {
        return;
      }
    } catch {
      // rebuild template
    }
  }
  NodeFS.rmSync(templateDir, { recursive: true, force: true });
  NodeFS.mkdirSync(templateDir, { recursive: true });
  const workspaceRoot = NodePath.join(templateDir, "workspace");

  const dbPath = NodePath.join(templateDir, "statev2.sqlite");
  const now = Date.now();
  const at = (ms: number) => DateTime.makeUnsafe(ms);

  const makeThreadEvent = (input: {
    id: ThreadId;
    title: string;
    createdAt: number;
    parent?: { id: ThreadId; root: ThreadId };
    settled?: boolean;
    runtimeMode?: "full-access" | "approval-required";
  }): OrchestrationV2DomainEvent => {
    const payload: OrchestrationV2AppThread = {
      id: input.id,
      projectId: PROJECT_ID,
      title: input.title,
      providerInstanceId: INSTANCE_ID,
      modelSelection: { instanceId: INSTANCE_ID, model: MODEL },
      runtimeMode: input.runtimeMode ?? "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: input.parent
        ? {
            parentThreadId: input.parent.id,
            relationshipToParent: "subagent",
            rootThreadId: input.parent.root,
          }
        : { parentThreadId: null, relationshipToParent: null, rootThreadId: input.id },
      forkedFrom: null,
      createdBy: input.parent ? "agent" : "user",
      creationSource: input.parent ? "mcp" : "web",
      createdAt: at(input.createdAt),
      updatedAt: at(input.createdAt),
      archivedAt: null,
      settledOverride: input.settled ? "settled" : null,
      settledAt: input.settled ? at(input.createdAt) : null,
      lastVisitedAt: at(now),
      deletedAt: null,
    };
    return {
      id: EventId.make(`seed-created:${input.id}`),
      type: "thread.created",
      threadId: input.id,
      occurredAt: payload.createdAt,
      payload,
    };
  };

  console.log(
    `[load] Seeding synthetic DB (~${TARGET_DB_MB} MB, ${SUBAGENT_COUNT} active subagents) in ${templateDir}...`,
  );
  const t0 = Date.now();
  const program = Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const createdIso = new Date(now - 7 * 86_400_000).toISOString();
    yield* sink.commitProjectCommand({
      commandId: CommandId.make("seed-create-project"),
      projectId: PROJECT_ID,
      commandType: "project.create",
      acceptedAt: at(now),
      event: {
        eventId: EventId.make("seed-project-created"),
        aggregateKind: "project",
        aggregateId: PROJECT_ID,
        occurredAt: createdIso,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: PROJECT_ID,
          title: "Load Test Project",
          workspaceRoot,
          defaultModelSelection: { instanceId: INSTANCE_ID, model: MODEL },
          scripts: [],
          createdAt: createdIso,
          updatedAt: createdIso,
        },
      },
    });

    // Seed lead chat, control chat, and the N active subagent threads.
    const coreEvents: OrchestrationV2DomainEvent[] = [
      makeThreadEvent({
        id: LEAD_THREAD_ID,
        title: "Lead orchestration chat",
        createdAt: now - 300_000,
      }),
      makeThreadEvent({
        id: CONTROL_THREAD_ID,
        title: "Control chat for Stop & user actions",
        createdAt: now - 250_000,
      }),
      ...Array.from({ length: SUBAGENT_COUNT }, (_, index) =>
        makeThreadEvent({
          id: subagentId(index),
          title: `Streaming subagent ${index}`,
          createdAt: now - 200_000 + index * 10,
          parent: { id: LEAD_THREAD_ID, root: LEAD_THREAD_ID },
          runtimeMode:
            IS_SOAK && profileForSlot(index) === "approval" ? "approval-required" : "full-access",
        }),
      ),
    ];
    yield* sink.write({ events: coreEvents });

    // Seed historical threads so shell reads and projections operate at realistic cardinality.
    const histCount = 400;
    for (let offset = 0; offset < histCount; offset += 50) {
      const batch: OrchestrationV2DomainEvent[] = [];
      for (let i = offset; i < Math.min(histCount, offset + 50); i += 1) {
        const isSub = i < 300;
        const tid = ThreadId.make(`hist-thread-${i}`);
        const createdAt = now - (histCount - i) * 600_000;
        batch.push(
          makeThreadEvent({
            id: tid,
            title: `Historical thread ${i}`,
            createdAt,
            ...(isSub
              ? { parent: { id: LEAD_THREAD_ID, root: LEAD_THREAD_ID } }
              : { settled: i % 2 === 0 }),
          }),
        );
      }
      yield* sink.write({ events: batch });
    }
  });

  const layer = EventSink.layer.pipe(
    Layer.provideMerge(EventStore.layerFromOrchestrationEventStore),
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(OrchestrationEventStore.layer),
    Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath)),
    Layer.provide(NodeServices.layer),
  );
  await Effect.runPromise(program.pipe(Effect.provide(layer)));

  // Pad historical event & turn-item tables directly via SQLite to reach TARGET_DB_MB quickly
  // so B-tree depth, index sizes, and WAL checkpoint pressure match a large production DB.
  const db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec("PRAGMA synchronous = OFF; PRAGMA journal_mode = WAL;");
  const targetBytes = TARGET_DB_MB * 1024 * 1024;
  const insertEvent = db.prepare(`
    INSERT INTO orchestration_events (
      event_id, aggregate_kind, stream_id, stream_version, event_type,
      occurred_at, command_id, causation_event_id, correlation_id,
      actor_kind, payload_json, metadata_json, application_event_version
    ) VALUES (?, 'thread', ?, ?, 'turn-item.updated', ?, NULL, NULL, NULL, 'provider', ?, '{}', 2)
  `);
  const insertItem = db.prepare(`
    INSERT INTO orchestration_v2_projection_turn_items (
      turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
      parent_item_id, ordinal, type, status, updated_at, payload_json
    ) VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, ?, 'command_execution', 'completed', ?, ?)
  `);
  const blobText =
    "Historical command execution output line with synthetic diagnostics and file diffs. ".repeat(
      140,
    ); // ~11.5 KB
  const iso = new Date(now - 86_400_000).toISOString();
  let seqNum = 0;
  while (NodeFS.statSync(dbPath).size < targetBytes) {
    db.exec("BEGIN");
    for (let i = 0; i < 400; i += 1) {
      seqNum += 1;
      const tid = `hist-thread-${seqNum % 400}`;
      const itemId = `hist-item-${seqNum}`;
      const payload = JSON.stringify({
        id: itemId,
        threadId: tid,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: seqNum,
        status: "completed",
        title: `Historical step ${seqNum}`,
        startedAt: iso,
        completedAt: iso,
        updatedAt: iso,
        type: "command_execution",
        input: `node test-${seqNum}.mjs`,
        output: blobText,
        exitCode: 0,
      });
      insertEvent.run(`hist-ev-${seqNum}`, tid, seqNum + 10, iso, payload);
      insertItem.run(itemId, tid, seqNum, iso, payload);
    }
    db.exec("COMMIT");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  }
  db.exec("ANALYZE;");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  db.close();

  const finalMb = (NodeFS.statSync(dbPath).size / (1024 * 1024)).toFixed(1);
  NodeFS.writeFileSync(
    marker,
    JSON.stringify({ ...expectedMeta, finalMb, seededAt: new Date().toISOString() }),
  );
  console.log(`[load] Template ready: ${finalMb} MB in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

interface ProbeRecord {
  pid?: number;
  ts: number;
  elu: number;
  activeMs: number;
  idleMs: number;
  delayP50Ms: number;
  delayP95Ms: number;
  delayMaxMs: number;
  userCpuMs: number;
  sysCpuMs: number;
  mainCpuMs?: number;
  rssMb: number;
  heapUsedMb: number;
  heapTotalMb?: number;
  externalMb?: number;
  arrayBuffersMb?: number;
  openFds?: number;
  activeHandles?: number;
  activeRequests?: number;
  activeResources?: number;
  commits: number;
  rollbacks: number;
  statements: number;
  sqliteWallMs: number;
  commitWallMs: number;
  commitP50Ms: number;
  commitP95Ms: number;
  commitMaxMs: number;
  dbMb?: number;
  walMb: number;
  shmMb?: number;
  spawns?: number;
  nativeSpawns?: number;
  spawnBlockedMs?: number;
  spawnBlockedMaxMs?: number;
  spawnCommands?: Record<string, number>;
  topSql?: ReadonlyArray<{
    readonly sql: string;
    readonly count: number;
    readonly ms: number;
    readonly maxMs: number;
  }>;
}

interface StatementCost {
  readonly sql: string;
  readonly perSec: number;
  readonly perEvent: number;
  readonly avgUs: number;
  readonly maxMs: number;
  readonly mainThreadPct: number;
}

interface GcReading {
  ts: number;
  gcWallMs?: number;
  rssMb: number;
  heapUsedMb: number;
  heapTotalMb: number;
  externalMb: number;
  arrayBuffersMb: number;
  openFds: number;
  activeHandles: number;
  activeRequests: number;
  activeResources: number;
  resourceCounts?: Record<string, number>;
  handleCounts?: Record<string, number>;
  error?: string;
}

interface MinuteRecord {
  minute: number;
  elapsedSec: number;
  phase: "baseline" | "active" | "idle";
  rssMb: number;
  heapUsedMb: number;
  heapAfterGcMb: number | null;
  externalMb: number;
  openFds: number;
  childProcs: number;
  activeHandles: number;
  activeResources: number;
  dbMb: number;
  walMb: number;
  shmMb: number;
  eluMean: number;
  eluP95: number;
  delayP95Ms: number;
  delayMaxMs: number;
  httpP95Ms: number;
  deliveryP50Ms: number;
  deliveryP95Ms: number;
  commitsPerSec: number;
  eventsPerSec: number;
  spawnsPerSec: number;
  activeTurns?: number;
  completedTurns?: number;
  stoppedTurns?: number;
  approvalsAnswered?: number;
  cycledThreads?: number;
  churnSessions?: number;
}

interface LimitResult {
  name: string;
  actual: string;
  limit: string;
  pass: boolean;
}

interface SoakVerification {
  turnsChecked: number;
  turnsCompleteOk: number;
  turnsStoppedOk: number;
  incompleteOrOutOfOrderTexts: number;
  sameMsMessageReorders: number;
  textFailureSamples: Array<string>;
  stuckRuns: number;
  stuckRunSamples: Array<{ runId: string; threadId: string; status: string }>;
  stuckRequests: number;
  watchedEventsVerified: number;
  lostEvents: number;
  coalescedUpdates: number;
  lostEventSamples: Array<string>;
  databaseIsLockedCount: number;
  unhandledErrors: number;
  unhandledErrorSamples: Array<string>;
}

interface RunSummary {
  run: number;
  steadyStateSec: number;
  eluMean: number;
  eluP95: number;
  eluMax: number;
  delayP95Ms: number;
  delayMaxMs: number;
  userCpuPct: number;
  rssMaxMb: number;
  httpCount: number;
  httpP50Ms: number;
  httpP95Ms: number;
  httpMaxMs: number;
  controlDispatchMs: number;
  controlStopMs: number;
  /** With `--commands-every-ms`. */
  sends?: ReturnType<typeof timesOf>;
  stops?: ReturnType<typeof timesOf>;
  sendTimes?: ReadonlyArray<number>;
  stopTimes?: ReadonlyArray<number>;
  mainCpuPct: number;
  eventDeliveryCount: number;
  eventDeliveryP50Ms: number;
  eventDeliveryP95Ms: number;
  eventDeliveryMaxMs: number;
  shellFramesClient1: number;
  shellFramesClient2: number;
  threadFramesClient1: number;
  threadFramesClient2: number;
  commitsPerSec: number;
  statementsPerSec: number;
  sqliteMainThreadPct: number;
  commitP95Ms: number;
  commitMaxMs: number;
  eventsPersisted: number;
  eventsPerSec: number;
  walMaxMb: number;
  spawnsPerSec: number;
  /** Starts that forked the server itself, over the whole run. */
  nativeSpawnsTotal: number;
  spawnsTotal: number;
  /** Main-thread time spent inside process starts, over the whole run. */
  spawnBlockedMsTotal: number;
  spawnBlockedMaxMs: number;
  steadySpawnCommands: Record<string, number>;
  allSpawnCommands: Record<string, number>;
  orderingErrors: number;
  /** Main-thread SQL in the steady window, the most expensive first. */
  steadyStatements: ReadonlyArray<StatementCost>;
  soak?: {
    minutes: Array<MinuteRecord>;
    baseline: GcReading | null;
    endIdle: GcReading | null;
    snapshots: {
      before?: Awaited<ReturnType<typeof triggerSnapshot>>;
      after?: Awaited<ReturnType<typeof triggerSnapshot>>;
    };
    counters: {
      completedTurns: number;
      stoppedTurns: number;
      approvalsAnswered: number;
      cycledThreads: number;
      churnSessions: number;
      churnErrors: number;
      dispatchErrors: number;
    };
    verification: SoakVerification;
    limits: Array<LimitResult>;
    allLimitsPass: boolean;
    serverLogPath?: string;
    runDir?: string;
  };
}

/** The server's children and theirs: on Linux agents start from its small launcher process. */
function countChildProcesses(serverPid: number | undefined): number {
  if (!serverPid) return 0;
  const children = new Map<number, number[]>();
  try {
    for (const entry of NodeFS.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const stat = NodeFS.readFileSync(`/proc/${entry}/stat`, "utf8");
        const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
        children.set(parent, [...(children.get(parent) ?? []), Number(entry)]);
      } catch {
        // process exited while scanning
      }
    }
  } catch {
    return -1;
  }
  const count = (pid: number): number =>
    (children.get(pid) ?? []).reduce((sum, child) => sum + 1 + count(child), 0);
  return count(serverPid);
}

async function waitForFile(path: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (NodeFS.existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function triggerGc(triggerPath: string, timeoutMs = 20_000): Promise<GcReading | null> {
  const donePath = `${triggerPath}.done`;
  NodeFS.rmSync(donePath, { force: true });
  NodeFS.writeFileSync(triggerPath, "1");
  const ok = await waitForFile(donePath, timeoutMs);
  if (!ok) return null;
  try {
    const data = JSON.parse(NodeFS.readFileSync(donePath, "utf8")) as GcReading;
    NodeFS.rmSync(donePath, { force: true });
    return data;
  } catch {
    return null;
  }
}

async function triggerSnapshot(
  triggerPath: string,
  destPath: string,
  timeoutMs = 120_000,
): Promise<{ path: string; sizeBytes: number; heapUsedMb?: number; rssMb?: number } | undefined> {
  NodeFS.mkdirSync(NodePath.dirname(destPath), { recursive: true });
  const donePath = `${triggerPath}.done`;
  NodeFS.rmSync(donePath, { force: true });
  NodeFS.writeFileSync(triggerPath, destPath);
  const ok = await waitForFile(donePath, timeoutMs);
  if (!ok) return undefined;
  try {
    const data = JSON.parse(NodeFS.readFileSync(donePath, "utf8")) as {
      ok: boolean;
      path?: string;
      sizeBytes?: number;
      heapUsedMb?: number;
      rssMb?: number;
      error?: string;
    };
    NodeFS.rmSync(donePath, { force: true });
    if (!data.ok || !data.path) {
      console.warn(`[soak] Snapshot failed: ${data.error ?? "unknown"}`);
      return undefined;
    }
    return {
      path: data.path,
      sizeBytes: data.sizeBytes ?? 0,
      ...(data.heapUsedMb === undefined ? {} : { heapUsedMb: data.heapUsedMb }),
      ...(data.rssMb === undefined ? {} : { rssMb: data.rssMb }),
    };
  } catch {
    return undefined;
  }
}

interface ManifestEntry {
  agent: number;
  thread: string;
  turn: number;
  profile: string;
  chunks: number;
  chars: number;
  sha256: string;
  stopReason: string;
  approvalsSent: number;
  bigCmds: number;
  toolCalls: number;
  thoughts: number;
  finishedAt: number;
}

function verifySoakRun(input: {
  dbPath: string;
  serverLogPath: string;
  manifestDir: string;
  watchedThreadWindows: Map<
    string,
    { snapshotSeq: number; seenSequences: Set<number>; seenEventIds: Set<string>; finalSeq: number }
  >;
}): SoakVerification {
  const ro = new NodeSqlite.DatabaseSync(input.dbPath, { readOnly: true });
  const textFailureSamples: Array<string> = [];
  let turnsChecked = 0;
  let turnsCompleteOk = 0;
  let turnsStoppedOk = 0;
  let incompleteOrOutOfOrderTexts = 0;
  let sameMsMessageReorders = 0;
  let stuckRuns = 0;
  const stuckRunSamples: Array<{ runId: string; threadId: string; status: string }> = [];
  let stuckRequests = 0;
  let watchedEventsVerified = 0;
  let lostEvents = 0;
  let coalescedUpdates = 0;
  const lostEventSamples: Array<string> = [];

  try {
    // 1. Stuck runs check
    const stuckRows = ro
      .prepare(
        `SELECT run_id, thread_id, status FROM orchestration_v2_projection_runs
         WHERE status IN ('preparing', 'queued', 'starting', 'running', 'waiting')`,
      )
      .all() as Array<{ run_id: string; thread_id: string; status: string }>;
    stuckRuns = stuckRows.length;
    for (const row of stuckRows.slice(0, 10)) {
      stuckRunSamples.push({
        runId: row.run_id,
        threadId: row.thread_id,
        status: row.status,
      });
    }

    // 2. Stuck pending runtime requests
    const reqRow = ro
      .prepare(
        `SELECT COUNT(*) AS cnt FROM orchestration_v2_projection_runtime_requests WHERE status = 'pending'`,
      )
      .get() as { cnt: number };
    stuckRequests = reqRow?.cnt ?? 0;

    // 3. Full text completeness & ordering against agent manifests
    const manifestEntries: Array<ManifestEntry> = [];
    if (NodeFS.existsSync(input.manifestDir)) {
      for (const file of NodeFS.readdirSync(input.manifestDir)) {
        if (!file.endsWith(".ndjson")) continue;
        const lines = NodeFS.readFileSync(NodePath.join(input.manifestDir, file), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean);
        for (const line of lines) {
          try {
            manifestEntries.push(JSON.parse(line) as ManifestEntry);
          } catch {
            // ignore truncated line on forced exit
          }
        }
      }
    }

    const msgStmt = ro.prepare(
      `SELECT payload_json FROM orchestration_v2_projection_messages
       WHERE thread_id = ? AND role = 'assistant'
       ORDER BY rowid ASC`,
    );
    const msgStmtProjectionOrder = ro.prepare(
      `SELECT payload_json FROM orchestration_v2_projection_messages
       WHERE thread_id = ? AND role = 'assistant'
       ORDER BY created_at ASC, message_id ASC`,
    );
    const msgTextsByThread = new Map<string, Array<string>>();
    const msgTextsProjByThread = new Map<string, Array<string>>();
    const parseMsgRows = (rows: Array<{ payload_json: string }>) =>
      rows.map((r) => {
        try {
          const parsed = JSON.parse(r.payload_json) as { text?: string };
          return typeof parsed.text === "string" ? parsed.text : "";
        } catch {
          return "";
        }
      });
    const getTexts = (threadId: string) => {
      let cached = msgTextsByThread.get(threadId);
      if (!cached) {
        cached = parseMsgRows(msgStmt.all(threadId) as Array<{ payload_json: string }>);
        msgTextsByThread.set(threadId, cached);
      }
      return cached;
    };
    const getTextsProjectionOrder = (threadId: string) => {
      let cached = msgTextsProjByThread.get(threadId);
      if (!cached) {
        cached = parseMsgRows(
          msgStmtProjectionOrder.all(threadId) as Array<{ payload_json: string }>,
        );
        msgTextsProjByThread.set(threadId, cached);
      }
      return cached;
    };

    const markerRe = /\[\[A(\d+)T(\d+)#(\d+)\]\]/g;
    for (const entry of manifestEntries) {
      if (!entry.thread || entry.chunks === 0) continue;
      turnsChecked += 1;
      const turnPrefix = `[[A${entry.agent}T${entry.turn}#`;
      const texts = getTexts(entry.thread);
      // An assistant turn splits into multiple message rows when thoughts or tool calls interleave.
      const matchedParts = texts.filter((t) => t.includes(turnPrefix));
      if (matchedParts.length === 0) {
        incompleteOrOutOfOrderTexts += 1;
        if (textFailureSamples.length < 15) {
          textFailureSamples.push(
            `missing turn A${entry.agent}T${entry.turn} on ${entry.thread} (stop=${entry.stopReason}, chunks=${entry.chunks})`,
          );
        }
        continue;
      }
      const matched = matchedParts.join("");

      // Check chunk markers are strictly 1..N with no gaps, duplicates, or reordering.
      const seenNums: Array<number> = [];
      markerRe.lastIndex = 0;
      for (const m of matched.matchAll(markerRe)) {
        if (Number(m[1]) === entry.agent && Number(m[2]) === entry.turn) {
          seenNums.push(Number(m[3]));
        }
      }
      let orderOk = true;
      for (let i = 0; i < seenNums.length; i += 1) {
        if (seenNums[i] !== i + 1) {
          orderOk = false;
          break;
        }
      }

      if (entry.stopReason === "end_turn") {
        const sha = NodeCrypto.createHash("sha256").update(matched).digest("hex");
        if (
          !orderOk ||
          seenNums.length !== entry.chunks ||
          matched.length !== entry.chars ||
          sha !== entry.sha256
        ) {
          incompleteOrOutOfOrderTexts += 1;
          if (textFailureSamples.length < 15) {
            textFailureSamples.push(
              `mismatch A${entry.agent}T${entry.turn} on ${entry.thread} (parts=${matchedParts.length}): orderOk=${orderOk} seen=${seenNums.length}/${entry.chunks} len=${matched.length}/${entry.chars} shaOk=${sha === entry.sha256}`,
            );
          }
        } else {
          turnsCompleteOk += 1;
          // Also check whether ProjectionStore's created_at, message_id sort reorders same-ms parts.
          const projJoined = getTextsProjectionOrder(entry.thread)
            .filter((t) => t.includes(turnPrefix))
            .join("");
          if (projJoined !== matched) {
            sameMsMessageReorders += 1;
          }
        }
      } else {
        // Stopped/cancelled turns must still preserve monotonic order for every persisted chunk.
        if (!orderOk) {
          incompleteOrOutOfOrderTexts += 1;
          if (textFailureSamples.length < 15) {
            textFailureSamples.push(
              `stopped-order-error A${entry.agent}T${entry.turn} on ${entry.thread}: seen=${seenNums.length}/${entry.chunks}`,
            );
          }
        } else {
          turnsStoppedOk += 1;
        }
      }
    }

    // 4. Lost events check for persistent connected clients on watched threads.
    // ThreadLiveEventCoalescer may supersede intermediate message.updated / turn-item.updated
    // frames for the same entity ID; non-coalescible events and each entity's latest state must arrive.
    const evStmt = ro.prepare(
      `SELECT sequence, event_id, event_type, payload_json FROM orchestration_events
       WHERE application_event_version = 2 AND aggregate_kind = 'thread'
         AND stream_id = ? AND sequence > ? AND sequence <= ?
       ORDER BY sequence ASC`,
    );
    const coalescibleTypes = new Set(["message.updated", "turn-item.updated"]);
    for (const [threadId, win] of input.watchedThreadWindows.entries()) {
      if (win.finalSeq <= win.snapshotSeq) continue;
      const rows = evStmt.all(threadId, win.snapshotSeq, win.finalSeq) as Array<{
        sequence: number;
        event_id: string;
        event_type: string;
        payload_json: string;
      }>;
      const lastSeqByCoalesceKey = new Map<string, number>();
      const rowKeys = new Array<string | null>(rows.length).fill(null);
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]!;
        if (!coalescibleTypes.has(row.event_type)) continue;
        try {
          const parsed = JSON.parse(row.payload_json) as { id?: string };
          if (typeof parsed.id === "string") {
            const key = `${row.event_type}:${parsed.id}`;
            rowKeys[i] = key;
            lastSeqByCoalesceKey.set(key, row.sequence);
          }
        } catch {
          // treat unparseable row as non-coalescible
        }
      }
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]!;
        watchedEventsVerified += 1;
        if (win.seenEventIds.has(row.event_id) || win.seenSequences.has(row.sequence)) continue;
        const key = rowKeys[i];
        if (key !== null && lastSeqByCoalesceKey.get(key!)! > row.sequence) {
          coalescedUpdates += 1;
          continue;
        }
        lostEvents += 1;
        if (lostEventSamples.length < 15) {
          lostEventSamples.push(
            `thread=${threadId} seq=${row.sequence} type=${row.event_type} id=${row.event_id}`,
          );
        }
      }
    }
  } finally {
    ro.close();
  }

  // 5. Server log scan
  let databaseIsLockedCount = 0;
  let unhandledErrors = 0;
  const unhandledErrorSamples: Array<string> = [];
  if (NodeFS.existsSync(input.serverLogPath)) {
    const lines = NodeFS.readFileSync(input.serverLogPath, "utf8").split("\n");
    const errorRe =
      /UnhandledRejection|uncaughtException|unhandled promise|ERR_INTERNAL_ASSERTION|SQLITE_CORRUPT|RangeError:|ReferenceError:|TypeError:/i;
    const lockedRe = /database is locked|SQLITE_BUSY/i;
    for (const line of lines) {
      if (lockedRe.test(line)) {
        databaseIsLockedCount += 1;
      }
      if (errorRe.test(line)) {
        unhandledErrors += 1;
        if (unhandledErrorSamples.length < 15) {
          unhandledErrorSamples.push(line.slice(0, 240));
        }
      }
    }
  }

  return {
    turnsChecked,
    turnsCompleteOk,
    turnsStoppedOk,
    incompleteOrOutOfOrderTexts,
    sameMsMessageReorders,
    textFailureSamples,
    stuckRuns,
    stuckRunSamples,
    stuckRequests,
    watchedEventsVerified,
    lostEvents,
    coalescedUpdates,
    lostEventSamples,
    databaseIsLockedCount,
    unhandledErrors,
    unhandledErrorSamples,
  };
}

/** Starts the real server on a copy of the seeded database and pairs with it. */
async function bootServer(
  runIndex: number,
  templateDir: string,
  profileOutPath: string | undefined,
  logAgents = false,
) {
  const runDir = cli["soak-dir"]
    ? (() => {
        const dir = NodePath.join(cli["soak-dir"], `run-${runIndex}-${Date.now()}`);
        NodeFS.mkdirSync(dir, { recursive: true });
        return dir;
      })()
    : NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `sshcode-load-run-${runIndex}-`));
  const baseDir = NodePath.join(runDir, "base");
  const userdataDir = NodePath.join(baseDir, "userdata");
  const homeDir = NodePath.join(runDir, "home");
  const manifestDir = NodePath.join(runDir, "manifests");
  NodeFS.mkdirSync(userdataDir, { recursive: true });
  NodeFS.mkdirSync(homeDir, { recursive: true });
  if (IS_SOAK) NodeFS.mkdirSync(manifestDir, { recursive: true });

  const dbPath = NodePath.join(userdataDir, "statev2.sqlite");
  NodeFS.copyFileSync(NodePath.join(templateDir, "statev2.sqlite"), dbPath);
  resetWorkspace(NodePath.join(templateDir, "workspace"));
  writeSettings(userdataDir, logAgents ? agentLogPathFor(runDir) : undefined);

  const probePath = NodePath.join(runDir, "probe.ndjson");
  const profileTriggerPath = NodePath.join(runDir, "start-profile.flag");
  const gcTriggerPath = NodePath.join(runDir, "gc.flag");
  const snapshotTriggerPath = NodePath.join(runDir, "snapshot.flag");
  const port = await pickFreePort();
  const origin = `http://127.0.0.1:${port}`;

  const env: NodeJS.ProcessEnv = {
    PATH: `${NodePath.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin`,
    HOME: homeDir,
    TMPDIR: runDir,
    LANG: "en_US.UTF-8",
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_PORT: String(port),
    SSHCODE_LOAD_PROBE_PATH: probePath,
    SSHCODE_LOAD_DB_PATH: dbPath,
    ...(IS_SOAK
      ? {
          SSHCODE_LOAD_GC_TRIGGER_PATH: gcTriggerPath,
          SSHCODE_LOAD_SNAPSHOT_TRIGGER_PATH: snapshotTriggerPath,
          SSHCODE_AGENT_MANIFEST_DIR: manifestDir,
        }
      : {}),
    ...(profileOutPath
      ? {
          SSHCODE_LOAD_PROFILE_PATH: profileOutPath,
          SSHCODE_LOAD_PROFILE_TRIGGER_PATH: profileTriggerPath,
          SSHCODE_LOAD_PROFILE_DURATION_MS: "15000",
        }
      : {}),
    NODE_OPTIONS: `--import=${PROBE_SCRIPT}`,
    // Timelines read every start's spans back, so keep more of the trace.
    ...(logAgents || cli["trace-out"] ? { T3CODE_TRACE_MAX_BYTES: String(200 * 1024 * 1024) } : {}),
    ...(cli["trace-out"] ? { T3CODE_TRACE_FILE: NodePath.resolve(cli["trace-out"]) } : {}),
  };

  const serverLogPath = NodePath.join(cli["check-dir"] ?? runDir, "server.log");
  const serverLogFd = NodeFS.openSync(serverLogPath, "w");
  const spawnServer = () =>
    NodeChildProcess.spawn(
      // `taskset` becomes the server, so its pid is the server's.
      ...onCpus(process.execPath, [
        ...(IS_SOAK ? ["--expose-gc"] : []),
        cli.entry,
        "--base-dir",
        baseDir,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--no-browser",
      ]),
      { cwd: SERVER_DIR, env, stdio: ["ignore", serverLogFd, serverLogFd] },
    );
  let server = spawnServer();
  // Lower priority, as agents have next to a server's own unit on Linux.
  const crowd = Array.from({ length: CROWD }, () => {
    const [command, args] = onCpus(process.execPath, [
      "-e",
      "const a = new Float64Array(65536); for (let i = 0; ; i += 1) a[i & 65535] += i;",
    ]);
    return NodeChildProcess.spawn("/usr/bin/nice", ["-n", "10", command, ...args], {
      stdio: "ignore",
    });
  });
  /** Ends the server and says how long that took. */
  const stopServer = async (signal: "SIGTERM" | "SIGKILL") => {
    const startedAt = Date.now();
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error(
        `The server had ended by itself (${server.exitCode ?? server.signalCode}):\n${NodeFS.readFileSync(serverLogPath, "utf8").slice(-3000)}`,
      );
    }
    const exited = new Promise<void>((resolve) => server.once("exit", () => resolve()));
    server.kill(signal);
    await exited;
    return Date.now() - startedAt;
  };
  const restartServer = () => {
    server = spawnServer();
    return server;
  };

  const cleanup = async () => {
    for (const busy of crowd) busy.kill("SIGKILL");
    if (server.exitCode === null && server.signalCode === null && !server.killed) {
      server.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          try {
            server.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 5_000);
        server.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
    }
    NodeFS.closeSync(serverLogFd);
    if (!cli["keep-dir"]) {
      if (IS_SOAK && cli["soak-dir"]) {
        // Keep logs/probe/minutes for analysis, drop large DB copy to conserve tmpfs space.
        NodeFS.rmSync(baseDir, { recursive: true, force: true });
      } else {
        NodeFS.rmSync(runDir, { recursive: true, force: true });
      }
    }
  };

  try {
    // Wait for server HTTP readiness
    const waitDeadline = Date.now() + (IS_SOAK ? 60_000 : 30_000);
    while (Date.now() < waitDeadline) {
      if (server.exitCode !== null) {
        const logTail = NodeFS.readFileSync(serverLogPath, "utf8").slice(-2000);
        throw new Error(`Server exited early (${server.exitCode}):\n${logTail}`);
      }
      const ok = await fetch(`${origin}/api/auth/session`).then(
        (res) => res.status < 500,
        () => false,
      );
      if (ok) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    // Mint pairing token and exchange for bearer + 2 WS tickets
    const paired = NodeChildProcess.execFileSync(
      process.execPath,
      ["src/bin.ts", "auth", "pairing", "create", "--base-dir", baseDir, "--ttl", "30m", "--json"],
      { cwd: SERVER_DIR, env: { ...env, NODE_OPTIONS: "" }, encoding: "utf8" },
    );
    const { credential } = JSON.parse(paired) as { credential: string };
    const tokenRes = await fetch(`${origin}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: credential,
        subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      }),
    });
    if (!tokenRes.ok) throw new Error(`Auth token exchange failed: ${tokenRes.status}`);
    const { access_token } = (await tokenRes.json()) as { access_token: string };
    const authHeaders = {
      Authorization: `Bearer ${access_token}`,
      "Content-Type": "application/json",
      [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION),
    };

    const makeWsTicket = async () => {
      const res = await fetch(`${origin}/api/auth/websocket-ticket`, {
        method: "POST",
        headers: authHeaders,
      });
      if (!res.ok) throw new Error(`WS ticket failed: ${res.status}`);
      const json = (await res.json()) as { ticket: string };
      return json.ticket;
    };

    const ticket1 = await makeWsTicket();
    const ticket2 = await makeWsTicket();

    const makeProtocol = (ticket: string) =>
      RpcClient.layerProtocolSocket({ pingTimeout: "30 seconds" }).pipe(
        Layer.provide(
          Socket.layerWebSocket(
            `${origin.replace("http:", "ws:")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
          ).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor)),
        ),
        Layer.provide(RpcSerialization.layerJson),
      );
    return {
      runDir,
      baseDir,
      dbPath,
      probePath,
      profileTriggerPath,
      gcTriggerPath,
      snapshotTriggerPath,
      manifestDir,
      serverLogPath,
      origin,
      server,
      stopServer,
      restartServer,
      cleanup,
      authHeaders,
      makeWsTicket,
      makeProtocol,
      ticket1,
      ticket2,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function runSingle(
  runIndex: number,
  templateDir: string,
  profileOutPath: string | undefined,
): Promise<RunSummary> {
  const {
    runDir,
    dbPath,
    probePath,
    profileTriggerPath,
    gcTriggerPath,
    snapshotTriggerPath,
    manifestDir,
    serverLogPath,
    origin,
    server,
    cleanup,
    authHeaders,
    makeWsTicket,
    makeProtocol,
    ticket1,
    ticket2,
  } = await bootServer(runIndex, templateDir, profileOutPath);
  try {
    // Record starting event sequence before streaming starts
    const readMaxSequence = () => {
      const ro = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = ro.prepare("SELECT MAX(sequence) AS seq FROM orchestration_events").get() as {
          seq: number | null;
        };
        return row?.seq ?? 0;
      } finally {
        ro.close();
      }
    };

    const eventDeliveryLatencies: number[] = [];
    const httpLatencies: number[] = [];
    let minuteHttpLatencies: number[] = [];
    let minuteDeliveryLatencies: number[] = [];
    let shellFramesClient1 = 0;
    let shellFramesClient2 = 0;
    let threadFramesClient1 = 0;
    let threadFramesClient2 = 0;
    let orderingErrors = 0;
    let controlDispatchMs = 0;
    let controlStopMs = 0;
    const sendTimes: number[] = [];
    const stopTimes: number[] = [];
    let steadyStartTs = 0;
    let steadyEndTs = 0;
    let seqBeforeSteady = 0;
    let seqAfterSteady = 0;

    // Soak tracking state
    const minutes: Array<MinuteRecord> = [];
    let baselineGc = null as GcReading | null;
    let endIdleGc = null as GcReading | null;
    const snapshots: {
      before?: Awaited<ReturnType<typeof triggerSnapshot>>;
      after?: Awaited<ReturnType<typeof triggerSnapshot>>;
    } = {};
    const soakCounters = {
      completedTurns: 0,
      stoppedTurns: 0,
      approvalsAnswered: 0,
      cycledThreads: 0,
      churnSessions: 0,
      churnErrors: 0,
      dispatchErrors: 0,
    };
    const watchedThreadWindows = new Map<
      string,
      {
        snapshotSeq: number;
        seenSequences: Set<number>;
        seenEventIds: Set<string>;
        finalSeq: number;
      }
    >();
    const minutesOutPath =
      cli["minutes-out"] ?? (IS_SOAK ? NodePath.join(runDir, "minutes.ndjson") : undefined);
    const readMaxSequenceForThread = (threadId: string) => {
      const ro = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = ro
          .prepare(
            `SELECT MAX(sequence) AS seq FROM orchestration_events
             WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ?`,
          )
          .get(threadId) as { seq: number | null };
        return row?.seq ?? 0;
      } finally {
        ro.close();
      }
    };
    const readLatestProbeLines = (sinceTs: number): Array<ProbeRecord> => {
      if (!NodeFS.existsSync(probePath)) return [];
      const lines = NodeFS.readFileSync(probePath, "utf8").trim().split("\n").filter(Boolean);
      const out: Array<ProbeRecord> = [];
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          const rec = JSON.parse(lines[i]!) as ProbeRecord;
          if (rec.pid !== undefined && rec.pid !== server.pid) continue;
          if (rec.ts < sinceTs) break;
          out.push(rec);
        } catch {
          // ignore partial trailing line
        }
      }
      return out.reverse();
    };
    const recordMinute = async (
      minuteIdx: number,
      phase: "baseline" | "active" | "idle",
      windowStartTs: number,
      elapsedSec: number,
      seqDelta: number,
      windowSec: number,
      activeTurnsCount?: number,
    ): Promise<MinuteRecord> => {
      const gc = await triggerGc(gcTriggerPath);
      const windowProbes = readLatestProbeLines(windowStartTs);
      const lastProbe = windowProbes.at(-1);
      const pCount = Math.max(1, windowProbes.length);
      const commitsSum = windowProbes.reduce((a, p) => a + p.commits, 0);
      const spawnsSum = windowProbes.reduce((a, p) => a + (p.spawns ?? 0), 0);
      const httpSnap = minuteHttpLatencies;
      minuteHttpLatencies = [];
      const delSnap = minuteDeliveryLatencies;
      minuteDeliveryLatencies = [];
      const childProcs = countChildProcesses(server.pid);
      const row: MinuteRecord = {
        minute: minuteIdx,
        elapsedSec: Math.round(elapsedSec),
        phase,
        rssMb: gc?.rssMb ?? lastProbe?.rssMb ?? 0,
        heapUsedMb: lastProbe?.heapUsedMb ?? gc?.heapUsedMb ?? 0,
        heapAfterGcMb: gc?.heapUsedMb ?? null,
        externalMb: gc?.externalMb ?? lastProbe?.externalMb ?? 0,
        openFds: gc?.openFds ?? lastProbe?.openFds ?? -1,
        childProcs,
        activeHandles: gc?.activeHandles ?? lastProbe?.activeHandles ?? -1,
        activeResources: gc?.activeResources ?? lastProbe?.activeResources ?? -1,
        dbMb: lastProbe?.dbMb ?? 0,
        walMb: lastProbe?.walMb ?? 0,
        shmMb: lastProbe?.shmMb ?? 0,
        eluMean: Number((windowProbes.reduce((a, p) => a + p.elu, 0) / pCount).toFixed(3)),
        eluP95: Number(
          percentile(
            windowProbes.map((p) => p.elu),
            0.95,
          ).toFixed(3),
        ),
        delayP95Ms: Number(
          percentile(
            windowProbes.map((p) => p.delayP95Ms),
            0.95,
          ).toFixed(2),
        ),
        delayMaxMs: Number(Math.max(0, ...windowProbes.map((p) => p.delayMaxMs)).toFixed(2)),
        httpP95Ms: Number(percentile(httpSnap, 0.95).toFixed(2)),
        deliveryP50Ms: Number(percentile(delSnap, 0.5).toFixed(1)),
        deliveryP95Ms: Number(percentile(delSnap, 0.95).toFixed(1)),
        commitsPerSec: Number((commitsSum / pCount).toFixed(1)),
        eventsPerSec: Number((Math.max(0, seqDelta) / Math.max(1, windowSec)).toFixed(1)),
        spawnsPerSec: Number((spawnsSum / pCount).toFixed(2)),
        ...(activeTurnsCount === undefined
          ? {}
          : {
              activeTurns: activeTurnsCount,
              completedTurns: soakCounters.completedTurns,
              stoppedTurns: soakCounters.stoppedTurns,
              approvalsAnswered: soakCounters.approvalsAnswered,
              cycledThreads: soakCounters.cycledThreads,
              churnSessions: soakCounters.churnSessions,
            }),
      };
      minutes.push(row);
      if (minutesOutPath) {
        NodeFS.mkdirSync(NodePath.dirname(minutesOutPath), { recursive: true });
        NodeFS.appendFileSync(minutesOutPath, `${JSON.stringify(row)}\n`);
      }
      console.log(
        `[soak] min=${row.minute} phase=${row.phase} rss=${row.rssMb}MB heapGC=${row.heapAfterGcMb ?? "?"}MB fds=${row.openFds} children=${row.childProcs} handles=${row.activeHandles} res=${row.activeResources} db=${row.dbMb}MB wal=${row.walMb}MB elu=${row.eluMean} dP95=${row.delayP95Ms}ms httpP95=${row.httpP95Ms}ms del=${row.deliveryP50Ms}/${row.deliveryP95Ms}ms ev/s=${row.eventsPerSec} sp/s=${row.spawnsPerSec}${activeTurnsCount === undefined ? "" : ` done=${soakCounters.completedTurns} stop=${soakCounters.stoppedTurns} appr=${soakCounters.approvalsAnswered} cyc=${soakCounters.cycledThreads}`}`,
      );
      return row;
    };

    const seenTsByItem = new Map<string, number>();
    const recordDeliveryFromItem = (frame: unknown) => {
      const nowMs = Date.now();
      if (typeof frame !== "object" || frame === null) return;
      const f = frame as {
        kind?: string;
        sequence?: number;
        event?: { type?: string; payload?: { id?: string; text?: string } };
      };
      if (f.kind !== "event") return;
      const ev = f.event;
      if (ev?.type !== "turn-item.updated" && ev?.type !== "message.updated") return;
      const text = ev.payload?.text;
      const id = ev.payload?.id ?? "unknown";
      if (typeof text !== "string") return;
      // Extract the last `ts=<digits>` emitted by the agent
      const matches = text.match(/ts=(\d{13})/g);
      if (!matches || matches.length === 0) return;
      const lastMatch = matches[matches.length - 1]!;
      const emittedTs = Number(lastMatch.slice(3));
      const prevTs = seenTsByItem.get(id) ?? 0;
      if (emittedTs > prevTs) {
        seenTsByItem.set(id, emittedTs);
        const latency = nowMs - emittedTs;
        if (latency >= 0 && latency < 60_000) {
          eventDeliveryLatencies.push(latency);
          if (IS_SOAK) minuteDeliveryLatencies.push(latency);
        }
      }
    };

    const watchThread = (
      client: LoadClient,
      threadId: ThreadId,
      onFrame: () => void,
      trackLoss = false,
      onEvent?: (ev: { type?: string; payload?: Record<string, unknown> }) => void,
    ) =>
      Effect.gen(function* () {
        let lastSeq = -1;
        let synchronized = false;
        const win = trackLoss
          ? (() => {
              const created = {
                snapshotSeq: 0,
                seenSequences: new Set<number>(),
                seenEventIds: new Set<string>(),
                finalSeq: 0,
              };
              watchedThreadWindows.set(threadId, created);
              return created;
            })()
          : undefined;
        yield* client[ORCHESTRATION_V2_WS_METHODS.subscribeThread](
          trackLoss ? { threadId, requestCompletionMarker: true } : { threadId },
        ).pipe(
          Stream.runForEach((frame) =>
            Effect.sync(() => {
              onFrame();
              if (frame.kind === "snapshot" && win) {
                win.snapshotSeq = frame.snapshotSequence;
                lastSeq = frame.snapshotSequence;
              } else if (frame.kind === "synchronized") {
                synchronized = true;
              } else if (frame.kind === "event") {
                const seq = frame.sequence;
                if (seq <= lastSeq) orderingErrors += 1;
                lastSeq = seq;
                if (win && synchronized) {
                  win.seenSequences.add(seq);
                  const evId = (frame.event as { id?: string })?.id;
                  if (typeof evId === "string") win.seenEventIds.add(evId);
                }
                recordDeliveryFromItem(frame);
                if (onEvent) {
                  onEvent(frame.event as { type?: string; payload?: Record<string, unknown> });
                }
              }
            }),
          ),
          Effect.catch(() => Effect.void),
        );
      });

    const watchShell = (client: LoadClient, onFrame: () => void) =>
      client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(
        Stream.runForEach(() => Effect.sync(onFrame)),
        Effect.catch(() => Effect.void),
      );

    await Effect.runPromise(
      Effect.gen(function* () {
        const ctx1 = yield* Layer.build(makeProtocol(ticket1));
        const ctx2 = yield* Layer.build(makeProtocol(ticket2));
        const client1 = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(ctx1));
        const client2 = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(ctx2));
        console.log(`[load] Run ${runIndex}: connected 2 WS clients`);

        // Connect 2 clients: both subscribe to shell; client1 watches lead + subagent-0, client2 watches subagent-1 + control
        const fShell1 = yield* Effect.forkScoped(
          watchShell(client1, () => {
            shellFramesClient1 += 1;
          }),
        );
        const fShell2 = yield* Effect.forkScoped(
          watchShell(client2, () => {
            shellFramesClient2 += 1;
          }),
        );
        const fThread1a = yield* Effect.forkScoped(
          watchThread(client1, LEAD_THREAD_ID, () => {
            threadFramesClient1 += 1;
          }),
        );
        const fThread1b = yield* Effect.forkScoped(
          watchThread(
            client1,
            subagentId(0),
            () => {
              threadFramesClient1 += 1;
            },
            IS_SOAK,
          ),
        );
        const fThread2a = yield* Effect.forkScoped(
          watchThread(
            client2,
            subagentId(1),
            () => {
              threadFramesClient2 += 1;
            },
            IS_SOAK,
          ),
        );
        const fThread2b = yield* Effect.forkScoped(
          watchThread(
            client2,
            CONTROL_THREAD_ID,
            () => {
              threadFramesClient2 += 1;
            },
            IS_SOAK,
          ),
        );

        let soakVerification: SoakVerification | undefined;
        let soakLimits: Array<LimitResult> = [];
        let soakEndActiveSeq = 0;

        if (IS_SOAK) {
          // Track 2 additional profile threads (a long-answer thread and a bigcmd thread) for lost-event checks.
          const extraWatched: Array<Effect.Effect<void, never>> = [];
          const extraFibers: Array<Fiber.Fiber<void, never>> = [];
          const longWatchIdx = Array.from({ length: SUBAGENT_COUNT }, (_, i) => i).find(
            (i) => profileForSlot(i) === "long",
          );
          const bigWatchIdx = Array.from({ length: SUBAGENT_COUNT }, (_, i) => i).find(
            (i) => profileForSlot(i) === "bigcmd",
          );
          if (longWatchIdx !== undefined) {
            extraFibers.push(
              yield* Effect.forkScoped(
                watchThread(
                  client1,
                  subagentId(longWatchIdx),
                  () => {
                    threadFramesClient1 += 1;
                  },
                  true,
                ),
              ),
            );
          }
          if (bigWatchIdx !== undefined) {
            extraFibers.push(
              yield* Effect.forkScoped(
                watchThread(
                  client2,
                  subagentId(bigWatchIdx),
                  () => {
                    threadFramesClient2 += 1;
                  },
                  true,
                ),
              ),
            );
          }
          void extraWatched;

          // Dedicated approver client (connected before baseline GC so idle baseline matches end-of-idle).
          const approvalTicket = yield* Effect.promise(() => makeWsTicket());
          const approverCtx = yield* Layer.build(makeProtocol(approvalTicket));
          const approverClient = yield* RpcClient.make(WsRpcGroup).pipe(
            Effect.provide(approverCtx),
          );
          const answeredRequestIds = new Set<string>();
          const approvalSlots = Array.from({ length: SUBAGENT_COUNT }, (_, i) => i).filter(
            (i) => profileForSlot(i) === "approval",
          );
          const slotThreadIds = Array.from({ length: SUBAGENT_COUNT }, (_, i) => subagentId(i));
          const slotTurns = Array.from({ length: SUBAGENT_COUNT }, () => 0);
          const slotRunning = Array.from({ length: SUBAGENT_COUNT }, () => false);
          const slotRunId = Array.from({ length: SUBAGENT_COUNT }, () => "" as string);
          const slotStartedAt = Array.from({ length: SUBAGENT_COUNT }, () => 0);
          const approvalFibers: Array<Fiber.Fiber<void, never>> = [];
          const activeSlotWatchFibers: Array<Fiber.Fiber<void, never>> = [];

          // Listen for approvals across all approval-profile slots and answer them automatically.
          for (const slotIdx of approvalSlots) {
            const tid = slotThreadIds[slotIdx]!;
            approvalFibers.push(
              yield* Effect.forkScoped(
                watchThread(
                  approverClient,
                  tid,
                  () => {},
                  false,
                  (ev) => {
                    if (ev?.type !== "runtime-request.updated") return;
                    const payload = ev.payload as
                      | { id?: string; status?: string; kind?: string }
                      | undefined;
                    if (!payload?.id || payload.status !== "pending") return;
                    if (answeredRequestIds.has(payload.id)) return;
                    answeredRequestIds.add(payload.id);
                    const decision =
                      soakCounters.approvalsAnswered % 5 === 4 ? "decline" : "accept";
                    soakCounters.approvalsAnswered += 1;
                    const reqId = payload.id;
                    void Effect.runPromise(
                      approverClient[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                        type: "runtime-request.respond",
                        commandId: CommandId.make(
                          `soak-approve-${runIndex}-${NodeCrypto.randomUUID()}`,
                        ),
                        threadId: slotThreadIds[slotIdx]!,
                        requestId: reqId as never,
                        decision,
                      }).pipe(
                        Effect.catch(() =>
                          Effect.sync(() => {
                            soakCounters.dispatchErrors += 1;
                          }),
                        ),
                      ),
                    );
                  },
                ),
              ),
            );
          }

          // Give initial snapshots and background services a moment to settle before baseline GC.
          yield* Effect.sleep("3000 millis");
          baselineGc = yield* Effect.promise(() => triggerGc(gcTriggerPath));
          yield* Effect.promise(async () => {
            const baselineRow: MinuteRecord = {
              minute: 0,
              elapsedSec: 0,
              phase: "baseline",
              rssMb: baselineGc?.rssMb ?? 0,
              heapUsedMb: baselineGc?.heapUsedMb ?? 0,
              heapAfterGcMb: baselineGc?.heapUsedMb ?? null,
              externalMb: baselineGc?.externalMb ?? 0,
              openFds: baselineGc?.openFds ?? -1,
              childProcs: countChildProcesses(server.pid),
              activeHandles: baselineGc?.activeHandles ?? -1,
              activeResources: baselineGc?.activeResources ?? -1,
              dbMb: Number((NodeFS.statSync(dbPath).size / (1024 * 1024)).toFixed(2)),
              walMb: (() => {
                try {
                  return Number((NodeFS.statSync(`${dbPath}-wal`).size / (1024 * 1024)).toFixed(2));
                } catch {
                  return 0;
                }
              })(),
              shmMb: 0,
              eluMean: 0,
              eluP95: 0,
              delayP95Ms: 0,
              delayMaxMs: 0,
              httpP95Ms: 0,
              deliveryP50Ms: 0,
              deliveryP95Ms: 0,
              commitsPerSec: 0,
              eventsPerSec: 0,
              spawnsPerSec: 0,
            };
            minutes.push(baselineRow);
            if (minutesOutPath) {
              NodeFS.mkdirSync(NodePath.dirname(minutesOutPath), { recursive: true });
              NodeFS.appendFileSync(minutesOutPath, `${JSON.stringify(baselineRow)}\n`);
            }
            console.log(
              `[soak] baseline rss=${baselineRow.rssMb}MB heapGC=${baselineRow.heapAfterGcMb ?? "?"}MB fds=${baselineRow.openFds} children=${baselineRow.childProcs} handles=${baselineRow.activeHandles} res=${baselineRow.activeResources} db=${baselineRow.dbMb}MB wal=${baselineRow.walMb}MB`,
            );
          });

          if (cli["snapshot-before"]) {
            console.log(`[soak] Capturing before heap snapshot -> ${cli["snapshot-before"]}`);
            snapshots.before = yield* Effect.promise(() =>
              triggerSnapshot(snapshotTriggerPath, cli["snapshot-before"]!),
            );
          }

          const makeMixedPrompt = (slotIdx: number, turn: number, threadId: string) => {
            const profile = profileForSlot(slotIdx);
            const common = `mode=mixed profile=${profile} agent=${slotIdx} turn=${turn} thread=${threadId} intervalMs=${INTERVAL_MS}`;
            if (profile === "short") {
              const dur = 2_500 + ((slotIdx * 733 + turn * 311) % 4_500);
              return `Soak short ${common} durationMs=${dur} toolEvery=0 thoughtEvery=0 toolOutputBytes=256`;
            }
            if (profile === "long") {
              const dur = 22_000 + ((slotIdx * 997 + turn * 541) % 20_000);
              return `Soak long ${common} durationMs=${dur} toolEvery=18 thoughtEvery=5 toolOutputBytes=1500 longChunkBytes=480`;
            }
            if (profile === "bigcmd") {
              const dur = 16_000 + ((slotIdx * 613 + turn * 271) % 14_000);
              return `Soak bigcmd ${common} durationMs=${dur} toolEvery=0 thoughtEvery=10 bigCmdEvery=25 bigCmdBytes=${BIG_CMD_BYTES} toolOutputBytes=1024`;
            }
            if (profile === "tools") {
              const dur = 15_000 + ((slotIdx * 509 + turn * 197) % 12_000);
              return `Soak tools ${common} durationMs=${dur} toolEvery=8 thoughtEvery=10 toolBurst=5 toolOutputBytes=1500`;
            }
            const dur = 15_000 + ((slotIdx * 401 + turn * 157) % 15_000);
            return `Soak approval ${common} durationMs=${dur} toolEvery=0 thoughtEvery=8 approvalEvery=14 toolOutputBytes=512`;
          };

          const dispatchSlotTurn = (slotIdx: number) =>
            Effect.gen(function* () {
              const tid = slotThreadIds[slotIdx]!;
              slotTurns[slotIdx] = (slotTurns[slotIdx] ?? 0) + 1;
              const turn = slotTurns[slotIdx]!;
              const text = makeMixedPrompt(slotIdx, turn, tid);
              slotRunning[slotIdx] = true;
              slotStartedAt[slotIdx] = Date.now();
              slotRunId[slotIdx] = "";
              yield* client1[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make(
                  `soak-start-${runIndex}-${slotIdx}-${turn}-${NodeCrypto.randomUUID()}`,
                ),
                threadId: tid,
                messageId: MessageId.make(
                  `soak-msg-${runIndex}-${slotIdx}-${turn}-${NodeCrypto.randomUUID()}`,
                ),
                text,
                attachments: [],
                dispatchMode: { type: "start_immediately" },
              }).pipe(
                Effect.asVoid,
                Effect.catch(() =>
                  Effect.sync(() => {
                    soakCounters.dispatchErrors += 1;
                    slotRunning[slotIdx] = false;
                  }),
                ),
              );
            });

          const cycleShortSlot = (slotIdx: number) =>
            Effect.gen(function* () {
              const oldThreadId = slotThreadIds[slotIdx]!;
              const newThreadId = ThreadId.make(
                `soak-cycled-${runIndex}-${slotIdx}-${soakCounters.cycledThreads + 1}-${Date.now()}`,
              );
              const created = yield* client1[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                type: "thread.create",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make(`soak-create-${runIndex}-${NodeCrypto.randomUUID()}`),
                threadId: newThreadId,
                projectId: PROJECT_ID,
                title: `Cycled subagent ${soakCounters.cycledThreads + 1}`,
                modelSelection: { instanceId: INSTANCE_ID, model: MODEL },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
              }).pipe(
                Effect.as(true),
                Effect.catch(() =>
                  Effect.sync(() => {
                    soakCounters.dispatchErrors += 1;
                    return false;
                  }),
                ),
              );
              if (!created) return;
              soakCounters.cycledThreads += 1;
              slotThreadIds[slotIdx] = newThreadId;
              // Archive the previous finished thread to exercise full create -> run -> archive lifecycle.
              if (!oldThreadId.startsWith("load-subagent-")) {
                yield* client1[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                  type: "thread.archive",
                  commandId: CommandId.make(`soak-archive-${runIndex}-${NodeCrypto.randomUUID()}`),
                  threadId: oldThreadId,
                }).pipe(
                  Effect.asVoid,
                  Effect.catch(() => Effect.void),
                );
              }
            });

          // Initial wave dispatch across all N slots
          const launchStartedAt = Date.now();
          yield* Effect.forEach(
            Array.from({ length: SUBAGENT_COUNT }, (_, i) => i),
            (i) => dispatchSlotTurn(i),
            { concurrency: 12 },
          );
          console.log(
            `[soak] Run ${runIndex}: launched ${SUBAGENT_COUNT} mixed agents in ${Date.now() - launchStartedAt} ms`,
          );

          yield* Effect.sleep("3000 millis");
          steadyStartTs = Date.now();
          seqBeforeSteady = readMaxSequence();
          if (profileOutPath) {
            NodeFS.writeFileSync(profileTriggerPath, "1");
          }

          let activeRunning = true;
          let probing = true;
          let churning = true;

          // Continuous HTTP latency probe every 50ms
          const httpFiber = yield* Effect.forkScoped(
            Effect.promise(async () => {
              while (probing) {
                const t0 = performance.now();
                try {
                  const res = await fetch(`${origin}/api/auth/session`, { headers: authHeaders });
                  await res.arrayBuffer();
                  const dt = performance.now() - t0;
                  httpLatencies.push(dt);
                  minuteHttpLatencies.push(dt);
                } catch {
                  const dt = performance.now() - t0;
                  httpLatencies.push(dt);
                  minuteHttpLatencies.push(dt);
                }
                const elapsed = performance.now() - t0;
                await new Promise((r) => setTimeout(r, Math.max(5, 50 - elapsed)));
              }
            }),
          );

          const slotTurnFinished = (slotIdx: number, expectedTurn: number): boolean => {
            if (expectedTurn <= 0) return true;
            const mFile = NodePath.join(manifestDir, `agent-${slotIdx}.ndjson`);
            if (!NodeFS.existsSync(mFile)) return false;
            try {
              const lines = NodeFS.readFileSync(mFile, "utf8").trim().split("\n");
              for (let i = lines.length - 1; i >= 0; i -= 1) {
                const line = lines[i];
                if (!line) continue;
                const parsed = JSON.parse(line) as { turn?: number };
                if ((parsed.turn ?? 0) >= expectedTurn) return true;
              }
            } catch {
              return false;
            }
            return false;
          };

          // Slot scheduler: only re-dispatch once the fake agent manifest confirms the current turn
          // finished AND getThreadShell confirms no active run remains (prevents queue snowballing).
          const schedulerFiber = yield* Effect.forkScoped(
            Effect.gen(function* () {
              let cursor = 0;
              while (activeRunning) {
                const batch: Array<number> = [];
                const batchSize = Math.min(20, SUBAGENT_COUNT);
                for (let k = 0; k < batchSize; k += 1) {
                  batch.push((cursor + k) % SUBAGENT_COUNT);
                }
                cursor = (cursor + batchSize) % SUBAGENT_COUNT;

                yield* Effect.forEach(
                  batch,
                  (slotIdx) =>
                    Effect.gen(function* () {
                      const expectedTurn = slotTurns[slotIdx] ?? 0;
                      // Never double-dispatch while the current turn has not even finished emitting.
                      if (slotRunning[slotIdx] && !slotTurnFinished(slotIdx, expectedTurn)) {
                        return;
                      }
                      const tid = slotThreadIds[slotIdx]!;
                      const shell = yield* client2[ORCHESTRATION_V2_WS_METHODS.getThreadShell]({
                        threadId: tid,
                      }).pipe(Effect.catch(() => Effect.succeed(null)));
                      if (!shell) return;
                      if (shell.activeRunId) {
                        slotRunId[slotIdx] = shell.activeRunId;
                        slotRunning[slotIdx] = true;
                        return;
                      }
                      // Also guard against a tiny window where the turn finished but a new run is queued/starting.
                      if (Date.now() - (slotStartedAt[slotIdx] ?? 0) < 2_000) {
                        return;
                      }
                      if (slotRunning[slotIdx]) {
                        slotRunning[slotIdx] = false;
                        slotRunId[slotIdx] = "";
                        soakCounters.completedTurns += 1;
                      }
                      if (!activeRunning) return;
                      const profile = profileForSlot(slotIdx);
                      if (
                        profile === "short" &&
                        soakCounters.cycledThreads < MAX_CYCLED_THREADS &&
                        soakCounters.completedTurns % 5 === 0
                      ) {
                        yield* cycleShortSlot(slotIdx);
                      }
                      yield* dispatchSlotTurn(slotIdx);
                    }),
                  { concurrency: 6 },
                );

                yield* Effect.sleep("1200 millis");
              }
            }),
          );

          // Periodic mid-turn Stop (run.interrupt) every 15s (holdQueue: false so the slot resumes cleanly)
          const stopperFiber = yield* Effect.forkScoped(
            Effect.gen(function* () {
              let stopIdx = 0;
              while (activeRunning) {
                yield* Effect.sleep("15000 millis");
                if (!activeRunning) break;
                const candidates = Array.from({ length: SUBAGENT_COUNT }, (_, i) => i).filter(
                  (i) => slotRunning[i] && slotRunId[i] !== "",
                );
                if (candidates.length === 0) continue;
                const chosen = candidates[stopIdx % candidates.length]!;
                stopIdx += 1;
                const runId = slotRunId[chosen]!;
                const tid = slotThreadIds[chosen]!;
                const stopT0 = performance.now();
                const ok = yield* client2[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                  type: "run.interrupt",
                  commandId: CommandId.make(
                    `soak-stop-${runIndex}-${chosen}-${NodeCrypto.randomUUID()}`,
                  ),
                  threadId: tid,
                  runId: runId as never,
                  holdQueue: false,
                }).pipe(
                  Effect.as(true),
                  Effect.catch(() =>
                    Effect.sync(() => {
                      soakCounters.dispatchErrors += 1;
                      return false;
                    }),
                  ),
                );
                if (ok) {
                  slotRunId[chosen] = "";
                  soakCounters.stoppedTurns += 1;
                  if (controlStopMs === 0) controlStopMs = performance.now() - stopT0;
                }
              }
            }),
          );

          // Control dispatch timing sample halfway through active phase
          const controlProbeFiber = yield* Effect.forkScoped(
            Effect.gen(function* () {
              yield* Effect.sleep(`${Math.max(5_000, Math.floor(DURATION_MS / 2))} millis`);
              const t0 = performance.now();
              yield* client2[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make(
                  `soak-control-dispatch-${runIndex}-${NodeCrypto.randomUUID()}`,
                ),
                threadId: CONTROL_THREAD_ID,
                messageId: MessageId.make(
                  `soak-control-msg-${runIndex}-${NodeCrypto.randomUUID()}`,
                ),
                text: `mode=mixed profile=short agent=999 turn=1 thread=${CONTROL_THREAD_ID} durationMs=15000 intervalMs=150 toolEvery=0 thoughtEvery=0 toolOutputBytes=256`,
                attachments: [],
                dispatchMode: { type: "start_immediately" },
              }).pipe(Effect.catch(() => Effect.void));
              controlDispatchMs = performance.now() - t0;
              yield* Effect.sleep("800 millis");
              const cs = yield* client2[ORCHESTRATION_V2_WS_METHODS.getThreadShell]({
                threadId: CONTROL_THREAD_ID,
              }).pipe(Effect.catch(() => Effect.succeed(null)));
              if (cs?.activeRunId) {
                const st0 = performance.now();
                yield* client2[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                  type: "run.interrupt",
                  commandId: CommandId.make(
                    `soak-control-stop-${runIndex}-${NodeCrypto.randomUUID()}`,
                  ),
                  threadId: CONTROL_THREAD_ID,
                  runId: cs.activeRunId,
                  holdQueue: true,
                }).pipe(Effect.catch(() => Effect.void));
                controlStopMs = performance.now() - st0;
                soakCounters.stoppedTurns += 1;
              }
            }),
          );

          // Churn clients: connect, subscribe shell + 2 chats, read projection, stay 4-8s, disconnect, repeat.
          const churnFibers: Array<Fiber.Fiber<void, never>> = [];
          for (let c = 0; c < CHURN_CLIENTS; c += 1) {
            churnFibers.push(
              yield* Effect.forkScoped(
                Effect.gen(function* () {
                  let iter = 0;
                  while (churning) {
                    iter += 1;
                    const cId = c;
                    yield* Effect.scoped(
                      Effect.gen(function* () {
                        const ticket = yield* Effect.promise(() => makeWsTicket());
                        const cCtx = yield* Layer.build(makeProtocol(ticket));
                        const cClient = yield* RpcClient.make(WsRpcGroup).pipe(
                          Effect.provide(cCtx),
                        );
                        const idxA = (cId * 13 + iter * 7) % SUBAGENT_COUNT;
                        const idxB = (cId * 17 + iter * 11 + 3) % SUBAGENT_COUNT;
                        const tidA = slotThreadIds[idxA]!;
                        const tidB = slotThreadIds[idxB]!;
                        const fS = yield* Effect.forkScoped(watchShell(cClient, () => {}));
                        const fA = yield* Effect.forkScoped(watchThread(cClient, tidA, () => {}));
                        const fB = yield* Effect.forkScoped(watchThread(cClient, tidB, () => {}));
                        yield* cClient[ORCHESTRATION_V2_WS_METHODS.getThreadShell]({
                          threadId: tidA,
                        }).pipe(Effect.catch(() => Effect.succeed(null)));
                        yield* cClient[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
                          threadId: tidB,
                        }).pipe(Effect.catch(() => Effect.succeed(null)));
                        const holdMs = 4_000 + ((iter * 1_103 + cId * 701) % 4_000);
                        yield* Effect.sleep(`${holdMs} millis`);
                        yield* Effect.forEach([fS, fA, fB], (f) => Fiber.interrupt(f), {
                          discard: true,
                        });
                        soakCounters.churnSessions += 1;
                      }),
                    ).pipe(
                      Effect.catch(() =>
                        Effect.sync(() => {
                          soakCounters.churnErrors += 1;
                        }),
                      ),
                    );
                    if (!churning) break;
                    yield* Effect.sleep(`${500 + ((iter * 317) % 1000)} millis`);
                  }
                }),
              ),
            );
          }

          // Active soak minute loop
          const activeEndAt = steadyStartTs + DURATION_MS;
          let minuteIndex = 0;
          let prevWindowTs = steadyStartTs;
          let prevWindowSeq = seqBeforeSteady;
          while (Date.now() < activeEndAt) {
            const nextTick = Math.min(activeEndAt, prevWindowTs + 60_000);
            const waitMs = Math.max(200, nextTick - Date.now());
            yield* Effect.sleep(`${waitMs} millis`);
            const nowTs = Date.now();
            const nowSeq = readMaxSequence();
            minuteIndex += 1;
            const activeTurnsCount = slotRunning.filter(Boolean).length;
            yield* Effect.promise(() =>
              recordMinute(
                minuteIndex,
                "active",
                prevWindowTs,
                (nowTs - steadyStartTs) / 1000,
                nowSeq - prevWindowSeq,
                (nowTs - prevWindowTs) / 1000,
                activeTurnsCount,
              ),
            );
            prevWindowTs = nowTs;
            prevWindowSeq = nowSeq;
          }

          activeRunning = false;
          churning = false;
          steadyEndTs = Date.now();
          seqAfterSteady = readMaxSequence();

          yield* Effect.forEach(
            [schedulerFiber, stopperFiber, controlProbeFiber, ...churnFibers],
            (f) => Fiber.interrupt(f),
            { discard: true },
          );

          // Drain: wait for active turns to finish naturally (up to 120s), answering any remaining approvals.
          const drainDeadline = Date.now() + 120_000;
          console.log(`[soak] Waiting for active turns to drain (max 120s)...`);
          while (Date.now() < drainDeadline) {
            const ro = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
            let activeCount = 0;
            try {
              const row = ro
                .prepare(
                  `SELECT COUNT(*) AS cnt FROM orchestration_v2_projection_runs
                   WHERE status IN ('preparing', 'queued', 'starting', 'running', 'waiting')`,
                )
                .get() as { cnt: number };
              activeCount = row?.cnt ?? 0;
            } finally {
              ro.close();
            }
            if (activeCount === 0) break;
            yield* Effect.sleep("1500 millis");
          }
          probing = false;
          yield* Fiber.await(httpFiber);

          if (cli["active-done-file"]) {
            NodeFS.mkdirSync(NodePath.dirname(cli["active-done-file"]), { recursive: true });
            NodeFS.writeFileSync(cli["active-done-file"], String(Date.now()));
          }

          // Idle leak watch (5 minutes by default in soak mode)
          if (IDLE_MS > 0) {
            console.log(`[soak] Starting idle leak watch for ${Math.round(IDLE_MS / 1000)}s...`);
            const idleStartTs = Date.now();
            const idleEndAt = idleStartTs + IDLE_MS;
            let idlePrevTs = idleStartTs;
            let idlePrevSeq = readMaxSequence();
            while (Date.now() < idleEndAt) {
              const nextTick = Math.min(idleEndAt, idlePrevTs + 60_000);
              const waitMs = Math.max(200, nextTick - Date.now());
              yield* Effect.sleep(`${waitMs} millis`);
              const nowTs = Date.now();
              const nowSeq = readMaxSequence();
              minuteIndex += 1;
              yield* Effect.promise(() =>
                recordMinute(
                  minuteIndex,
                  "idle",
                  idlePrevTs,
                  (nowTs - steadyStartTs) / 1000,
                  nowSeq - idlePrevSeq,
                  (nowTs - idlePrevTs) / 1000,
                ),
              );
              idlePrevTs = nowTs;
              idlePrevSeq = nowSeq;
            }
          }

          endIdleGc = yield* Effect.promise(() => triggerGc(gcTriggerPath));
          if (cli["snapshot-after"]) {
            console.log(`[soak] Capturing after heap snapshot -> ${cli["snapshot-after"]}`);
            snapshots.after = yield* Effect.promise(() =>
              triggerSnapshot(snapshotTriggerPath, cli["snapshot-after"]!),
            );
          }

          // Snapshot final persisted sequence per watched thread for lost-event verification.
          soakEndActiveSeq = readMaxSequence();
          void soakEndActiveSeq;
          for (const [tid, win] of watchedThreadWindows.entries()) {
            win.finalSeq = readMaxSequenceForThread(tid);
          }

          // Small grace window for final WS frames to arrive before closing streams.
          yield* Effect.sleep("1000 millis");

          yield* Effect.forEach(
            [
              fShell1,
              fShell2,
              fThread1a,
              fThread1b,
              fThread2a,
              fThread2b,
              ...extraFibers,
              ...approvalFibers,
              ...activeSlotWatchFibers,
            ],
            (f) => Fiber.interrupt(f),
            { discard: true },
          );

          // Run DB & log verification before cleanup removes the DB copy.
          soakVerification = verifySoakRun({
            dbPath,
            serverLogPath,
            manifestDir,
            watchedThreadWindows,
          });
        } else {
          for (let index = 2; index < WATCHED_CHATS; index += 1) {
            yield* Effect.forkScoped(
              watchThread(index % 2 === 0 ? client1 : client2, subagentId(index), () => {
                if (index % 2 === 0) threadFramesClient1 += 1;
                else threadFramesClient2 += 1;
              }),
            );
          }
          // Give initial snapshots a moment to settle
          yield* Effect.sleep("1500 millis");

          // Launch all streaming subagents in small waves so process spawns complete smoothly
          const promptBody = (i: number) =>
            `Run synthetic streaming workload: durationMs=${DURATION_MS} intervalMs=${INTERVAL_MS} agent=${i} toolEvery=12 thoughtEvery=6 toolOutputBytes=1500`;

          const launchStartedAt = Date.now();
          yield* Effect.forEach(
            Array.from({ length: SUBAGENT_COUNT }, (_, i) => i),
            (i) =>
              client1[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make(`load-start-${runIndex}-${i}-${NodeCrypto.randomUUID()}`),
                threadId: subagentId(i),
                messageId: MessageId.make(`load-msg-${runIndex}-${i}-${NodeCrypto.randomUUID()}`),
                text: promptBody(i),
                attachments: [],
                dispatchMode: { type: "start_immediately" },
              }).pipe(Effect.asVoid),
            { concurrency: 10 },
          );
          const launchMs = Date.now() - launchStartedAt;
          console.log(
            `[load] Run ${runIndex}: dispatched ${SUBAGENT_COUNT} subagents in ${launchMs} ms`,
          );

          // Wait 3s for all ACP child processes to initialize and enter steady-state streaming
          yield* Effect.sleep("3000 millis");

          steadyStartTs = Date.now();
          seqBeforeSteady = readMaxSequence();
          if (profileOutPath) {
            NodeFS.writeFileSync(profileTriggerPath, "1");
          }
          const steadyDurationMs = Math.max(10_000, DURATION_MS - 6_000);

          // Continuous HTTP probe every 50ms during steady state
          let probing = true;
          const httpProbeLoop = Effect.promise(async () => {
            while (probing) {
              const t0 = performance.now();
              try {
                const res = await fetch(`${origin}/api/auth/session`, { headers: authHeaders });
                await res.arrayBuffer();
                httpLatencies.push(performance.now() - t0);
              } catch {
                httpLatencies.push(performance.now() - t0);
              }
              const elapsed = performance.now() - t0;
              const sleepMs = Math.max(5, 50 - elapsed);
              await new Promise((r) => setTimeout(r, sleepMs));
            }
          });
          const httpFiber = yield* Effect.forkScoped(httpProbeLoop);

          const command = (input: Parameters<LoadClient[typeof DISPATCH]>[0], times: number[]) =>
            Effect.gen(function* () {
              const startedAt = performance.now();
              yield* client2[DISPATCH](input);
              if (probing) times.push(performance.now() - startedAt);
            });
          /** Sends to one chat, stops its turn once it runs, and starts over. */
          const commandLoop = (chat: number) =>
            Effect.gen(function* () {
              const threadId = controlChatId(chat);
              yield* Effect.sleep(`${chat * 130} millis`);
              while (probing) {
                yield* command(
                  {
                    type: "message.dispatch",
                    createdBy: "user",
                    creationSource: "web",
                    commandId: CommandId.make(`load-send-${NodeCrypto.randomUUID()}`),
                    threadId,
                    messageId: MessageId.make(`load-send-msg-${NodeCrypto.randomUUID()}`),
                    text: `Control turn durationMs=20000 intervalMs=150 agent=${900 + chat}`,
                    attachments: [],
                    dispatchMode: { type: "start_immediately" },
                  },
                  sendTimes,
                );
                let runId = null as RunId | null;
                for (let tries = 0; runId === null && tries < 100; tries += 1) {
                  yield* Effect.sleep("50 millis");
                  const shell = yield* client2[ORCHESTRATION_V2_WS_METHODS.getThreadShell]({
                    threadId,
                  });
                  if (shell?.status === "running") runId = shell.activeRunId;
                }
                if (runId === null) continue;
                yield* Effect.sleep(`${COMMANDS_EVERY_MS} millis`);
                yield* command(
                  {
                    type: "run.interrupt",
                    commandId: CommandId.make(`load-stop-${NodeCrypto.randomUUID()}`),
                    threadId,
                    runId,
                  },
                  stopTimes,
                );
                yield* Effect.sleep(`${COMMANDS_EVERY_MS} millis`);
              }
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => console.error(`[load] control chat ${chat}`, cause)),
              ),
            );
          if (COMMANDS_EVERY_MS > 0) {
            for (let chat = 0; chat < CONTROL_CHATS; chat += 1)
              yield* Effect.forkScoped(commandLoop(chat));
          }

          // Halfway through steady state, test user action (message.dispatch) and Stop (run.interrupt) latency
          yield* Effect.sleep(`${Math.floor(steadyDurationMs / 2)} millis`);

          if (COMMANDS_EVERY_MS === 0) {
            const dispatchT0 = performance.now();
            yield* client2[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(
                `load-control-dispatch-${runIndex}-${NodeCrypto.randomUUID()}`,
              ),
              threadId: CONTROL_THREAD_ID,
              messageId: MessageId.make(`load-control-msg-${runIndex}-${NodeCrypto.randomUUID()}`),
              text: `Control turn durationMs=20000 intervalMs=150 agent=999`,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            controlDispatchMs = performance.now() - dispatchT0;

            yield* Effect.sleep("800 millis");
            const controlShell = yield* client2[ORCHESTRATION_V2_WS_METHODS.getThreadShell]({
              threadId: CONTROL_THREAD_ID,
            });
            if (controlShell?.activeRunId) {
              const stopT0 = performance.now();
              yield* client2[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                type: "run.interrupt",
                commandId: CommandId.make(
                  `load-control-stop-${runIndex}-${NodeCrypto.randomUUID()}`,
                ),
                threadId: CONTROL_THREAD_ID,
                runId: controlShell.activeRunId,
                holdQueue: true,
              });
              controlStopMs = performance.now() - stopT0;
            }
          }

          const remainingMs = Math.max(1_000, steadyStartTs + steadyDurationMs - Date.now());
          yield* Effect.sleep(`${remainingMs} millis`);

          probing = false;
          steadyEndTs = Date.now();
          seqAfterSteady = readMaxSequence();
          yield* Fiber.await(httpFiber);

          yield* Effect.forEach(
            [fShell1, fShell2, fThread1a, fThread1b, fThread2a, fThread2b],
            (f) => Fiber.interrupt(f),
            { discard: true },
          );
        }

        // Stash verification results on outer scope via closure
        if (soakVerification) {
          (globalThis as Record<string, unknown>).__lastSoakVerification = soakVerification;
          (globalThis as Record<string, unknown>).__lastSoakLimits = soakLimits;
        }
      }).pipe(Effect.scoped),
    );

    // Give final probe tick a moment to flush
    await new Promise((r) => setTimeout(r, 1100));

    const rawLines = NodeFS.existsSync(probePath)
      ? NodeFS.readFileSync(probePath, "utf8").trim().split("\n").filter(Boolean)
      : [];
    const allProbes: ProbeRecord[] = rawLines
      .map((line) => JSON.parse(line) as ProbeRecord)
      .filter((p) => p.pid === undefined || p.pid === server.pid);
    const steadyProbes = allProbes.filter(
      (p) => p.ts >= steadyStartTs && p.ts <= steadyEndTs + 500,
    );
    const probes = steadyProbes.length > 0 ? steadyProbes : allProbes;

    const steadySec = Math.max(1, (steadyEndTs - steadyStartTs) / 1000);
    const totalCommits = probes.reduce((acc, p) => acc + p.commits, 0);
    const totalStatements = probes.reduce((acc, p) => acc + p.statements, 0);
    const totalSqliteMs = probes.reduce((acc, p) => acc + p.sqliteWallMs, 0);
    const totalUserCpuMs = probes.reduce((acc, p) => acc + p.userCpuMs, 0);
    const totalSpawns = probes.reduce((acc, p) => acc + (p.spawns ?? 0), 0);
    const countSpawnCommands = (records: ReadonlyArray<ProbeRecord>) => {
      const counts: Record<string, number> = {};
      for (const p of records) {
        for (const [cmd, count] of Object.entries(p.spawnCommands ?? {})) {
          counts[cmd] = (counts[cmd] ?? 0) + count;
        }
      }
      return counts;
    };
    const probeSec = Math.max(1, probes.length);
    const eventsPersisted = Math.max(0, seqAfterSteady - seqBeforeSteady);
    const statementTotals = new Map<string, { count: number; ms: number; maxMs: number }>();
    for (const { topSql } of probes) {
      for (const { sql, count, ms, maxMs } of topSql ?? []) {
        const total = statementTotals.get(sql) ?? { count: 0, ms: 0, maxMs: 0 };
        total.count += count;
        total.ms += ms;
        total.maxMs = Math.max(total.maxMs, maxMs);
        statementTotals.set(sql, total);
      }
    }
    const steadyStatements = [...statementTotals]
      .sort((a, b) => b[1].ms - a[1].ms)
      .map(([sql, { count, ms, maxMs }]): StatementCost => ({
        sql,
        perSec: Number((count / probeSec).toFixed(1)),
        perEvent: Number((count / Math.max(1, eventsPersisted)).toFixed(3)),
        avgUs: Number(((ms * 1000) / count).toFixed(1)),
        maxMs,
        mainThreadPct: Number(((ms / (probeSec * 1000)) * 100).toFixed(2)),
      }));

    const summary: RunSummary = {
      run: runIndex,
      steadyStateSec: Number(steadySec.toFixed(1)),
      eluMean: Number(
        (probes.reduce((acc, p) => acc + p.elu, 0) / Math.max(1, probes.length)).toFixed(3),
      ),
      eluP95: Number(
        percentile(
          probes.map((p) => p.elu),
          0.95,
        ).toFixed(3),
      ),
      eluMax: Number(Math.max(0, ...probes.map((p) => p.elu)).toFixed(3)),
      delayP95Ms: Number(
        percentile(
          probes.map((p) => p.delayP95Ms),
          0.95,
        ).toFixed(2),
      ),
      delayMaxMs: Number(Math.max(0, ...probes.map((p) => p.delayMaxMs)).toFixed(2)),
      mainCpuPct: Number(
        (
          probes.reduce((acc, p) => acc + (p.mainCpuMs ?? 0), 0) /
          (Math.max(1, probes.length) * 10)
        ).toFixed(1),
      ),
      userCpuPct: Number(((totalUserCpuMs / (probeSec * 1000)) * 100).toFixed(1)),
      rssMaxMb: Number(Math.max(0, ...probes.map((p) => p.rssMb)).toFixed(1)),
      httpCount: httpLatencies.length,
      httpP50Ms: Number(percentile(httpLatencies, 0.5).toFixed(2)),
      httpP95Ms: Number(percentile(httpLatencies, 0.95).toFixed(2)),
      httpMaxMs: Number(Math.max(0, ...httpLatencies).toFixed(2)),
      controlDispatchMs: Number(controlDispatchMs.toFixed(2)),
      controlStopMs: Number(controlStopMs.toFixed(2)),
      ...(COMMANDS_EVERY_MS === 0
        ? {}
        : { sends: timesOf(sendTimes), stops: timesOf(stopTimes), sendTimes, stopTimes }),
      eventDeliveryCount: eventDeliveryLatencies.length,
      eventDeliveryP50Ms: Number(percentile(eventDeliveryLatencies, 0.5).toFixed(1)),
      eventDeliveryP95Ms: Number(percentile(eventDeliveryLatencies, 0.95).toFixed(1)),
      eventDeliveryMaxMs: Number(Math.max(0, ...eventDeliveryLatencies).toFixed(1)),
      shellFramesClient1,
      shellFramesClient2,
      threadFramesClient1,
      threadFramesClient2,
      commitsPerSec: Number((totalCommits / probeSec).toFixed(1)),
      statementsPerSec: Number((totalStatements / probeSec).toFixed(1)),
      sqliteMainThreadPct: Number(((totalSqliteMs / (probeSec * 1000)) * 100).toFixed(1)),
      commitP95Ms: Number(
        percentile(
          probes.map((p) => p.commitP95Ms),
          0.95,
        ).toFixed(2),
      ),
      commitMaxMs: Number(Math.max(0, ...probes.map((p) => p.commitMaxMs)).toFixed(2)),
      eventsPersisted,
      eventsPerSec: Number((eventsPersisted / steadySec).toFixed(1)),
      walMaxMb: Number(Math.max(0, ...probes.map((p) => p.walMb)).toFixed(2)),
      spawnsPerSec: Number((totalSpawns / probeSec).toFixed(2)),
      nativeSpawnsTotal: allProbes.reduce((acc, p) => acc + (p.nativeSpawns ?? 0), 0),
      spawnsTotal: allProbes.reduce((acc, p) => acc + (p.spawns ?? 0), 0),
      spawnBlockedMsTotal: Number(
        allProbes.reduce((acc, p) => acc + (p.spawnBlockedMs ?? 0), 0).toFixed(1),
      ),
      spawnBlockedMaxMs: Math.max(0, ...allProbes.map((p) => p.spawnBlockedMaxMs ?? 0)),
      steadySpawnCommands: countSpawnCommands(probes),
      allSpawnCommands: countSpawnCommands(allProbes),
      orderingErrors,
      steadyStatements,
    };

    if (IS_SOAK) {
      const verification = (globalThis as Record<string, unknown>)
        .__lastSoakVerification as SoakVerification;
      delete (globalThis as Record<string, unknown>).__lastSoakVerification;
      delete (globalThis as Record<string, unknown>).__lastSoakLimits;

      const baseHeap = baselineGc?.heapUsedMb ?? 0;
      const idleHeap = endIdleGc?.heapUsedMb ?? 0;
      const heapGrowthMb = Number((idleHeap - baseHeap).toFixed(1));
      const baseFds = baselineGc?.openFds ?? 0;
      const idleFds = endIdleGc?.openFds ?? 0;
      const fdGrowth = idleFds - baseFds;
      const baseHandles = baselineGc?.activeHandles ?? 0;
      const idleHandles = endIdleGc?.activeHandles ?? 0;
      const handleGrowth = idleHandles - baseHandles;
      const baseChildren = minutes[0]?.childProcs ?? 0;
      const idleChildren = minutes.at(-1)?.childProcs ?? 0;
      const childGrowth = idleChildren - baseChildren;

      const limits: Array<LimitResult> = [
        {
          name: "ordering_errors",
          actual: String(orderingErrors),
          limit: "== 0",
          pass: orderingErrors === 0,
        },
        {
          name: "lost_events",
          actual: String(verification.lostEvents),
          limit: "== 0",
          pass: verification.lostEvents === 0,
        },
        {
          name: "incomplete_or_ooo_texts",
          actual: String(verification.incompleteOrOutOfOrderTexts),
          limit: "== 0",
          pass: verification.incompleteOrOutOfOrderTexts === 0,
        },
        {
          name: "projection_same_ms_reorders",
          actual: String(verification.sameMsMessageReorders),
          limit: "== 0",
          pass: verification.sameMsMessageReorders === 0,
        },
        {
          name: "stuck_runs",
          actual: String(verification.stuckRuns),
          limit: "== 0",
          pass: verification.stuckRuns === 0,
        },
        {
          name: "stuck_requests",
          actual: String(verification.stuckRequests),
          limit: "== 0",
          pass: verification.stuckRequests === 0,
        },
        {
          name: "database_is_locked",
          actual: String(verification.databaseIsLockedCount),
          limit: "== 0",
          pass: verification.databaseIsLockedCount === 0,
        },
        {
          name: "unhandled_errors",
          actual: String(verification.unhandledErrors),
          limit: "== 0",
          pass: verification.unhandledErrors === 0,
        },
        {
          name: "elu_mean",
          actual: String(summary.eluMean),
          limit: "<= 0.85",
          pass: summary.eluMean <= 0.85,
        },
        {
          name: "delay_p95_ms",
          actual: String(summary.delayP95Ms),
          limit: "<= 100",
          pass: summary.delayP95Ms <= 100,
        },
        {
          name: "http_p95_ms",
          actual: String(summary.httpP95Ms),
          limit: "<= 250",
          pass: summary.httpP95Ms <= 250,
        },
        {
          name: "delivery_p95_ms",
          actual: String(summary.eventDeliveryP95Ms),
          limit: "<= 1000",
          pass: summary.eventDeliveryP95Ms <= 1000,
        },
        {
          name: "wal_max_mb",
          actual: String(summary.walMaxMb),
          limit: "<= 256",
          pass: summary.walMaxMb <= 256,
        },
        {
          name: "idle_heap_growth_mb",
          actual: `${heapGrowthMb} (${baseHeap} -> ${idleHeap})`,
          limit: "<= 100",
          pass: heapGrowthMb <= 100,
        },
        {
          name: "idle_fd_growth",
          actual: `${fdGrowth} (${baseFds} -> ${idleFds})`,
          limit: "<= 20",
          pass: fdGrowth <= 20,
        },
        {
          name: "idle_handle_growth",
          actual: `${handleGrowth} (${baseHandles} -> ${idleHandles})`,
          limit: "<= 30",
          pass: handleGrowth <= 30,
        },
        {
          name: "idle_child_proc_growth",
          actual: `${childGrowth} (${baseChildren} -> ${idleChildren})`,
          limit: "<= 5",
          pass: childGrowth <= 5,
        },
      ];

      summary.soak = {
        minutes,
        baseline: baselineGc,
        endIdle: endIdleGc,
        snapshots,
        counters: soakCounters,
        verification,
        limits,
        allLimitsPass: limits.every((l) => l.pass),
        serverLogPath,
        runDir,
      };

      console.log(
        `\n[soak] Limits (${limits.filter((l) => l.pass).length}/${limits.length} PASS):`,
      );
      for (const l of limits) {
        console.log(
          `  ${l.pass ? "PASS" : "FAIL"}  ${l.name.padEnd(26)} actual=${l.actual}  limit=${l.limit}`,
        );
      }
    }

    return summary;
  } finally {
    await cleanup();
  }
}

/** The start and restart timelines, on the same server and database as the streaming load. */
async function runTimelineMode(mode: "start" | "restart", templateDir: string) {
  const profileOutPath = cli["profile-out"];
  const booted = await bootServer(1, templateDir, profileOutPath, true);
  const context = {
    dbPath: booted.dbPath,
    tracePath: NodePath.join(booted.baseDir, "userdata/logs/server.trace.ndjson"),
    agentLogPath: agentLogPathFor(booted.runDir),
    projectId: PROJECT_ID,
    instanceId: INSTANCE_ID,
    model: MODEL,
  };
  const chats = Array.from({ length: SUBAGENT_COUNT }, (_, index) => subagentId(index));
  const withClient = async <A>(use: (client: LoadClient) => Promise<A>) => {
    const ticket = await booted.makeWsTicket();
    return await Effect.runPromise(
      Effect.gen(function* () {
        const layer = yield* Layer.build(booted.makeProtocol(ticket));
        const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(layer));
        return yield* Effect.promise(() => use(client));
      }).pipe(Effect.scoped),
    );
  };
  try {
    if (mode === "start") {
      return await withClient((client) =>
        runStartTimeline(
          { ...context, client },
          {
            storm: SUBAGENT_COUNT,
            isolation: cli.isolation === "worktree" ? "worktree" : "shared",
            singles: 5,
            busy: chats.slice(0, Number(cli.busy)),
            controlThreadId: CONTROL_THREAD_ID,
            leadThreadId: LEAD_THREAD_ID,
            intervalMs: INTERVAL_MS,
            onStormStart: () => {
              if (profileOutPath) NodeFS.writeFileSync(booted.profileTriggerPath, "1");
            },
          },
        ),
      );
    }
    const options = {
      chats,
      intervalMs: INTERVAL_MS,
      signal: cli.signal === "SIGKILL" ? ("SIGKILL" as const) : ("SIGTERM" as const),
      stop: booted.stopServer,
      start: () => {
        if (profileOutPath) NodeFS.writeFileSync(booted.profileTriggerPath, "1");
        return booted.restartServer();
      },
      origin: booted.origin,
      connect: () => withClient((client) => Effect.runPromise(firstShellFrame(client))),
    };
    await withClient((client) => startRunningChats({ ...context, client }, options));
    return await restartUnderLoad(context, options);
  } finally {
    await booted.cleanup();
  }
}

/** `--kills` times: agents at work, SIGKILL, and a look at what clients heard and what is stored. */
async function runCrashMode(templateDir: string) {
  const booted = await bootServer(1, templateDir, undefined);
  try {
    return await crashUnderLoad({
      dbPath: booted.dbPath,
      checkDir: cli["check-dir"] ?? NodePath.dirname(booted.dbPath),
      chats: Array.from({ length: SUBAGENT_COUNT }, (_, index) => subagentId(index)),
      watched: WATCHED_CHATS,
      controls: Array.from({ length: CONTROL_CHATS }, (_, index) => controlChatId(index)),
      intervalMs: INTERVAL_MS,
      kills: Math.max(1, Number(cli.kills)),
      withinMs: DURATION_MS,
      connect: async (scope) => {
        const ticket = await booted.makeWsTicket();
        return await Effect.runPromise(
          Layer.build(booted.makeProtocol(ticket)).pipe(
            Effect.flatMap((layer) => RpcClient.make(WsRpcGroup).pipe(Effect.provide(layer))),
            Effect.provideService(Scope.Scope, scope),
          ),
        );
      },
      stop: booted.stopServer,
      start: async () => {
        booted.restartServer();
        for (let tries = 0; tries < 400; tries += 1) {
          const ok = await fetch(`${booted.origin}/api/auth/session`).then(
            (response) => response.status < 500,
            () => false,
          );
          if (ok) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error(
          `No answer after a kill:\n${NodeFS.readFileSync(booted.serverLogPath, "utf8").slice(-2000)}`,
        );
      },
    });
  } finally {
    await booted.cleanup();
  }
}

const templateDir =
  cli["template-dir"] ??
  NodePath.join(
    NodeOS.tmpdir(),
    `sshcode-stream-load-template-${TARGET_DB_MB}mb-${SUBAGENT_COUNT}sub`,
  );
await seedTemplate(templateDir);

if (cli.mode === "crash") {
  const crashes = await runCrashMode(templateDir);
  console.log(`[crash] ${JSON.stringify({ ...crashes, results: undefined })}`);
  if (cli.out) NodeFS.writeFileSync(cli.out, JSON.stringify(crashes, null, 2));
  process.exit(crashes.problems + crashes.outOfOrder > 0 ? 1 : 0);
}

if (cli.mode === "start" || cli.mode === "restart") {
  const timelines = [];
  for (let i = 1; i <= RUNS; i += 1) timelines.push(await runTimelineMode(cli.mode, templateDir));
  if (cli.out)
    NodeFS.writeFileSync(cli.out, JSON.stringify({ mode: cli.mode, timelines }, null, 2));
  process.exit(0);
}

const results: RunSummary[] = [];
for (let i = 1; i <= RUNS; i += 1) {
  const prof = i === 1 && cli["profile-out"] ? cli["profile-out"] : undefined;
  const summary = await runSingle(i, templateDir, prof);
  results.push(summary);
  // The statement table is long; it goes to --out only.
  console.log(
    `[load] Run ${i} summary:\n${JSON.stringify({ ...summary, steadyStatements: undefined, sendTimes: undefined, stopTimes: undefined }, null, 2)}`,
  );
}

const medianOf = (pick: (r: RunSummary) => number) =>
  Number(percentile(results.map(pick), 0.5).toFixed(3));

const aggregate = {
  config: {
    runs: RUNS,
    subagents: SUBAGENT_COUNT,
    durationMs: DURATION_MS,
    intervalMs: INTERVAL_MS,
    targetDbMb: TARGET_DB_MB,
  },
  median: {
    eluMean: medianOf((r) => r.eluMean),
    eluP95: medianOf((r) => r.eluP95),
    delayP95Ms: medianOf((r) => r.delayP95Ms),
    delayMaxMs: medianOf((r) => r.delayMaxMs),
    userCpuPct: medianOf((r) => r.userCpuPct),
    httpP50Ms: medianOf((r) => r.httpP50Ms),
    httpP95Ms: medianOf((r) => r.httpP95Ms),
    httpMaxMs: medianOf((r) => r.httpMaxMs),
    controlDispatchMs: medianOf((r) => r.controlDispatchMs),
    controlStopMs: medianOf((r) => r.controlStopMs),
    mainCpuPct: medianOf((r) => r.mainCpuPct),
    ...(COMMANDS_EVERY_MS === 0
      ? {}
      : {
          sends: timesOf(results.flatMap((r) => r.sendTimes ?? [])),
          stops: timesOf(results.flatMap((r) => r.stopTimes ?? [])),
        }),
    eventDeliveryP50Ms: medianOf((r) => r.eventDeliveryP50Ms),
    eventDeliveryP95Ms: medianOf((r) => r.eventDeliveryP95Ms),
    eventDeliveryMaxMs: medianOf((r) => r.eventDeliveryMaxMs),
    commitsPerSec: medianOf((r) => r.commitsPerSec),
    statementsPerSec: medianOf((r) => r.statementsPerSec),
    sqliteMainThreadPct: medianOf((r) => r.sqliteMainThreadPct),
    commitP95Ms: medianOf((r) => r.commitP95Ms),
    commitMaxMs: medianOf((r) => r.commitMaxMs),
    eventsPerSec: medianOf((r) => r.eventsPerSec),
    walMaxMb: medianOf((r) => r.walMaxMb),
    spawnsPerSec: medianOf((r) => r.spawnsPerSec),
    nativeSpawnsTotal: medianOf((r) => r.nativeSpawnsTotal),
    spawnsTotal: medianOf((r) => r.spawnsTotal),
    spawnBlockedMsTotal: medianOf((r) => r.spawnBlockedMsTotal),
    spawnBlockedMaxMs: medianOf((r) => r.spawnBlockedMaxMs),
    orderingErrors: results.reduce((acc, r) => acc + r.orderingErrors, 0),
  },
  runs: results,
};

console.log(`\n[load] Aggregate (${RUNS} runs):\n${JSON.stringify(aggregate, null, 2)}`);
if (cli.out) {
  NodeFS.writeFileSync(cli.out, JSON.stringify(aggregate, null, 2));
}
