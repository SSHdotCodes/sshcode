// @effect-diagnostics nodeBuiltinImport:off -- Writes a trace file by hand request only.
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  type ModelSelection,
  MessageId,
  type OrchestrationV2ProviderSession,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- Calls registered tools as an agent; registers none.
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as MonitorDelivery from "../../monitors/MonitorDelivery.ts";
import * as MonitorService from "../../monitors/MonitorService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ApiKeyStore from "../../secrets/ApiKeyStore.ts";
import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { CodexProviderCapabilitiesV2 } from "../Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../CommandReceiptStore.ts";
import * as DelegatedTaskQuestionReactor from "../DelegatedTaskQuestionReactor.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../ThreadLaunchService.ts";
import * as ThreadManagementService from "../ThreadManagementService.ts";
import * as ThreadSearch from "../ThreadSearch.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

/** One simulated minute takes six real seconds, so real batching windows stay testable. */
const TIME_SCALE = 10;

/** The same clock for the server and the script, running {@link TIME_SCALE} times faster. */
export const scaledClock = (base: Clock.Clock): Clock.Clock => {
  const start = base.currentTimeMillisUnsafe();
  const nanos = base.currentTimeNanosUnsafe();
  const mono = base.monotonicTimeNanosUnsafe();
  const scale = BigInt(TIME_SCALE);
  const ms = () => start + (base.currentTimeMillisUnsafe() - start) * TIME_SCALE;
  const ns = () => nanos + (base.currentTimeNanosUnsafe() - nanos) * scale;
  const monotonic = () => mono + (base.monotonicTimeNanosUnsafe() - mono) * scale;
  return {
    currentTimeMillisUnsafe: ms,
    currentTimeMillis: Effect.sync(ms),
    currentTimeNanosUnsafe: ns,
    currentTimeNanos: Effect.sync(ns),
    monotonicTimeNanosUnsafe: monotonic,
    monotonicTimeNanos: Effect.sync(monotonic),
    sleep: (duration) => base.sleep(Duration.millis(Duration.toMillis(duration) / TIME_SCALE)),
  };
};

/** Something SSHCode put in the lead's context. `turn` started a model turn; `steer` joined one. */
export interface LeadInput {
  readonly kind: "turn" | "steer";
  readonly atMs: number;
  readonly text: string;
}

export interface ScriptedTurn {
  readonly threadId: ThreadId;
  readonly text: string;
  readonly runOrdinal: number;
  /** Asks a blocking question and waits for its answer. */
  readonly ask: (question: string) => Effect.Effect<void>;
  /** Writes a line and goes on working. */
  readonly write: (text: string) => Effect.Effect<void>;
}

export interface ScriptedEnd {
  readonly reply: string;
  readonly failure?: string;
}

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
export const traceSelection: ModelSelection = { instanceId, model: "fixture-model" };
const traceProjectId = ProjectId.make("project:lead-trace");

const catalog: ReadonlyArray<ServerProvider> = [
  {
    instanceId,
    driver,
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-06-17T00:00:00.000Z",
    models: [{ slug: "fixture-model", name: "fixture-model", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  },
];

interface ScriptedAdapterInput {
  readonly leadThreadId: ThreadId;
  /** Hears everything the lead chat's model gets, as it gets it. */
  readonly onInput: (input: LeadInput) => void;
  readonly script: (turn: ScriptedTurn) => Effect.Effect<ScriptedEnd>;
  /** Runs beside the turn a steer joined. */
  readonly onSteer?: (text: string) => Effect.Effect<void>;
  /** Runs between a turn's request and the provider reporting it live. */
  readonly beforeLive?: (threadId: ThreadId) => Effect.Effect<void>;
  readonly supportsActiveSteering?: boolean;
  /** The provider turns every steer away, as Antigravity can. */
  readonly refusesSteers?: boolean;
  /** A Stop ends the scripted turn. Without this a turn always runs to its own end. */
  readonly stopsWhenAsked?: boolean;
}

/** A provider whose every turn runs `script`, reporting what the lead chat receives. */
export function makeScriptedAdapter(
  input: ScriptedAdapterInput,
): ProviderAdapter.ProviderAdapterV2["Service"] {
  const capabilities = {
    ...CodexProviderCapabilitiesV2,
    turns: {
      ...CodexProviderCapabilitiesV2.turns,
      supportsActiveSteering: input.supportsActiveSteering ?? true,
    },
  };
  const record = (kind: LeadInput["kind"], text: string) =>
    Clock.currentTimeMillis.pipe(Effect.map((atMs) => input.onInput({ kind, atMs, text })));
  const unsupported = (detail: string) =>
    Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail }));
  return {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (session) =>
      Effect.gen(function* () {
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const scope = yield* Effect.scope;
        const now = yield* DateTime.now;
        const answers = new Map<string, Deferred.Deferred<void>>();
        const stops = new Map<ProviderTurnId, Deferred.Deferred<void>>();
        const providerSession: OrchestrationV2ProviderSession = {
          id: session.providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: session.runtimePolicy.cwd ?? process.cwd(),
          model: session.modelSelection.model,
          capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        const publish = (event: ProviderAdapter.ProviderAdapterV2Event) =>
          PubSub.publish(events, event).pipe(Effect.asVoid);
        const startTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
          Effect.gen(function* () {
            if (turn.threadId === input.leadThreadId) yield* record("turn", turn.message.text);
            yield* input.beforeLive?.(turn.threadId) ?? Effect.void;
            const startedAt = yield* DateTime.now;
            const key = `${turn.threadId}:${turn.runOrdinal}`;
            const providerTurnId = ProviderTurnId.make(`provider-turn:codex:${key}`);
            const providerTurn = {
              id: providerTurnId,
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver,
                nativeId: `native-turn:${key}`,
                strength: "strong" as const,
              },
              ordinal: turn.providerTurnOrdinal,
              startedAt,
            };
            yield* publish({
              type: "provider_turn.updated",
              driver,
              threadId: turn.threadId,
              providerTurn: { ...providerTurn, status: "running", completedAt: null },
            });
            const item = (id: string, ordinal: number, at: DateTime.Utc) => ({
              id: TurnItemId.make(`turn-item:codex:${key}:${id}`),
              threadId: turn.threadId,
              runId: turn.runId,
              nodeId: turn.rootNodeId,
              providerThreadId: turn.providerThread.id,
              providerTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: turn.runOrdinal * 100 + ordinal,
              title: null,
              startedAt: at,
              updatedAt: at,
            });
            const ask = (question: string) =>
              Effect.gen(function* () {
                const at = yield* DateTime.now;
                const requestId = RuntimeRequestId.make(`request:${key}`);
                const answered = yield* Deferred.make<void>();
                answers.set(requestId, answered);
                const request = {
                  id: requestId,
                  nodeId: turn.rootNodeId,
                  providerTurnId,
                  nativeRequestRef: null,
                  kind: "user_input" as const,
                  responseCapability: {
                    type: "live" as const,
                    providerSessionId: session.providerSessionId,
                  },
                  createdAt: at,
                };
                const asked = {
                  ...item("question", 1, at),
                  type: "user_input_request" as const,
                  requestId,
                  questions: [
                    {
                      id: "choice",
                      header: "Choice",
                      question,
                      options: [
                        { label: "First", description: "Take the first path" },
                        { label: "Second", description: "Take the second path" },
                      ],
                    },
                  ],
                };
                yield* publish({
                  type: "turn_item.updated",
                  driver,
                  turnItem: { ...asked, status: "waiting", completedAt: null },
                });
                yield* publish({
                  type: "runtime_request.updated",
                  driver,
                  threadId: turn.threadId,
                  runtimeRequest: { ...request, status: "pending", resolvedAt: null },
                });
                yield* Deferred.await(answered);
                const done = yield* DateTime.now;
                yield* publish({
                  type: "turn_item.updated",
                  driver,
                  turnItem: { ...asked, status: "completed", completedAt: done, updatedAt: done },
                });
              });
            let written = 0;
            const write = (text: string) =>
              Effect.gen(function* () {
                written += 1;
                const at = yield* DateTime.now;
                yield* publish({
                  type: "turn_item.updated",
                  driver,
                  turnItem: {
                    ...item(`note-${written}`, 1, at),
                    status: "completed",
                    completedAt: at,
                    type: "assistant_message",
                    messageId: MessageId.make(`message:codex:${key}:note-${written}`),
                    text,
                    streaming: false,
                  },
                });
              });
            const stop = yield* Deferred.make<void>();
            stops.set(providerTurnId, stop);
            const stopped = Deferred.await(stop).pipe(
              Effect.andThen(DateTime.now),
              Effect.flatMap((completedAt) =>
                publish({
                  type: "provider_turn.updated",
                  driver,
                  threadId: turn.threadId,
                  providerTurn: { ...providerTurn, status: "interrupted", completedAt },
                }),
              ),
              Effect.andThen(
                publish({
                  type: "turn.terminal",
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId,
                  runOrdinal: turn.runOrdinal,
                  threadDisposition: "reusable",
                  status: "interrupted",
                  failure: null,
                }),
              ),
            );
            yield* Effect.gen(function* () {
              const end = yield* input.script({
                threadId: turn.threadId,
                text: turn.message.text,
                runOrdinal: turn.runOrdinal,
                ask,
                write,
              });
              const completedAt = yield* DateTime.now;
              const status = end.failure === undefined ? "completed" : "failed";
              yield* publish({
                type: "turn_item.updated",
                driver,
                turnItem: {
                  ...item("assistant", 2, completedAt),
                  status: "completed",
                  completedAt,
                  type: "assistant_message",
                  messageId: MessageId.make(`message:codex:${key}:assistant`),
                  text: end.reply,
                  streaming: false,
                },
              });
              yield* publish({
                type: "provider_turn.updated",
                driver,
                threadId: turn.threadId,
                providerTurn: { ...providerTurn, status, completedAt },
              });
              yield* publish({
                type: "turn.terminal",
                driver,
                providerThreadId: turn.providerThread.id,
                providerTurnId,
                runOrdinal: turn.runOrdinal,
                threadDisposition: "reusable",
                ...(end.failure === undefined
                  ? { status: "completed" as const, failure: null }
                  : {
                      status: "failed" as const,
                      failureItemOrdinal: turn.runOrdinal * 100 + 3,
                      failure: makeProviderFailure({
                        message: end.failure,
                        class: "validation_error",
                      }),
                    }),
              });
            }).pipe(Effect.raceFirst(stopped), Effect.forkIn(scope));
          });
        return {
          instanceId,
          driver,
          providerSessionId: session.providerSessionId,
          providerSession,
          events: Stream.fromPubSub(events),
          ensureThread: ({ threadId }) =>
            DateTime.now.pipe(
              Effect.map((createdAt) => ({
                id: ProviderThreadId.make(`provider-thread:codex:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: session.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: `codex:${threadId}`,
                  strength: "strong" as const,
                },
                nativeConversationHeadRef: null,
                status: "idle" as const,
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              })),
            ),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn,
          compactThread: startTurn,
          steerTurn: (steer) => {
            if (input.refusesSteers === true)
              return Effect.fail(
                new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
                  driver,
                  providerThreadId: steer.providerThread.id,
                  refused: true,
                }),
              );
            if (steer.threadId !== input.leadThreadId) return Effect.void;
            return record("steer", steer.message.text).pipe(
              Effect.andThen(
                (input.onSteer?.(steer.message.text) ?? Effect.void).pipe(Effect.forkIn(scope)),
              ),
              Effect.asVoid,
            );
          },
          interruptTurn: ({ providerTurnId }) =>
            Effect.suspend(() => {
              const stop = input.stopsWhenAsked === true ? stops.get(providerTurnId) : undefined;
              return stop === undefined ? Effect.void : Deferred.succeed(stop, undefined);
            }).pipe(Effect.asVoid),
          respondToRuntimeRequest: ({ requestId }) =>
            Effect.suspend(() => {
              const answered = answers.get(requestId);
              return answered === undefined ? Effect.void : Deferred.succeed(answered, undefined);
            }).pipe(Effect.asVoid),
          readThreadSnapshot: () => unsupported("readThreadSnapshot is unused"),
          rollbackThread: () => unsupported("rollbackThread is unused"),
          forkThread: () => unsupported("forkThread is unused"),
        };
      }),
  };
}

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "lead-trace", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "lead-trace", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

/** Calls a t3-code tool as `threadId`'s agent and returns the text the model reads. */
export const callTool = (threadId: ThreadId, name: string, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment:lead-trace"),
        requestNamespace: `lead-trace:${threadId}`,
        thread: {
          threadId,
          providerSessionId: `lead-trace:${threadId}`,
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 1,
      }),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.orDie,
    );
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    return { isError: result.isError === true, text, value: result.structuredContent as unknown };
  });

interface TraceRuntimeInput extends ScriptedAdapterInput {
  readonly name: string;
  readonly cwd: string;
  readonly monitorEvents: Queue.Queue<MonitorService.MonitorEvent>;
  readonly database: Layer.Layer<SqlClient.SqlClient>;
}

/** One server lifetime. Build it again over the same database to restart the server. */
export function traceRuntime(input: TraceRuntimeInput) {
  const registry = ProviderAdapterRegistry.layerFromAdapters([makeScriptedAdapter(input)]);
  const { database } = input;
  const orchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: input.name, runtimePolicyOverride: { cwd: input.cwd } },
    registry,
    {
      databaseLayer: database,
      recoverOnStartup: true,
      runContinuationWorker: true,
      continueThreadsAfterServerUpdate: true,
    },
  );
  const settings = ServerSettings.layerTest();
  const management = ThreadManagementService.layer.pipe(
    Layer.provide(orchestrator),
    Layer.provide(settings),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
  );
  const orchestration = Layer.merge(orchestrator, management);
  const monitors = Layer.mock(MonitorService.MonitorService)({
    canDeliver: () => true,
    ownsCwd: () => false,
    hasOpenWork: () => false,
    acknowledge: () => Effect.void,
    recover: () => Effect.void,
    events: Stream.fromQueue(input.monitorEvents),
  });
  const reactors = Layer.effectDiscard(
    Effect.flatMap(DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor, (reactor) =>
      reactor.start(),
    ),
  ).pipe(
    Layer.provide(
      DelegatedTaskQuestionReactor.layer.pipe(
        Layer.provide(ProjectionStore.layer.pipe(Layer.provide(database))),
      ),
    ),
    Layer.provide(orchestrator),
  );
  return Layer.mergeAll(
    // Only the toolkit gets the mock: the session manager treats a key store as a real gate.
    McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({})),
    ),
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerPendingRequestToolkit,
    reactors,
    MonitorDelivery.layer.pipe(Layer.provide(monitors), Layer.provide(orchestrator)),
  ).pipe(
    Layer.provideMerge(McpServer.McpServer.layer),
    Layer.provideMerge(orchestration),
    Layer.provide(registry),
    Layer.provide(ProviderRegistryMock.layer(catalog)),
    Layer.provide(settings),
    Layer.provide(monitors),
    Layer.provide(Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) })),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/unused",
        folderForThread: () => Effect.succeedNone,
        isScratchProject: () => Effect.succeed(false),
      }),
    ),
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          Effect.succeed(
            id === traceProjectId
              ? Option.some({
                  id,
                  workspaceRoot: input.cwd,
                  defaultModelSelection: null,
                } as never)
              : Option.none(),
          ),
      }),
    ),
    Layer.provide(ServerConfig.layerTest(input.cwd, { prefix: "lead-trace-" })),
    Layer.provide(NodeServices.layer),
  );
}

/** Creates a chat on the scripted provider. */
export const createScriptedThread = (threadId: ThreadId, title: string, cwd: string) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      title,
      projectId: traceProjectId,
      modelSelection: traceSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
      branch: null,
      worktreePath: cwd,
    }),
  );

/** A tool answer the lead read. */
interface LeadCall {
  readonly name: string;
  readonly chars: number;
  readonly text: string;
}

const LEAD = ThreadId.make("thread:lead");

/** About what a real subagent reports: a verdict, what it did, checks and risks. */
const report = (name: string) =>
  `Verdict: ${name} is done.\n${`- ${name}: changed one module, ran its tests, all pass.\n`.repeat(40)}`;

/**
 * Runs a scripted orchestration on the real server and records everything SSHCode puts in the
 * lead's context. The lead delegates `worker-N` tasks and messages `peers` when told to, answers
 * its subagents' questions from the wake alone, and stays busy for `busy.ms` in every turn. A
 * worker or peer finishes once it is released.
 */
export const runLeadTrace = <A, E>(
  name: string,
  options: {
    readonly workers?: number;
    readonly peers?: ReadonlyArray<string>;
    /** Workers that ask a blocking question before they work. */
    readonly asking?: ReadonlyArray<string>;
    /** Workers whose turn fails. */
    readonly failing?: ReadonlyArray<string>;
    readonly supportsActiveSteering?: boolean;
  },
  body: (trace: LeadTrace) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(name);
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const received: Array<LeadInput> = [];
    const calls: Array<LeadCall> = [];
    const gates = new Map<string, Deferred.Deferred<void>>();
    const gate = (key: string) => {
      const made = gates.get(key) ?? Deferred.makeUnsafe<void>();
      gates.set(key, made);
      return made;
    };
    const busy = { ms: 3_000 };
    const monitorEvents = yield* Queue.unbounded<MonitorService.MonitorEvent>();
    const peers = (options.peers ?? []).map((peer) => ThreadId.make(`thread:${peer}`));
    let tools: Context.Context<McpServer.McpServer> | undefined;
    const call = (tool: string, args: Record<string, unknown>) =>
      Effect.gen(function* () {
        const result = yield* callTool(LEAD, tool, args).pipe(Effect.provide(tools!));
        calls.push({ name: tool, chars: result.text.length, text: result.text });
        return result;
      });
    const react = (text: string) =>
      Effect.gen(function* () {
        if (text.includes("DELEGATE"))
          for (let index = 1; index <= (options.workers ?? 0); index++)
            yield* call("delegate_task", {
              task: `worker-${index}: do your part and report.`,
              title: `worker-${index}`,
              target: { providerInstanceId: "codex", model: "fixture-model" },
              clientRequestId: `worker-${index}`,
            });
        if (text.includes("ASK PEERS"))
          for (const peer of peers)
            yield* call("t3_thread_send", { threadId: peer, message: "Report back." });
        for (const [, threadId, requestId] of text.matchAll(
          /threadId:"([^"]+)",requestId:"([^"]+)"/gu,
        ))
          yield* call("t3_pending_request_respond", {
            threadId,
            requestId,
            answers: { choice: "First" },
          });
      });
    const names = new Map<ThreadId, string>();
    const script = (turn: ScriptedTurn): Effect.Effect<ScriptedEnd> =>
      Effect.gen(function* () {
        if (turn.threadId === LEAD) {
          yield* react(turn.text);
          yield* Effect.sleep(busy.ms / 4);
          yield* turn.write("Working on it.");
          yield* Effect.sleep((busy.ms * 3) / 4);
          return { reply: "Noted." };
        }
        // A restart continues the child with a prompt that no longer names it.
        const first = !names.has(turn.threadId);
        const key =
          names.get(turn.threadId) ??
          /worker-\d+/u.exec(turn.text)?.[0] ??
          turn.threadId.replace("thread:", "");
        names.set(turn.threadId, key);
        if (first && options.asking?.includes(key)) yield* turn.ask(`${key}: which path?`);
        yield* Deferred.await(gate(key));
        return options.failing?.includes(key)
          ? { reply: "Halfway there.", failure: "The workspace is broken." }
          : { reply: report(key) };
      });
    const databaseAt = (file: string) =>
      SqlitePersistence.layerFromPath(`${directory}/${file}`).pipe(
        Layer.provide(NodeServices.layer),
        Layer.orDie,
      );
    let lives = 0;
    /** One server lifetime. The next one starts from a crash snapshot of the last. */
    const life = <B, F>(run: Effect.Effect<B, F, Orchestrator.OrchestratorV2>) =>
      Effect.gen(function* () {
        const database = databaseAt(`life-${lives}.sqlite`);
        return yield* Effect.gen(function* () {
          tools = yield* Effect.context<McpServer.McpServer>();
          if (lives === 0) {
            yield* createScriptedThread(LEAD, "Lead", cwd);
            for (const peer of peers)
              yield* createScriptedThread(peer, peer.replace("thread:", ""), cwd);
          }
          const result = yield* run;
          lives += 1;
          yield* Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql`VACUUM INTO ${`${directory}/life-${lives}.sqlite`}`,
          ).pipe(Effect.provide(database));
          return result;
        }).pipe(
          Effect.provide(
            traceRuntime({
              name,
              cwd,
              leadThreadId: LEAD,
              onInput: (entry) => void received.push(entry),
              monitorEvents,
              script,
              onSteer: react,
              database,
              ...(options.supportsActiveSteering === undefined
                ? {}
                : { supportsActiveSteering: options.supportsActiveSteering }),
            }),
          ),
        );
      }).pipe(Effect.orDie);
    let said = 0;
    return yield* body({
      received,
      calls,
      busy,
      life,
      call: (tool, args) => call(tool, args).pipe(Effect.orDie),
      release: (key) => Deferred.succeed(gate(key), undefined).pipe(Effect.asVoid),
      say: (text) =>
        Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) => {
          said += 1;
          return orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`say:${said}`),
            threadId: LEAD,
            messageId: MessageId.make(`message:say:${said}`),
            text,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
        }).pipe(Effect.orDie, Effect.asVoid),
      monitorEnds: (id) =>
        Queue.offer(monitorEvents, {
          monitorId: id,
          threadId: LEAD,
          generation: 0,
          sequence: 1,
          text: `Monitor "${id} build" (${id}): ended (exit 0)`,
          notification: {
            source: { kind: "monitor" },
            outcome: "completed",
            summary: `${id} build: ended (exit 0)`,
          },
        }).pipe(Effect.asVoid),
    });
  }).pipe(
    Effect.updateService(Clock.Clock, scaledClock),
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  );

export interface LeadTrace {
  /** Everything SSHCode or the user put in the lead's context, in order. */
  readonly received: Array<LeadInput>;
  readonly calls: Array<LeadCall>;
  /** How long each lead turn keeps working after its tool calls. */
  readonly busy: { ms: number };
  readonly life: <B, F>(run: Effect.Effect<B, F, Orchestrator.OrchestratorV2>) => Effect.Effect<B>;
  readonly call: (
    tool: string,
    args: Record<string, unknown>,
  ) => Effect.Effect<{ readonly isError: boolean; readonly text: string; readonly value: unknown }>;
  readonly release: (key: string) => Effect.Effect<void>;
  readonly say: (text: string) => Effect.Effect<void, never, Orchestrator.OrchestratorV2>;
  readonly monitorEnds: (id: string) => Effect.Effect<void>;
}

/** Writes the trace for reading by hand when LEAD_TRACE_OUT names a folder. */
export const reportTrace = (name: string, trace: LeadTrace) => {
  const folder = process.env.LEAD_TRACE_OUT;
  if (folder === undefined) return;
  const { received, calls } = trace;
  NodeFS.writeFileSync(`${folder}/${name}.json`, JSON.stringify({ received, calls }, null, 1));
};
