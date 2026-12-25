// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalTimers:off preferSchemaOverJson:off - Measures one server thread from outside Effect.
// What one streaming agent costs the server from the line its process writes until the event
// reaches the event store: adapter, ProviderSessionManager, RunExecutionService and
// ProviderEventIngestor, with a sink that only counts. No SQL writes, no WebSocket.
//
// Usage:
//   node --expose-gc scripts/performance/adapter-stream-cost.ts --provider acp|claude|codex
//     [--agents 20] [--steps 400] [--interval-ms 20] [--directive "toolChunkBytes=8192 …"]
//     [--memory] [--profile-out /tmp/x.cpuprofile] [--events-out /tmp/x.json] [--out /tmp/x.json]
//     [--growth-turns 120 [--snapshot-prefix /tmp/x]]
//
// `--memory` measures the heap one running agent holds instead of the CPU. `--growth-turns` runs
// that many turns of `--steps` one after the other in every session and prints what a session
// holds after each quarter: a steady rise is a leak. Compare two builds by
// running them alternately: other work on the machine moves the numbers.
import * as NodeFS from "node:fs";
import * as NodeInspectorPromises from "node:inspector/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeUtil from "node:util";
import * as NodeV8 from "node:v8";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";

import {
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "../../packages/contracts/src/index.ts";
import {
  AcpRegistryAdapterV2Driver,
  type AcpRegistryAdapterV2DriverEnv,
} from "../../packages/provider-acp-registry/src/server/adapter.ts";
import * as AcpRegistrySupport from "../../packages/provider-acp-registry/src/server/AcpRegistrySupport.ts";
import * as IdAllocator from "../../packages/provider-core/src/server/IdAllocator.ts";
import * as McpProviderSessions from "../../packages/provider-core/src/server/McpProviderSessions.ts";
import * as ProviderAdapter from "../../packages/provider-core/src/server/ProviderAdapter.ts";
import * as ProviderEventLoggers from "../../packages/provider-core/src/server/ProviderEventLoggers.ts";
import * as TestProviderHost from "../../packages/provider-testing/src/TestProviderHost.ts";
import * as ServerConfig from "../../apps/server/src/config.ts";
import * as McpSessionRegistryTestkit from "../../apps/server/src/mcp/McpSessionRegistry.testkit.ts";
import * as McpAppModelContext from "../../apps/server/src/mcpApps/McpAppModelContext.ts";
import * as Observability from "../../apps/server/src/observability/Observability.ts";
import * as ClaudeAdapterV2 from "../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as CodexAdapterV2 from "../../apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CheckpointService from "../../apps/server/src/orchestration-v2/CheckpointService.ts";
import * as CommandOutputHub from "../../apps/server/src/orchestration-v2/CommandOutputHub.ts";
import * as EventSink from "../../apps/server/src/orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../../apps/server/src/orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "../../apps/server/src/orchestration-v2/ProviderEventIngestor.ts";
import * as ProviderSessionManager from "../../apps/server/src/orchestration-v2/ProviderSessionManager.ts";
import * as RunExecutionService from "../../apps/server/src/orchestration-v2/RunExecutionService.ts";
import * as ThreadCommandExecutor from "../../apps/server/src/orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../../apps/server/src/persistence/Sqlite.ts";
import * as EventNdjsonLogger from "../../apps/server/src/provider/EventNdjsonLogger.ts";
import * as ResourceAttribution from "../../apps/server/src/resourceTelemetry/ResourceAttribution.ts";
import * as ServerSettings from "../../apps/server/src/serverSettings.ts";
import * as GitVcsDriver from "../../apps/server/src/vcs/GitVcsDriver.ts";

const { values: cli } = NodeUtil.parseArgs({
  options: {
    provider: { type: "string", default: "acp" },
    agents: { type: "string", default: "20" },
    steps: { type: "string", default: "400" },
    "interval-ms": { type: "string", default: "20" },
    "warm-steps": { type: "string", default: "500" },
    directive: { type: "string", default: "" },
    memory: { type: "boolean", default: false },
    "growth-turns": { type: "string", default: "0" },
    "snapshot-prefix": { type: "string" },
    "profile-out": { type: "string" },
    "events-out": { type: "string" },
    out: { type: "string" },
  },
});
const AGENTS = Number(cli.agents);
const STEPS = Number(cli.steps);
const INTERVAL_MS = Number(cli["interval-ms"]);
const GROWTH_TURNS = Number(cli["growth-turns"]);
const agentScript = (name: string) => NodePath.join(import.meta.dirname, name);

// The agents must not see the caller's accounts, and nothing here may write to a real home.
const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "adapter-stream-cost-"));
process.on("exit", () => NodeFS.rmSync(home, { recursive: true, force: true }));
for (const name of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC|CLAUDE|CODEX|OPENAI|T3CODE)/u.test(name)) delete process.env[name];
}
process.env.HOME = home;

const providers = {
  acp: {
    driver: ProviderDriverKind.make("acpRegistry"),
    model: "load-fast",
    config: {
      source: "local",
      commandPath: process.execPath,
      commandArgs: [agentScript("streaming-acp-agent.mjs")],
    },
  },
  claude: {
    driver: ProviderDriverKind.make("claudeAgent"),
    model: "claude-sonnet-4-6",
    config: { binaryPath: agentScript("streaming-claude-cli.mjs") },
  },
  codex: {
    driver: ProviderDriverKind.make("codex"),
    model: "gpt-6-luna",
    config: { binaryPath: agentScript("streaming-codex-app-server.mjs") },
  },
} as const;
const provider = providers[cli.provider as keyof typeof providers];
if (provider === undefined) throw new Error(`Unknown provider ${cli.provider}`);
const instanceId = ProviderInstanceId.make(`${provider.driver}_cost`);

// ---- The counting end of the path -------------------------------------------------------------
const settled = new Map<string, Deferred.Deferred<void>>();
let sequence = 0;
let recording: OrchestrationV2DomainEvent[] | undefined;
const eventCounts = new Map<string, number>();
const store = Effect.fnUntraced(function* (
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
): Effect.fn.Return<ReadonlyArray<OrchestrationV2StoredEvent>> {
  const stored = events.map((event) => ({ sequence: ++sequence, commandId: null, event }));
  recording?.push(...events);
  for (const event of events) {
    eventCounts.set(event.type, (eventCounts.get(event.type) ?? 0) + 1);
    if (event.type !== "run.updated" || event.payload.status === "running") continue;
    if (event.payload.status !== "waiting" && event.payload.status !== "completed")
      yield* Console.error(`run ${event.payload.id} ended as ${event.payload.status}`);
    const done = settled.get(event.payload.id);
    if (done === undefined) continue;
    settled.delete(event.payload.id);
    yield* Deferred.succeed(done, undefined);
  }
  return stored;
});
const committed = (input: { readonly events: ReadonlyArray<OrchestrationV2DomainEvent> }) =>
  Effect.map(store(input.events), (storedEvents) => ({ committed: true, storedEvents }));
const layerSink = Layer.mock(EventSink.EventSinkV2)({
  mayHaveThreadLink: () => Effect.succeed(false),
  write: (input) => store(input.events),
  writeWithEffects: (input) => store(input.events),
  writeIfRunCurrent: committed,
  writeIfProviderThreadOwner: committed,
  writeIfProviderThreadUnchanged: committed,
  writeIfTurnItemUnchanged: committed,
  writeIfSubagentUnchanged: committed,
});

// ---- The real path ----------------------------------------------------------------------------
const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "adapter-stream-cost-" }).pipe(
  Layer.provide(NodeServices.layer),
);
const layerProjections = ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
const layerLoggers = Layer.effect(
  ProviderEventLoggers.ProviderEventLoggers,
  Effect.gen(function* () {
    const { providerEventLogPath } = yield* ServerConfig.ServerConfig;
    const log = yield* EventNdjsonLogger.makeEventNdjsonLogStore(providerEventLogPath);
    yield* Effect.addFinalizer(() => log.close());
    return { native: log.logger("native"), canonical: log.logger("canonical") };
  }),
).pipe(Layer.provide(Layer.merge(layerConfig, NodeServices.layer)));
const layerRegistry = ProviderAdapterRegistry.layerFromDrivers<
  | CodexAdapterV2.CodexAdapterV2DriverEnv
  | ClaudeAdapterV2.ClaudeAdapterV2DriverEnv
  | AcpRegistryAdapterV2DriverEnv
>({
  drivers: [
    CodexAdapterV2.CodexAdapterV2Driver,
    ClaudeAdapterV2.ClaudeAdapterV2Driver,
    AcpRegistryAdapterV2Driver,
  ],
  configMap: { [instanceId]: { driver: provider.driver, enabled: true, config: provider.config } },
}).pipe(
  Layer.provide(
    Layer.mergeAll(
      CodexAdapterV2.layerAppServerClientFactory,
      ClaudeAdapterV2.layerQueryRunner,
      Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
        resolve: (settings, _cwd, environment) =>
          Effect.succeed({
            spawn: { command: settings.commandPath, args: settings.commandArgs, env: environment },
          } as never),
      }),
      TestProviderHost.layer(),
    ),
  ),
  Layer.provide(
    Layer.mergeAll(
      layerConfig,
      layerLoggers,
      IdAllocator.layer,
      McpProviderSessions.layer,
      NodeServices.layer,
    ),
  ),
);
const layerIngestor = ProviderEventIngestor.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerSink,
      IdAllocator.layer,
      layerProjections,
      ThreadCommandExecutor.layer,
      layerConfig,
      Layer.mock(GitVcsDriver.GitVcsDriver)({ resolveBranchName: () => Effect.succeed(null) }),
    ),
  ),
);
const layerSessions = ProviderSessionManager.layerWithOptions({ configureMcp: false }).pipe(
  Layer.provide(
    Layer.mergeAll(
      layerRegistry,
      CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(layerSink, layerProjections))),
      layerSink,
      IdAllocator.layer,
      McpProviderSessions.layer,
      McpSessionRegistryTestkit.layer,
      layerIngestor,
      layerProjections,
      NodeServices.layer,
    ),
  ),
);
const layerRuns = RunExecutionService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      McpAppModelContext.layerEmpty,
      Layer.mock(CheckpointService.CheckpointServiceV2)({ captureBaseline: () => Effect.void }),
      layerSink,
      IdAllocator.layer,
      layerIngestor,
      ServerSettings.layerTest(),
    ),
  ),
);
const layerStack = Layer.mergeAll(layerSessions, layerRuns).pipe(
  Layer.provideMerge(
    Observability.layer.pipe(
      Layer.provide(ResourceAttribution.layer),
      Layer.provide(layerConfig),
      Layer.provide(NodeServices.layer),
    ),
  ),
  Layer.provide(FetchHttpClient.layer),
);

const modelSelection = { instanceId, model: provider.model };
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: home,
});

const openAgent = Effect.fnUntraced(function* (index: number) {
  const threadId = ThreadId.make(`cost-thread-${index}`);
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const session = yield* sessions.open({
    threadId,
    providerSessionId: ProviderSessionId.make(`cost-session-${index}`),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
  return { index, threadId, session, providerThread };
});

const startTurn = Effect.fnUntraced(function* (
  agent: Effect.Success<ReturnType<typeof openAgent>>,
  ordinal: number,
  text: string,
) {
  const runs = yield* RunExecutionService.RunExecutionServiceV2;
  const { threadId, session, providerThread } = agent;
  const now = yield* DateTime.now;
  const suffix = `${agent.index}-${ordinal}`;
  const runId = RunId.make(`cost-run-${suffix}`);
  const attemptId = RunAttemptId.make(`cost-attempt-${suffix}`);
  const rootNodeId = NodeId.make(`cost-node-${suffix}`);
  const checkpointScopeId = CheckpointScopeId.make(`cost-scope-${suffix}`);
  const messageId = MessageId.make(`cost-message-${suffix}`);
  const done = yield* Deferred.make<void>();
  settled.set(runId, done);
  yield* runs.startRootRun({
    commandId: CommandId.make(`cost-command-${suffix}`),
    appThread: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("cost-project"),
      title: "Adapter cost",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThread.id,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    providerSessionId: session.providerSessionId,
    session,
    run: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId: providerThread.id,
      userMessageId: messageId,
      rootNodeId,
      activeAttemptId: attemptId,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
    rootNode: {
      id: rootNodeId,
      threadId,
      runId,
      parentNodeId: null,
      rootNodeId,
      kind: "root_turn",
      status: "running",
      countsForRun: true,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId,
      startedAt: now,
      completedAt: null,
    },
    checkpointScope: {
      id: checkpointScopeId,
      threadId,
      runId,
      nodeId: rootNodeId,
      parentScopeId: null,
      providerThreadId: providerThread.id,
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: home,
      createdAt: now,
    },
    providerThread,
    attempt: {
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId,
      providerInstanceId: instanceId,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      reason: "initial",
      status: "running",
      startedAt: now,
      completedAt: null,
    },
    attemptId,
    providerTurnOrdinal: ordinal,
    nativeThreadHasTurns: ordinal > 1,
    message: { messageId, text, attachments: [], createdBy: "user", creationSource: "web" },
    modelSelection,
    runtimePolicy,
  });
  return done;
});

const heapMb = Effect.promise(async () => {
  if (globalThis.gc === undefined) throw new Error("--memory needs node --expose-gc");
  // Finalizers run between collections; repeat until the size settles.
  for (let pass = 0; pass < 4; pass += 1) {
    globalThis.gc();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return process.memoryUsage().heapUsed / 2 ** 20;
});

const directive = (agent: number, steps: number, intervalMs: number) =>
  `Stream invented work: steps=${steps} intervalMs=${intervalMs} agent=${agent} ${cli.directive}`;

const program = Effect.gen(function* () {
  const heapEmpty = cli.memory ? yield* heapMb : 0;
  const agents = yield* Effect.forEach(
    Array.from({ length: AGENTS }, (_, index) => index),
    openAgent,
    { concurrency: 8 },
  );
  const turn = (ordinal: number, steps: number, intervalMs: number) =>
    Effect.forEach(
      agents,
      (agent) => startTurn(agent, ordinal, directive(agent.index, steps, intervalMs)),
      { concurrency: "unbounded" },
    );
  const finish = (turns: ReadonlyArray<Deferred.Deferred<void>>) =>
    Effect.forEach(turns, (done) => Deferred.await(done), { discard: true });

  // Warms the JIT, so short runs compare the code and not its compilation.
  yield* finish(yield* turn(1, Number(cli["warm-steps"]), 4));
  yield* Effect.sleep("500 millis");
  eventCounts.clear();
  if (GROWTH_TURNS > 0) {
    const quarter = Math.max(1, Math.round(GROWTH_TURNS / 4));
    const started = yield* heapMb;
    for (let ordinal = 1; ordinal <= quarter * 4; ordinal += 1) {
      yield* finish(yield* turn(ordinal + 1, STEPS, INTERVAL_MS));
      if (ordinal % quarter !== 0) continue;
      yield* Effect.sleep("300 millis");
      yield* Console.log(
        `${cli.provider} after ${ordinal} turns: ${((((yield* heapMb) - started) * 1024) / AGENTS).toFixed(0)} KB more per session`,
      );
      const prefix = cli["snapshot-prefix"];
      if (prefix !== undefined && (ordinal === quarter || ordinal === quarter * 4))
        NodeV8.writeHeapSnapshot(
          `${prefix}-${ordinal === quarter ? "first" : "last"}.heapsnapshot`,
        );
    }
    return;
  }
  if (cli["events-out"] !== undefined) recording = [];
  const heapIdle = cli.memory ? yield* heapMb : 0;

  const profiler = new NodeInspectorPromises.Session();
  if (cli["profile-out"] !== undefined) {
    profiler.connect();
    yield* Effect.promise(async () => {
      await profiler.post("Profiler.enable");
      await profiler.post("Profiler.setSamplingInterval", { interval: 200 });
      await profiler.post("Profiler.start");
    });
  }
  const startedAt = performance.now();
  let gcMs = 0;
  const gcWatch = new NodePerfHooks.PerformanceObserver((list) => {
    for (const entry of list.getEntries()) gcMs += entry.duration;
  });
  gcWatch.observe({ entryTypes: ["gc"] });
  const cpu = process.threadCpuUsage();
  const loop = NodePerfHooks.performance.eventLoopUtilization();
  const turns = yield* turn(2, STEPS, INTERVAL_MS);
  let heapRunning = 0;
  if (cli.memory) {
    yield* Effect.sleep(`${Math.round(STEPS * INTERVAL_MS * 0.9)} millis`);
    heapRunning = yield* heapMb;
  }
  yield* finish(turns);
  const spent = process.threadCpuUsage(cpu);
  const busy = NodePerfHooks.performance.eventLoopUtilization(loop);
  const wallMs = performance.now() - startedAt;
  gcWatch.disconnect();
  if (cli["profile-out"] !== undefined) {
    const { profile } = yield* Effect.promise(() => profiler.post("Profiler.stop"));
    NodeFS.writeFileSync(cli["profile-out"], JSON.stringify(profile));
    profiler.disconnect();
  }
  if (cli["events-out"] !== undefined) {
    NodeFS.writeFileSync(cli["events-out"], JSON.stringify(recording));
    recording = undefined;
  }
  const heapDone = cli.memory ? yield* heapMb : 0;

  const steps = AGENTS * STEPS;
  const events = [...eventCounts.values()].reduce((total, count) => total + count, 0);
  const round = (value: number) => Number(value.toFixed(2));
  const result = {
    provider: cli.provider,
    agents: AGENTS,
    steps: STEPS,
    intervalMs: INTERVAL_MS,
    directive: cli.directive,
    wallMs: Math.round(wallMs),
    cpuMs: Math.round((spent.user + spent.system) / 1000),
    cpuUsPerStep: Math.round((spent.user + spent.system) / steps),
    systemUsPerStep: Math.round(spent.system / steps),
    gcUsPerStep: Math.round((gcMs * 1000) / steps),
    loopBusyPct: round(busy.utilization * 100),
    eventsStored: events,
    events: Object.fromEntries([...eventCounts].sort()),
    ...(cli.memory
      ? {
          heapMbPerIdleAgent: round((heapIdle - heapEmpty) / AGENTS),
          heapMbPerRunningAgent: round((heapRunning - heapEmpty) / AGENTS),
          heapMbPerAgentAfterTurn: round((heapDone - heapEmpty) / AGENTS),
        }
      : {}),
  };
  yield* Console.log(JSON.stringify(result, null, 2));
  if (cli.out !== undefined) NodeFS.writeFileSync(cli.out, JSON.stringify(result, null, 2));
});

// A turn that never settles must not leave agents running.
const deadlineMs = 30_000 + STEPS * INTERVAL_MS * 3 + GROWTH_TURNS * 2_000;
setTimeout(() => {
  console.error(`Gave up after ${deadlineMs} ms.`);
  process.exit(1);
}, deadlineMs).unref();

await Effect.runPromise(program.pipe(Effect.provide(layerStack), Effect.scoped));
