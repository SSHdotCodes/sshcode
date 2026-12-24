// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalDateInEffect:off globalConsoleInEffect:off globalFetchInEffect:off globalFetch:off globalTimers:off preferSchemaOverJson:off - What each connected client costs the server while 60 subagents stream.
//
// Usage:
//   node scripts/performance/live-list-clients-load.ts [--runs 3] [--subagents 60] [--duration-ms 35000]
//     [--interval-ms 100] [--db-mb 200] [--template-dir /tmp/sshcode-load-template]
//     [--profile-out /tmp/load.cpuprofile] [--out /tmp/result.json]
//
// What each connected client costs the server (`--clients`):
//   node scripts/performance/live-list-clients-load.ts --clients 4 --duration-ms 52000
//     [--client-kinds desktop,browser,phone,slow-phone] [--same-chat]
//   Windows with every client connected alternate with windows without any, in one run, so the
//   difference is what the clients cost. Then chats and the list are opened while all of it runs.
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
  ThreadId,
  WsRpcGroup,
} from "../../packages/contracts/src/index.ts";
import { type LoadClient } from "./start-timeline.ts";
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
    clients: { type: "string", default: "0" },
    "client-kinds": { type: "string", default: "desktop,browser,phone,slow-phone" },
    "same-chat": { type: "boolean", default: false },
  },
});

const RUNS = Math.max(1, Number(cli.runs));
const SUBAGENT_COUNT = Math.max(1, Number(cli.subagents));
const DURATION_MS = Math.max(5_000, Number(cli["duration-ms"]));
const INTERVAL_MS = Math.max(20, Number(cli["interval-ms"]));
const TARGET_DB_MB = Math.max(10, Number(cli["db-mb"]));

const CLIENT_COUNT = Math.max(0, Number(cli.clients));
const CLIENT_KINDS = cli["client-kinds"].split(",");

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");
const SERVER_DIR = NodePath.join(REPO_ROOT, "apps/server");
const AGENT_SCRIPT = NodePath.join(import.meta.dirname, "streaming-acp-agent.mjs");
const CLIENT_SCRIPT = NodePath.join(import.meta.dirname, "subagent-stream-client.mjs");
const PROBE_SCRIPT = NodePath.join(import.meta.dirname, "server-load-probe.mjs");

const PROJECT_ID = ProjectId.make("load-project-0");
const LEAD_THREAD_ID = ThreadId.make("load-lead-chat");
const CONTROL_THREAD_ID = ThreadId.make("load-control-chat");
const INSTANCE_ID = ProviderInstanceId.make("acpRegistry_load");
const MODEL = "load-fast";

const subagentId = (index: number) => ThreadId.make(`load-subagent-${index}`);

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

function writeSettings(userdataDir: string) {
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
              commandArgs: [AGENT_SCRIPT],
            },
          },
        },
      },
      null,
      2,
    ),
  );
}

/** Seeds a realistic synthetic large database with 1 lead chat, N subagents, 1 control chat, and large history. */
async function seedTemplate(templateDir: string) {
  const marker = NodePath.join(templateDir, "template.json");
  const expectedMeta = { subagents: SUBAGENT_COUNT, targetDbMb: TARGET_DB_MB };
  if (NodeFS.existsSync(marker)) {
    try {
      const existing = JSON.parse(NodeFS.readFileSync(marker, "utf8"));
      if (
        existing.subagents === expectedMeta.subagents &&
        existing.targetDbMb === expectedMeta.targetDbMb &&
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
  NodeFS.mkdirSync(NodePath.join(workspaceRoot, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(workspaceRoot, "src/index.ts"), "export const ok = true;\n");
  NodeChildProcess.execFileSync("git", ["init", "-q", workspaceRoot]);
  NodeChildProcess.execFileSync("git", ["-C", workspaceRoot, "config", "user.email", "load@test"]);
  NodeChildProcess.execFileSync("git", ["-C", workspaceRoot, "config", "user.name", "Load Test"]);
  NodeChildProcess.execFileSync("git", ["-C", workspaceRoot, "add", "."]);
  NodeChildProcess.execFileSync("git", ["-C", workspaceRoot, "commit", "-q", "-m", "init"]);

  const dbPath = NodePath.join(templateDir, "statev2.sqlite");
  const now = Date.now();
  const at = (ms: number) => DateTime.makeUnsafe(ms);

  const makeThreadEvent = (input: {
    id: ThreadId;
    title: string;
    createdAt: number;
    parent?: { id: ThreadId; root: ThreadId };
    settled?: boolean;
  }): OrchestrationV2DomainEvent => {
    const payload: OrchestrationV2AppThread = {
      id: input.id,
      projectId: PROJECT_ID,
      title: input.title,
      providerInstanceId: INSTANCE_ID,
      modelSelection: { instanceId: INSTANCE_ID, model: MODEL },
      runtimeMode: "full-access",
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
  mainCpuMs: number;
  rssMb: number;
  heapUsedMb: number;
  externalMb: number;
  commits: number;
  rollbacks: number;
  statements: number;
  sqliteWallMs: number;
  commitWallMs: number;
  commitP50Ms: number;
  commitP95Ms: number;
  commitMaxMs: number;
  walMb: number;
  spawns?: number;
  spawnCommands?: Record<string, number>;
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
  steadySpawnCommands: Record<string, number>;
  orderingErrors: number;
  clients?: ClientsSummary;
}

interface ClientReport {
  readonly kind: string;
  readonly seconds: number;
  readonly wireBytes: number;
  readonly jsonBytes: number;
  readonly messages: number;
  readonly list: LaneReport;
  readonly chat: LaneReport;
  readonly orderingErrors: number;
  readonly ended: string | null;
}

interface LaneReport {
  readonly chunks: number;
  readonly items: number;
  readonly bytes: number;
  readonly snapshots: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  readonly changes?: Record<string, number>;
}

/** One client in its own process; see subagent-stream-client.mjs. */
async function startLoadClient(input: { url: string; kind: string; threadId: string }) {
  const child = NodeChildProcess.fork(
    CLIENT_SCRIPT,
    [
      JSON.stringify({
        ...input,
        listMethod: ORCHESTRATION_V2_WS_METHODS.subscribeShell,
        chatMethod: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
      }),
    ],
    { stdio: ["ignore", "inherit", "inherit", "ipc"] },
  );
  const next = (type: string) =>
    new Promise<unknown>((resolve, reject) => {
      const onMessage = (message: unknown) => {
        if ((message as { type?: string }).type !== type) return;
        child.off("exit", onExit);
        child.off("message", onMessage);
        resolve(message);
      };
      const onExit = () => reject(new Error(`Load client ${input.kind} exited`));
      child.on("message", onMessage);
      child.once("exit", onExit);
    });
  await next("ready");
  return {
    kind: input.kind,
    reset: () => void child.send("reset"),
    report: () => {
      const answer = next("report");
      child.send("report");
      return answer as Promise<ClientReport>;
    },
    stop: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.send("stop");
      }),
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Opens one subscription on an already open socket, and times its first answer. */
const openTimes = (values: ReadonlyArray<number>) => ({
  count: values.length,
  p50Ms: Number(percentile(values, 0.5).toFixed(1)),
  p95Ms: Number(percentile(values, 0.95).toFixed(1)),
  maxMs: Number(Math.max(...values).toFixed(1)),
});

async function timeOpens(
  url: string,
  requests: ReadonlyArray<{
    readonly name: string;
    readonly tag: string;
    readonly payload: object;
  }>,
  gapMs: number,
) {
  const socket = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("Could not connect")), { once: true });
  });
  const timings = new Map<string, number[]>();
  let id = 0;
  for (const request of requests) {
    const requestId = String((id += 1));
    const startedAt = performance.now();
    await new Promise<void>((resolve, reject) => {
      const onMessage = (event: MessageEvent) => {
        const elapsed = performance.now() - startedAt;
        const message = JSON.parse(String(event.data)) as { _tag: string; requestId?: string };
        if (message.requestId !== requestId || message._tag !== "Chunk") return;
        socket.removeEventListener("message", onMessage);
        timings.set(request.name, [...(timings.get(request.name) ?? []), elapsed]);
        resolve();
      };
      socket.addEventListener("message", onMessage);
      socket.addEventListener("close", () => reject(new Error("Socket closed")), { once: true });
      socket.send(
        JSON.stringify({
          _tag: "Request",
          id: requestId,
          tag: request.tag,
          payload: request.payload,
          headers: [],
        }),
      );
    });
    socket.send(JSON.stringify({ _tag: "Interrupt", requestId }));
    await sleep(gapMs);
  }
  socket.close();
  return Object.fromEntries(
    [...timings].map(([name, values]) => [name, openTimes(values)] as const),
  );
}

/** What the clients cost: windows with all of them, between windows with none. */
async function measureClients(input: {
  readonly socketUrl: () => Promise<string>;
  /** The list the way the apps open it; over the socket is what they fall back to. */
  readonly loadHttpList: () => Promise<void>;
  readonly probePath: string;
  readonly serverPid: number;
  readonly startProfile: (window: "on" | "off") => void;
}) {
  const SETTLE_MS = 2_000;
  const ROUNDS = 2;
  // Off, on, off, on ... off, then the opens with the clients connected.
  const windowMs = Math.max(4_000, (DURATION_MS - 18_000) / (ROUNDS * 2 + 1) - SETTLE_MS);
  const chatOf = (index: number) => subagentId((cli["same-chat"] ? 0 : index) % SUBAGENT_COUNT);
  const connect = () =>
    Promise.all(
      Array.from({ length: CLIENT_COUNT }, async (_, index) =>
        startLoadClient({
          url: await input.socketUrl(),
          kind: CLIENT_KINDS[index % CLIENT_KINDS.length]!,
          threadId: chatOf(index),
        }),
      ),
    );
  const probesBetween = (from: number, to: number) =>
    NodeFS.readFileSync(input.probePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as ProbeRecord)
      // A sample covers the second before it.
      .filter((p) => p.pid === input.serverPid && p.ts >= from + 1_000 && p.ts <= to + 100);
  const usage = (windows: ReadonlyArray<{ from: number; to: number }>) => {
    const probes = windows.flatMap(({ from, to }) => probesBetween(from, to));
    const wallMs = probes.reduce((sum, p) => sum + p.activeMs + p.idleMs, 0);
    const percent = (pick: (p: ProbeRecord) => number) =>
      Number(((probes.reduce((sum, p) => sum + pick(p), 0) / wallMs) * 100).toFixed(2));
    return {
      samples: probes.length,
      cpuPct: percent((p) => p.userCpuMs + p.sysCpuMs),
      mainCpuPct: percent((p) => p.mainCpuMs),
      loopBusyPct: percent((p) => p.activeMs),
      delayP95Ms: percentile(
        probes.map((p) => p.delayP95Ms),
        0.95,
      ),
      rssMaxMb: Math.max(...probes.map((p) => p.rssMb)),
      heapMaxMb: Math.max(...probes.map((p) => p.heapUsedMb)),
      externalMaxMb: Math.max(...probes.map((p) => p.externalMb)),
    };
  };

  const off: Array<{ from: number; to: number }> = [];
  const on: Array<{ from: number; to: number }> = [];
  const reports: ClientReport[][] = [];
  const runOff = async () => {
    await sleep(SETTLE_MS);
    if (on.length === 1) input.startProfile("off");
    const from = Date.now();
    await sleep(windowMs);
    off.push({ from, to: Date.now() });
  };
  for (let round = 0; round < ROUNDS; round += 1) {
    await runOff();
    const clients = await connect();
    await sleep(SETTLE_MS);
    for (const client of clients) client.reset();
    if (round === 0) input.startProfile("on");
    const from = Date.now();
    await sleep(windowMs);
    on.push({ from, to: Date.now() });
    reports.push(await Promise.all(clients.map((client) => client.report())));
    await Promise.all(clients.map((client) => client.stop()));
  }
  await runOff();

  const clients = await connect();
  await sleep(SETTLE_MS);
  const chatPayload = (threadId: ThreadId) => ({
    threadId,
    requestCompletionMarker: true,
    acceptBoundedSnapshot: true,
    acceptCompactTurnItems: true,
    acceptCompactIds: true,
    acceptDedupedBodies: true,
    acceptTextAppends: true,
  });
  const opens = await timeOpens(
    await input.socketUrl(),
    Array.from({ length: 24 }, (_, index) =>
      index % 3 === 0
        ? {
            name: "list",
            tag: ORCHESTRATION_V2_WS_METHODS.subscribeShell,
            payload: {
              omitIdleSubagents: true,
              omitIdleAppOwnedSubagents: true,
              requestCompletionMarker: true,
            },
          }
        : {
            name: "chat",
            tag: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
            payload: chatPayload(subagentId((index * 7) % SUBAGENT_COUNT)),
          },
    ),
    100,
  );
  const httpLists: number[] = [];
  for (let index = 0; index < 8; index += 1) {
    const startedAt = performance.now();
    await input.loadHttpList();
    httpLists.push(performance.now() - startedAt);
    await sleep(100);
  }
  const lastReports = await Promise.all(clients.map((client) => client.report()));
  await Promise.all(clients.map((client) => client.stop()));

  await sleep(1_100);
  const withClients = usage(on);
  const without = usage(off);
  const perClient = (key: "cpuPct" | "mainCpuPct" | "loopBusyPct") =>
    Number(((withClients[key] - without[key]) / CLIENT_COUNT).toFixed(2));
  const lane = (picked: ReadonlyArray<LaneReport>, seconds: number) => ({
    chunksPerSec: Number((picked.reduce((sum, l) => sum + l.chunks, 0) / seconds).toFixed(1)),
    itemsPerSec: Number((picked.reduce((sum, l) => sum + l.items, 0) / seconds).toFixed(1)),
    jsonKbPerSec: Number((picked.reduce((sum, l) => sum + l.bytes, 0) / seconds / 1024).toFixed(1)),
    snapshots: picked.reduce((sum, l) => sum + l.snapshots, 0),
    p50Ms: percentile(
      picked.map((l) => l.p50Ms),
      0.5,
    ),
    p95Ms: Math.max(...picked.map((l) => l.p95Ms)),
    maxMs: Math.max(...picked.map((l) => l.maxMs)),
  });
  return {
    clients: CLIENT_COUNT,
    windowSec: Number((windowMs / 1000).toFixed(1)),
    perClientPct: {
      cpu: perClient("cpuPct"),
      mainThread: perClient("mainCpuPct"),
      loopBusy: perClient("loopBusyPct"),
    },
    withClients,
    without,
    opens: { ...opens, httpList: openTimes(httpLists) },
    byClient: Array.from({ length: CLIENT_COUNT }, (_, index) => {
      const own = reports.map((round) => round[index]!);
      const seconds = own.reduce((sum, r) => sum + r.seconds, 0);
      return {
        kind: own[0]!.kind,
        wireKbPerSec: Number(
          (own.reduce((sum, r) => sum + r.wireBytes, 0) / seconds / 1024).toFixed(1),
        ),
        jsonKbPerSec: Number(
          (own.reduce((sum, r) => sum + r.jsonBytes, 0) / seconds / 1024).toFixed(1),
        ),
        list: lane(
          own.map((r) => r.list),
          seconds,
        ),
        listChanges: own[0]!.list.changes,
        chat: lane(
          own.map((r) => r.chat),
          seconds,
        ),
        orderingErrors: [...own, lastReports[index]!].reduce((sum, r) => sum + r.orderingErrors, 0),
        ended: [...own, lastReports[index]!].flatMap((r) => (r.ended === null ? [] : [r.ended])),
      };
    }),
  };
}

type ClientsSummary = Awaited<ReturnType<typeof measureClients>>;

async function runSingle(
  runIndex: number,
  templateDir: string,
  profileOutPath: string | undefined,
): Promise<RunSummary> {
  const runDir = NodeFS.mkdtempSync(
    NodePath.join(NodeOS.tmpdir(), `sshcode-load-run-${runIndex}-`),
  );
  const baseDir = NodePath.join(runDir, "base");
  const userdataDir = NodePath.join(baseDir, "userdata");
  const homeDir = NodePath.join(runDir, "home");
  NodeFS.mkdirSync(userdataDir, { recursive: true });
  NodeFS.mkdirSync(homeDir, { recursive: true });

  const dbPath = NodePath.join(userdataDir, "statev2.sqlite");
  NodeFS.copyFileSync(NodePath.join(templateDir, "statev2.sqlite"), dbPath);
  writeSettings(userdataDir);

  const probePath = NodePath.join(runDir, "probe.ndjson");
  const profileTriggerPath = NodePath.join(runDir, "start-profile.flag");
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
    ...(profileOutPath
      ? {
          SSHCODE_LOAD_PROFILE_PATH: profileOutPath,
          SSHCODE_LOAD_PROFILE_TRIGGER_PATH: profileTriggerPath,
          SSHCODE_LOAD_PROFILE_DURATION_MS: CLIENT_COUNT > 0 ? "4500" : "15000",
        }
      : {}),
    NODE_OPTIONS: `--import=${PROBE_SCRIPT}`,
  };

  const serverLogPath = NodePath.join(runDir, "server.log");
  const serverLogFd = NodeFS.openSync(serverLogPath, "w");
  const server = NodeChildProcess.spawn(
    process.execPath,
    [
      "src/bin.ts",
      "--base-dir",
      baseDir,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--no-browser",
    ],
    { cwd: SERVER_DIR, env, stdio: ["ignore", serverLogFd, serverLogFd] },
  );

  const cleanup = async () => {
    if (server.exitCode === null && !server.killed) {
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
      NodeFS.rmSync(runDir, { recursive: true, force: true });
    }
  };

  try {
    // Wait for server HTTP readiness
    const waitDeadline = Date.now() + 30_000;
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
    let shellFramesClient1 = 0;
    let shellFramesClient2 = 0;
    let threadFramesClient1 = 0;
    let threadFramesClient2 = 0;
    let orderingErrors = 0;
    let controlDispatchMs = 0;
    let controlStopMs = 0;
    let steadyStartTs = 0;
    let steadyEndTs = 0;
    let seqBeforeSteady = 0;
    let seqAfterSteady = 0;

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
        }
      }
    };

    const watchThread = (client: LoadClient, threadId: ThreadId, onFrame: () => void) =>
      Effect.gen(function* () {
        let lastSeq = -1;
        yield* client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({ threadId }).pipe(
          Stream.runForEach((frame) =>
            Effect.sync(() => {
              onFrame();
              if (frame.kind === "event") {
                const seq = frame.sequence;
                if (seq <= lastSeq) orderingErrors += 1;
                lastSeq = seq;
                recordDeliveryFromItem(frame);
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

    /** Launches every streaming subagent in small waves so process spawns complete smoothly. */
    const startSubagents = Effect.fn(function* (client: LoadClient) {
      const promptBody = (i: number) =>
        `Run synthetic streaming workload: durationMs=${DURATION_MS} intervalMs=${INTERVAL_MS} agent=${i} toolEvery=12 thoughtEvery=6 toolOutputBytes=1500`;

      const launchStartedAt = Date.now();
      yield* Effect.forEach(
        Array.from({ length: SUBAGENT_COUNT }, (_, i) => i),
        (i) =>
          client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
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
    });

    let clientsSummary: ClientsSummary | undefined;
    const clientsProgram = Effect.gen(function* () {
      const context = yield* Layer.build(makeProtocol(ticket1));
      const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(context));
      yield* startSubagents(client);
      yield* Effect.sleep("3000 millis");
      steadyStartTs = Date.now();
      seqBeforeSteady = readMaxSequence();
      clientsSummary = yield* Effect.promise(() =>
        measureClients({
          socketUrl: async () => {
            const url = new URL("/ws", origin.replace("http:", "ws:"));
            url.searchParams.set("orchestrationProtocol", String(ORCHESTRATION_PROTOCOL_VERSION));
            url.searchParams.set("wsTicket", await makeWsTicket());
            return url.href;
          },
          loadHttpList: async () => {
            const res = await fetch(`${origin}/api/orchestration/shell?omitIdleSubagents=2`, {
              headers: authHeaders,
            });
            const body = await res.arrayBuffer();
            if (!res.ok) throw new Error(`List over HTTP failed: ${res.status}`);
            if (body.byteLength < 1_000) throw new Error("List over HTTP was empty");
          },
          probePath,
          serverPid: server.pid!,
          startProfile: (window) => {
            if (profileOutPath)
              NodeFS.writeFileSync(
                profileTriggerPath,
                profileOutPath.replace(/(\.cpuprofile)?$/, `.${window}.cpuprofile`),
              );
          },
        }),
      );
      steadyEndTs = Date.now();
      seqAfterSteady = readMaxSequence();
    });

    const defaultProgram = Effect.gen(function* () {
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
        watchThread(client1, subagentId(0), () => {
          threadFramesClient1 += 1;
        }),
      );
      const fThread2a = yield* Effect.forkScoped(
        watchThread(client2, subagentId(1), () => {
          threadFramesClient2 += 1;
        }),
      );
      const fThread2b = yield* Effect.forkScoped(
        watchThread(client2, CONTROL_THREAD_ID, () => {
          threadFramesClient2 += 1;
        }),
      );

      // Give initial snapshots a moment to settle
      yield* Effect.sleep("1500 millis");

      yield* startSubagents(client1);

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

      // Halfway through steady state, test user action (message.dispatch) and Stop (run.interrupt) latency
      yield* Effect.sleep(`${Math.floor(steadyDurationMs / 2)} millis`);

      const dispatchT0 = performance.now();
      yield* client2[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`load-control-dispatch-${runIndex}-${NodeCrypto.randomUUID()}`),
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
          commandId: CommandId.make(`load-control-stop-${runIndex}-${NodeCrypto.randomUUID()}`),
          threadId: CONTROL_THREAD_ID,
          runId: controlShell.activeRunId,
          holdQueue: true,
        });
        controlStopMs = performance.now() - stopT0;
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
    });
    await Effect.runPromise(
      (CLIENT_COUNT > 0 ? clientsProgram : defaultProgram).pipe(Effect.scoped),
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
    const steadySpawnCommands: Record<string, number> = {};
    for (const p of probes) {
      for (const [cmd, count] of Object.entries(p.spawnCommands ?? {})) {
        steadySpawnCommands[cmd] = (steadySpawnCommands[cmd] ?? 0) + count;
      }
    }
    const probeSec = Math.max(1, probes.length);
    const eventsPersisted = Math.max(0, seqAfterSteady - seqBeforeSteady);

    return {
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
      userCpuPct: Number(((totalUserCpuMs / (probeSec * 1000)) * 100).toFixed(1)),
      rssMaxMb: Number(Math.max(0, ...probes.map((p) => p.rssMb)).toFixed(1)),
      httpCount: httpLatencies.length,
      httpP50Ms: Number(percentile(httpLatencies, 0.5).toFixed(2)),
      httpP95Ms: Number(percentile(httpLatencies, 0.95).toFixed(2)),
      httpMaxMs: Number(Math.max(0, ...httpLatencies).toFixed(2)),
      controlDispatchMs: Number(controlDispatchMs.toFixed(2)),
      controlStopMs: Number(controlStopMs.toFixed(2)),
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
      steadySpawnCommands,
      orderingErrors,
      ...(clientsSummary === undefined ? {} : { clients: clientsSummary }),
    };
  } finally {
    await cleanup();
  }
}

const templateDir =
  cli["template-dir"] ??
  NodePath.join(
    NodeOS.tmpdir(),
    `sshcode-stream-load-template-${TARGET_DB_MB}mb-${SUBAGENT_COUNT}sub`,
  );
await seedTemplate(templateDir);

const results: RunSummary[] = [];
for (let i = 1; i <= RUNS; i += 1) {
  const prof = i === 1 && cli["profile-out"] ? cli["profile-out"] : undefined;
  const summary = await runSingle(i, templateDir, prof);
  results.push(summary);
  console.log(`[load] Run ${i} summary:\n${JSON.stringify(summary, null, 2)}`);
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
    orderingErrors: results.reduce((acc, r) => acc + r.orderingErrors, 0),
  },
  runs: results,
};

console.log(`\n[load] Aggregate (${RUNS} runs):\n${JSON.stringify(aggregate, null, 2)}`);
if (cli.out) {
  NodeFS.writeFileSync(cli.out, JSON.stringify(aggregate, null, 2));
}
