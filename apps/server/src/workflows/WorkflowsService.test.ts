import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  DEFAULT_RUNTIME_MODE,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  NodeId,
  ProjectId,
  RunId,
  MessageId,
  type WorkflowContextRecord,
  ProviderDriverKind,
  ProviderThreadId,
  RuntimeRequestId,
  ProviderSessionId,
  WorkflowNodeId,
  WorkflowEdgeId,
  OrchestratorMcpFailure,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Subagent,
  ThreadId,
  WorkflowId,
  WorkflowRunId,
  type OrchestrationMessageContext,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ServerCommand,
  type WorkflowsState,
} from "@t3tools/contracts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as PubSub from "effect/PubSub";
import * as MonitorService from "../monitors/MonitorService.ts";
import * as Queue from "effect/Queue";
import * as Rankings from "../subagentRankings/SubagentRankings.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { workflowsBetaEnabled } from "./workflowsBeta.ts";
import * as ServerConfig from "../config.ts";
import { ThreadManagementProviderInstanceDisabledError } from "../orchestration-v2/ProviderInstancePolicy.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Launch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Folders from "../project/ManagedProjectFolders.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Generation from "../textGeneration/TextGeneration.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TestClock from "effect/testing/TestClock";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { compactWorkflowPlan } from "@t3tools/shared/workflows";
import * as Workflows from "./WorkflowsService.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
} from "../orchestration-v2/Orchestrator.ts";
import { catalog, delegationResult, runFixture, selection, workflowFixture } from "./fixtures.ts";
import { parseWorkflowCompile, workflowCompilePrompt } from "./compile.ts";

const testLayer = ServerConfig.layerTest(process.cwd(), { prefix: "workflows-test-" }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const snapshot = (service: Workflows.WorkflowsService["Service"]) =>
  service.subscribe().pipe(Stream.runHead, Effect.map(Option.getOrThrow));
function harness(
  outputs: string[] = [],
  events: Threads.ThreadManagementService["Service"]["streamDomainEvents"] = Stream.never,
  settingsLayer = ServerSettings.layerTest({ workflowsBeta: true }),
  extra: ReadonlyArray<
    | Layer.Layer<Rankings.SubagentRankings>
    | Layer.Layer<MonitorService.MonitorService>
    | Layer.Layer<Folders.ManagedProjectFolders>
  > = [],
  store?: ProjectionStore.ProjectionStoreV2["Service"],
) {
  const recordReads: ThreadId[] = [];
  const dispatched: OrchestrationV2ServerCommand[] = [];
  const launches: Launch.ThreadLaunchInput[] = [],
    interrupted: ThreadId[] = [],
    prompts: string[] = [];
  const interruptFailures = new Set<ThreadId>();
  const stopAttempts: ThreadId[] = [];
  const launchFailure: { current?: ThreadManagementProviderInstanceDisabledError | undefined } = {};
  const launchCrash: { current?: Effect.Effect<never> | undefined } = {};
  const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>();
  const getProjection = (id: ThreadId) =>
    projections.get(id) ?? idleThreadProjection(liveThreadShell(id));
  const dependencies = Layer.mergeAll(
    Layer.mock(Threads.ThreadManagementService)({
      hasReceipt: () => Effect.succeed(false),
      dispatch: Effect.fnUntraced(function* (input) {
        const refuse = (cause: string) =>
          new OrchestratorDispatchError({
            commandId: input.commandId,
            commandType: input.type,
            cause,
          });
        if (input.type === "thread.stop") {
          stopAttempts.push(input.threadId);
          if (interruptFailures.has(input.threadId)) return yield* refuse("blocked stop");
          // As with the real one, a command sent again only repeats the first one's receipt.
          if (!dispatched.some((earlier) => earlier.commandId === input.commandId))
            interrupted.push(input.threadId);
        }
        if (input.type === "delegated_task.cancel-requested") {
          const task = getProjection(input.parentThreadId).subagents.find(
            (task) => task.id === input.taskId,
          );
          if (task === undefined || task.completedAt !== null)
            return yield* refuse("Command produced no domain events.");
        }
        return yield* Effect.sync(() => {
          dispatched.push(input);
          if (input.type === "delegated_task.request") {
            const child = derive.delegatedTaskThread({ commandId: input.commandId });
            const task = taskProjection(input.parentThreadId, child);
            const parent = getProjection(input.parentThreadId);
            projections.set(input.parentThreadId, {
              ...parent,
              subagents: [...parent.subagents.filter((t) => t.id !== task.id), task],
            });
            projections.set(child, {
              ...getProjection(child),
              runs: [runProjection(child, "running")],
            });
            return {
              storedEvents: [
                {
                  sequence: 1,
                  commandId: input.commandId,
                  event: {
                    id: EventId.make(`event-${child}`),
                    type: "subagent.updated" as const,
                    threadId: input.parentThreadId,
                    payload: task,
                    occurredAt: task.updatedAt,
                  },
                },
              ],
              sequence: 1,
            };
          }
          return { storedEvents: [], sequence: 0 };
        });
      }),
      getThreadProjection: (id) =>
        store
          ? store
              .getThreadProjection(id)
              .pipe(
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: id, cause }),
                ),
              )
          : Effect.succeed(getProjection(id)),
      getThreadShell: (id) => Effect.succeed(projections.has(id) ? liveThreadShell(id) : null),
      getThreadRecords: (id, fields, filter) =>
        store
          ? store
              .getThreadRecords(id, fields, filter)
              .pipe(
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: id, cause }),
                ),
              )
          : Effect.sync(() => {
              recordReads.push(id);
              return getProjection(id);
            }),
      streamDomainEvents: events,
    }),
    Layer.mock(Launch.ThreadLaunchService)({
      launch: (input) =>
        Effect.gen(function* () {
          if (launchCrash.current) return yield* launchCrash.current;
          if (launchFailure.current) return yield* launchFailure.current;
          launches.push(input);
          projections.set(input.threadId!, getProjection(input.threadId!));
          return {
            threadId: input.threadId!,
            projection: getProjection(input.threadId!),
            resumed: false,
          };
        }),
    }),
    Layer.mock(Folders.ManagedProjectFolders)({
      namedProjectsRoot: "",
      scratchRoot: Effect.succeed(Option.some("/test/scratch")),
      ensureScratchProject: Effect.succeed({
        projectId: liveThreadShell(ThreadId.make("any")).projectId,
      }),
    }),
    Layer.mock(Providers.ProviderRegistry)({ getProviders: Effect.succeed(catalog) }),
    settingsLayer,
    ...extra,
    Layer.mock(Generation.TextGeneration)({
      rewriteProse: (input) =>
        Effect.sync(() => {
          prompts.push(input.prompt);
          return { output: outputs.shift() ?? "invalid" };
        }),
    }),
  );
  return {
    open: Workflows.WorkflowsService.pipe(
      Effect.provide(Workflows.layer.pipe(Layer.provide(dependencies))),
    ),
    /** Lives for the test's scope, so background work (naming) keeps running. */
    openScoped: Layer.build(Workflows.layer.pipe(Layer.provide(dependencies))).pipe(
      Effect.map((context) => Context.get(context, Workflows.WorkflowsService)),
    ),
    recordReads,
    launches,
    dispatched,
    interrupted,
    interruptFailures,
    stopAttempts,
    launchFailure,
    launchCrash,
    prompts,
    projections,
  };
}

const testTime = DateTime.makeUnsafe("2026-11-06T12:00:00.000Z");
function runProjection(
  id: ThreadId,
  status: OrchestrationV2ThreadProjection["runs"][number]["status"],
) {
  return {
    id: RunId.make(`run-${id}`),
    threadId: id,
    ordinal: 1,
    providerInstanceId: selection.instanceId,
    modelSelection: selection,
    providerThreadId: null,
    userMessageId: MessageId.make(`message-${id}`),
    rootNodeId: NodeId.make(`root-${id}`),
    activeAttemptId: null,
    status,
    requestedAt: testTime,
    startedAt: testTime,
    completedAt: ["completed", "failed", "interrupted", "cancelled"].includes(status)
      ? testTime
      : null,
    checkpointId: null,
    contextHandoffId: null,
  } satisfies OrchestrationV2ThreadProjection["runs"][number];
}
function taskProjection(
  parent: ThreadId,
  child: ThreadId,
  status: OrchestrationV2Subagent["status"] = "running",
): OrchestrationV2Subagent {
  return {
    id: NodeId.make(`task-${child}`),
    threadId: parent,
    runId: RunId.make(`run-${parent}`),
    parentNodeId: NodeId.make(`root-${parent}`),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: selection.instanceId,
    providerThreadId: null,
    childThreadId: child,
    nativeTaskRef: null,
    prompt: "Original brief",
    title: "worker",
    model: selection.model,
    status,
    result: status === "completed" ? "Done" : null,
    startedAt: testTime,
    completedAt: ["completed", "failed", "interrupted", "cancelled"].includes(status)
      ? testTime
      : null,
    updatedAt: testTime,
  };
}

const leadProviderThread = (
  thread: ThreadId,
  pendingBackgroundTasks: NonNullable<OrchestrationV2ProviderThread["pendingBackgroundTasks"]>,
): OrchestrationV2ProviderThread => ({
  id: ProviderThreadId.make(`provider-${thread}`),
  driver: ProviderDriverKind.make("claudeAgent"),
  providerInstanceId: selection.instanceId,
  providerSessionId: null,
  appThreadId: thread,
  ownerNodeId: null,
  nativeThreadRef: null,
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: 1,
  lastRunOrdinal: 1,
  handoffIds: [],
  forkedFrom: null,
  pendingBackgroundTasks,
  createdAt: testTime,
  updatedAt: testTime,
});

describe("WorkflowsService", () => {
  it.effect(
    "compiles compact text with the live Terra, retries malformed output once, and preserves scene positions",
    () =>
      Effect.gen(function* () {
        const workflow = workflowFixture(),
          result = { workflow, summary: "Resolved", issues: [] };
        const h = harness([
            JSON.stringify({
              ...result,
              workflow: {
                ...workflow,
                nodes: workflow.nodes.map((n) =>
                  n.kind === "agent" ? { ...n, count: { kind: "exact", n: 17 } } : n,
                ),
              },
            }),
            `\`\`\`json\n${JSON.stringify(result)}\n\`\`\``,
          ]),
          service = yield* h.open;
        const parsed = yield* service.compile({ workflow });
        expect(parsed.workflow).toEqual(workflow);
        expect(h.prompts).toHaveLength(2);
        expect(h.prompts[1]).toContain("Previous output was invalid");
        expect(h.prompts[0]).not.toContain('"x":400');
        expect(h.prompts[0]).toContain(selection.model);
        const invalid = yield* service.compile({ workflow }).pipe(Effect.result);
        expect(invalid._tag).toBe("Failure");
        expect(h.prompts).toHaveLength(4);
        expect(
          (yield* parseWorkflowCompile(
            JSON.stringify({
              ...result,
              workflow: {
                ...workflow,
                nodes: workflow.nodes.map((n) =>
                  n.kind === "agent" ? { ...n, model: { ...selection, model: "invented" } } : n,
                ),
              },
            }),
            { workflow },
            catalog,
          ).pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect(
          workflowCompilePrompt(
            {
              workflow,
              unboundArrows: [
                {
                  id: workflow.edges[0]!.id,
                  from: { x: 290, y: 100 },
                  to: { x: 401, y: 300 },
                  kind: "delegates",
                },
              ],
            },
            catalog,
          ),
        ).not.toContain('"from":{"x"');
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("rejects a stale workflow start but honors a retry of a run already started", () =>
    Effect.gen(function* () {
      const h = harness();
      const service = yield* h.open;
      const shown = workflowFixture();
      yield* service.mutate({ type: "save", workflow: shown });
      const request = {
        workflowId: shown.id,
        task: "Check",
        startKey: "first",
        expectedUpdatedAt: shown.updatedAt,
      };
      const launched = yield* service.start(request);
      const newer = { ...shown, name: "Changed", updatedAt: "2026-11-07T00:00:00.000Z" };
      yield* service.mutate({ type: "save", workflow: newer });
      expect(yield* service.start(request)).toEqual(launched);
      const stale = yield* Effect.result(service.start({ ...request, startKey: "second" }));
      expect(stale).toMatchObject({
        _tag: "Failure",
        // The window asks which copy to keep only when it is told this.
        failure: { message: expect.stringContaining("changed"), changed: true },
      });
      expect((yield* snapshot(service)).runs).toHaveLength(1);
      expect(h.launches).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["edited", "deleted"] as const)(
    "refuses a drawing %s while Start checks the chat folder",
    (change) =>
      Effect.gen(function* () {
        const checking = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const h = harness([], Stream.never, undefined, [
          Layer.mock(Folders.ManagedProjectFolders)({
            namedProjectsRoot: "",
            scratchRoot: Deferred.succeed(checking, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.as(Option.some("/test/scratch")),
            ),
          }),
        ]);
        const service = yield* h.open;
        const workflow = workflowFixture();
        yield* service.mutate({ type: "save", workflow });
        const chat = ThreadId.make("report");
        const base = idleThreadProjection(liveThreadShell(chat));
        h.projections.set(chat, {
          ...base,
          thread: { ...base.thread, worktreePath: "/test/scratch/report" },
        });
        const request = {
          workflowId: workflow.id,
          expectedUpdatedAt: workflow.updatedAt,
          task: "Report",
          chatThreadId: chat,
          startKey: "first",
        };
        const starting = yield* service.start(request).pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(checking);
        const newer = { ...workflow, name: "Changed", updatedAt: "2026-11-07T00:00:00.000Z" };
        yield* service.mutate(
          change === "deleted"
            ? { type: "delete", id: workflow.id }
            : { type: "save", workflow: newer },
        );
        yield* Deferred.succeed(resume, undefined);
        expect(yield* Fiber.join(starting)).toMatchObject({
          _tag: "Failure",
          failure: { changed: true },
        });
        expect((yield* snapshot(service)).runs).toHaveLength(0);
        expect(h.dispatched).toHaveLength(0);
        if (change === "edited") {
          yield* service.start({ ...request, expectedUpdatedAt: newer.updatedAt });
          expect((yield* snapshot(service)).runs[0]?.snapshot.name).toBe("Changed");
        }
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("a lost start reply cannot undo Stop in another window, even after restart", () =>
    Effect.gen(function* () {
      const h = harness();
      const service = yield* h.open;
      const workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      const request = { workflowId: workflow.id, task: "Report", startKey: "one" };
      const first = yield* service.start(request);
      yield* service.mutate({ type: "cancelRun", runId: first.runId });
      const restored = yield* h.open;
      expect(yield* restored.start(request)).toEqual(first);
      expect((yield* snapshot(restored)).runs.map((run) => run.status)).toEqual(["cancelled"]);
      expect(h.launches).toHaveLength(1);
      const next = yield* restored.start({ ...request, startKey: "two" });
      expect(next.runId).not.toBe(first.runId);
      expect(h.launches).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("starts a run once when it is asked for again under the same key", () =>
    Effect.gen(function* () {
      const h = harness(
          [],
          Stream.never,
          ServerSettings.layerTest({
            workflowsBeta: true,
            defaultRuntimeMode: "approval-required",
          }),
        ),
        service = yield* h.open,
        workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      const request = { workflowId: workflow.id, task: "Build it", startKey: "one" };
      const [first, meanwhile] = yield* Effect.all(
        [service.start(request), service.start(request)],
        { concurrency: 2 },
      );
      expect(meanwhile).toEqual(first);
      expect(yield* service.start(request)).toEqual(first);
      // The answer can also be lost to a restart.
      expect(yield* (yield* h.open).start(request)).toEqual(first);
      const other = yield* service.start({ ...request, startKey: "two" });
      expect(other.runId).not.toBe(first.runId);
      expect((yield* snapshot(service)).runs).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "starts dedicated leads and existing-chat leads, snapshots the graph and injects only the lead's compact plan",
    () =>
      Effect.gen(function* () {
        const h = harness(
            [],
            Stream.never,
            ServerSettings.layerTest({
              workflowsBeta: true,
              defaultRuntimeMode: "approval-required",
            }),
          ),
          service = yield* h.open,
          workflow = workflowFixture();
        yield* service.mutate({ type: "save", workflow });
        const first = yield* service.start({ workflowId: workflow.id, task: "Build it" });
        const chat = ThreadId.make("existing"),
          projection = idleThreadProjection(liveThreadShell(chat));
        h.projections.set(chat, {
          ...projection,
          thread: {
            ...projection.thread,
            modelSelection: { ...selection, model: "my-chat-model" },
          },
        });
        const second = yield* service.start({
          workflowId: workflow.id,
          task: "Use this chat",
          chatThreadId: chat,
        });
        const state = yield* snapshot(service);
        expect(state.runs[0]).toMatchObject({
          origin: "chat",
          leadThreadId: chat,
          snapshot: {
            nodes: [
              expect.objectContaining({ model: { ...selection, model: "my-chat-model" } }),
              expect.anything(),
              expect.anything(),
            ],
          },
        });
        expect(h.launches.map((l) => l.creationSource)).toEqual(["workflows"]);
        expect(h.launches[0]!.modelSelection).toEqual(selection);
        expect(h.launches[0]!.runtimeMode).toBe(
          DEFAULT_RUNTIME_MODE === "full-access" ? "full-access" : "approval-required",
        );
        expect(h.dispatched[0]).toMatchObject({
          type: "message.dispatch",
          threadId: chat,
          modelSelection: { model: "my-chat-model" },
          context: { records: [expect.objectContaining({ kind: "workflow" })] },
        });
        const originalTurn = yield* service.delegate(
          chat,
          "before-workflow",
          { task: "Previous turn", target: { model: "unrelated-model" } },
          selection,
          () => Effect.succeed(delegationResult(ThreadId.make("ordinary-child"))),
        );
        expect(originalTurn.childThreadId).toBe("ordinary-child");
        const sent = h.dispatched[0]!;
        const workflowTurn = yield* service
          .delegate(
            chat,
            "workflow-turn",
            { task: "Workflow turn", target: { model: "unrelated-model" } },
            selection,
            () => Effect.succeed(delegationResult(ThreadId.make("should-not-start"))),
            sent.type === "message.dispatch" ? sent.context : undefined,
          )
          .pipe(Effect.result);
        expect(workflowTurn._tag).toBe("Failure");
        const message = h.launches[0]!.initialMessage!;
        const envelope = projectComposerContextForProvider({
          text: message.text,
          records: message.context!.records,
        });
        expect(envelope).toContain("worker brief");
        expect(envelope).not.toContain("helper brief");
        yield* service.mutate({ type: "save", workflow: { ...workflow, name: "Changed" } });
        expect((yield* snapshot(service)).runs[1]!.snapshot.name).toBe("Test");
        expect(first.leadThreadId).not.toBe(second.leadThreadId);
        expect(
          (yield* service
            .start({ workflowId: workflow.id, task: "Duplicate", chatThreadId: chat })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("checks an existing chat's placement without reading its transcript", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("workflow:metadata-only");
      const thread = {
        ...idleThreadProjection(liveThreadShell(threadId)).thread,
        worktreePath: "/test/isolated",
      };
      yield* store.apply({
        type: "thread.created",
        id: EventId.make("workflow:metadata-created"),
        threadId,
        occurredAt: thread.createdAt,
        payload: thread,
      });
      yield* sql`INSERT INTO orchestration_v2_projection_nodes
        (node_id, thread_id, root_node_id, kind, status, payload_json)
        VALUES ('unreadable-history', ${threadId}, 'unreadable-history', 'tool_call', 'completed', '{}')`;
      const h = harness(
        [],
        Stream.never,
        ServerSettings.layerTest({ workflowsBeta: true }),
        [],
        store,
      );
      const service = yield* h.open;
      const workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      const error = yield* service
        .start({ workflowId: workflow.id, task: "Work", chatThreadId: threadId })
        .pipe(Effect.flip);
      expect(error.message).toBe(
        "This chat uses a worktree. Start the workflow from a shared chat.",
      );
      expect(h.launches).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          testLayer,
          ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
        ),
      ),
    ),
  );

  it.effect("rejects unsupported lead placement on both start paths before launching", () =>
    Effect.gen(function* () {
      const h = harness(),
        service = yield* h.open;
      for (const placement of [{ isolation: "worktree" as const }]) {
        const workflow = workflowFixture();
        yield* service.mutate({
          type: "save",
          workflow: {
            ...workflow,
            nodes: workflow.nodes.map((n) =>
              n.id === workflow.rootNodeId ? { ...n, ...placement } : n,
            ),
          },
        });
        const result = yield* service
          .start({ workflowId: workflow.id, task: "Build" })
          .pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure")
          expect(result.failure).toMatchObject({
            reason: "invalid",
            issues: [
              expect.objectContaining({
                nodeId: workflow.rootNodeId,
                message: expect.stringContaining("not supported"),
              }),
            ],
          });
        let spawned = false;
        const child = yield* service
          .startChild(
            {
              workflowId: workflow.id,
              task: "Build",
              key: "invalid",
              leadThreadId: ThreadId.make("never"),
            },
            () =>
              Effect.sync(() => {
                spawned = true;
                return delegationResult(ThreadId.make("never"));
              }),
          )
          .pipe(Effect.result);
        expect(child._tag).toBe("Failure");
        expect(spawned).toBe(false);
      }
      expect(h.launches).toHaveLength(0);
      expect((yield* snapshot(service)).runs).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "persists lead ownership before spawning and resumes the same reserved start after a lost response",
    () =>
      Effect.gen(function* () {
        const h = harness(),
          service = yield* h.open,
          workflow = workflowFixture();
        yield* service.mutate({ type: "save", workflow });
        const input = {
          workflowId: workflow.id,
          task: "Build",
          key: "caller:start-one",
          leadThreadId: ThreadId.make("reserved-lead"),
        };
        const first = yield* service
          .startChild(input, () =>
            Effect.gen(function* () {
              const saved = (yield* snapshot(service)).runs[0]!;
              expect(saved.leadThreadId).toBe(input.leadThreadId);
              const fs = yield* FileSystem.FileSystem,
                config = yield* ServerConfig.ServerConfig;
              expect(
                JSON.parse(yield* fs.readFileString(`${config.stateDir}/workflows.json`))
                  .activeRuns[0].leadThreadId,
              ).toBe(input.leadThreadId);
              const denied = yield* service
                .delegate(
                  input.leadThreadId,
                  "early",
                  { task: "Off plan", target: { model: "wrong" } },
                  selection,
                  () => Effect.succeed(delegationResult(ThreadId.make("forbidden"))),
                )
                .pipe(Effect.result);
              expect(denied._tag).toBe("Failure");
              return yield* Effect.fail("lost response");
            }),
          )
          .pipe(Effect.result);
        expect(first._tag).toBe("Failure");
        const runId = (yield* snapshot(service)).runs[0]!.id;
        const restored = yield* h.open;
        const replay = yield* restored.startChild(input, () =>
          Effect.succeed(delegationResult(input.leadThreadId)),
        );
        expect(replay.runId).toBe(runId);
        expect((yield* snapshot(restored)).runs).toHaveLength(1);
        expect(
          (yield* restored
            .startChild({ ...input, task: "Different" }, () =>
              Effect.succeed(delegationResult(input.leadThreadId)),
            )
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("cancelling a workflow during scratch setup prevents the lead from launching", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = harness([], Stream.never, undefined, [
        Layer.mock(Folders.ManagedProjectFolders)({
          namedProjectsRoot: "",
          scratchRoot: Effect.succeed(Option.some("/test/scratch")),
          isScratchProject: () => Effect.succeed(false),
          ensureScratchProject: Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ projectId: liveThreadShell(ThreadId.make("scratch")).projectId }),
          ),
        }),
      ]);
      const service = yield* h.open;
      const workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      const starting = yield* service
        .start({ workflowId: workflow.id, task: "Build" })
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(entered);
      const run = (yield* snapshot(service)).runs[0]!;
      yield* service.mutate({ type: "cancelRun", runId: run.id });
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(starting);
      expect(h.launches).toHaveLength(0);
      expect((yield* snapshot(service)).runs[0]?.status).toBe("cancelled");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("opens a new lead chat in the project it was asked for from", () =>
    Effect.gen(function* () {
      const h = harness(),
        service = yield* h.open,
        workflow = workflowFixture(),
        projectId = ProjectId.make("my-project");
      yield* service.mutate({ type: "save", workflow });
      yield* service.start({ workflowId: workflow.id, task: "Build", projectId });
      yield* service.start({ workflowId: workflow.id, task: "Build" });
      expect(h.launches.map((launch) => launch.projectId)).toEqual([
        projectId,
        liveThreadShell(ThreadId.make("any")).projectId,
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("a refused start says why and leaves nothing to run after a restart", () =>
    Effect.gen(function* () {
      const chat = ThreadId.make("lead-chat");
      const { projectId } = liveThreadShell(chat);
      const off = new ThreadManagementProviderInstanceDisabledError({
        projectId,
        instanceId: selection.instanceId,
      });
      const h = harness();
      const service = yield* h.open;
      const workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      h.launchFailure.current = off;
      const refused = yield* service
        .start({ workflowId: workflow.id, task: "Build" })
        .pipe(Effect.flip);
      expect(refused.message).toBe(
        "The lead's account is turned off. Turn it on or choose another model for the lead.",
      );
      const child = yield* service
        .startChild(
          {
            workflowId: workflow.id,
            task: "Build",
            key: "refused-child",
            leadThreadId: ThreadId.make("refused-lead"),
            parentThreadId: chat,
          },
          () =>
            Effect.fail(
              new OrchestratorMcpFailure({ code: "invalid_request", message: "Account is off." }),
            ),
        )
        .pipe(Effect.flip);
      expect(child.message).toBe("Account is off.");
      expect((yield* snapshot(service)).runs).toEqual([]);

      h.launchFailure.current = undefined;
      h.projections.set(chat, {
        ...idleThreadProjection(liveThreadShell(chat)),
        runs: [runProjection(chat, "completed")],
      });
      const restored = yield* h.openScoped;
      yield* restored.refresh;
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      expect(h.launches).toEqual([]);
      expect(h.dispatched).toEqual([]);
      yield* restored.start({ workflowId: workflow.id, task: "Build" });
      expect((yield* snapshot(restored)).runs).toHaveLength(1);
      expect(h.launches).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("starts the lead even when the window that asked closes meanwhile", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = harness([], Stream.never, undefined, [
        Layer.mock(Folders.ManagedProjectFolders)({
          namedProjectsRoot: "",
          scratchRoot: Effect.succeed(Option.some("/test/scratch")),
          isScratchProject: () => Effect.succeed(false),
          ensureScratchProject: Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ projectId: liveThreadShell(ThreadId.make("scratch")).projectId }),
          ),
        }),
      ]);
      const service = yield* h.openScoped;
      const workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      const window = yield* service
        .start({ workflowId: workflow.id, task: "Build" })
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(window);
      yield* Deferred.succeed(release, undefined);
      // The start goes on by itself, also after the launch: its folder must outlive what it saves.
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* fs
        .readFileString(`${stateDir}/workflows.json`)
        .pipe(
          Effect.repeat({ until: (saved) => saved.includes('"launched":true') }),
          Effect.andThen(service.mutate({ type: "save", workflow })),
        );
      expect(h.launches).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("cancels a reserved start with no thread and refuses to release it on retry", () =>
    Effect.gen(function* () {
      const h = harness(),
        service = yield* h.open,
        workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      const input = {
        workflowId: workflow.id,
        task: "Build",
        key: "cancel-reservation",
        leadThreadId: ThreadId.make("not-created"),
      };
      yield* service.startChild(input, () => Effect.fail("not dispatched")).pipe(Effect.result);
      const run = (yield* snapshot(service)).runs[0]!;
      yield* service.mutate({ type: "cancelRun", runId: run.id });
      expect((yield* snapshot(service)).runs[0]).toMatchObject({
        status: "cancelled",
        agents: [expect.objectContaining({ status: "cancelled" })],
      });
      let spawned = false;
      expect(
        (yield* service
          .startChild(input, () =>
            Effect.sync(() => {
              spawned = true;
              return delegationResult(input.leadThreadId);
            }),
          )
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      expect(spawned).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not spawn when the initial reservation cannot be saved", () =>
    Effect.gen(function* () {
      const h = harness(),
        service = yield* h.open,
        workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      const fs = yield* FileSystem.FileSystem,
        config = yield* ServerConfig.ServerConfig;
      yield* fs.remove(`${config.stateDir}/workflows.json`);
      yield* fs.makeDirectory(`${config.stateDir}/workflows.json`);
      let spawned = false;
      const result = yield* service
        .startChild(
          {
            workflowId: workflow.id,
            task: "Build",
            key: "blocked",
            leadThreadId: ThreadId.make("blocked"),
          },
          () =>
            Effect.sync(() => {
              spawned = true;
              return delegationResult(ThreadId.make("blocked"));
            }),
        )
        .pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect(spawned).toBe(false);
      expect((yield* snapshot(service)).runs).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("starts an agent's run as its subagent and holds the lead to the drawn boxes", () =>
    Effect.gen(function* () {
      const h = harness(),
        service = yield* h.open,
        workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      const spawned: Array<Parameters<Parameters<typeof service.startChild>[1]>[0]> = [];
      const lead = ThreadId.make("lead-child");
      const started = yield* service.startChild(
        { workflowId: workflow.id, task: "Ship it", key: "start", leadThreadId: lead },
        (input) =>
          Effect.sync(() => {
            spawned.push(input);
            return delegationResult(lead);
          }),
      );
      expect(spawned[0]).toMatchObject({
        mode: "async",
        target: { providerInstanceId: selection.instanceId, model: selection.model },
      });
      expect(spawned[0]!.task).toContain("Ship it");
      expect(spawned[0]!.task).toContain("worker brief");
      expect(h.launches).toHaveLength(0);
      const state = yield* snapshot(service);
      expect(state.runs[0]).toMatchObject({ id: started.runId, leadThreadId: lead });
      const offPlan = yield* service
        .delegate(
          lead,
          "off-plan",
          { task: "Anything", target: { model: "unrelated-model" } },
          selection,
          () => Effect.succeed(delegationResult(ThreadId.make("should-not-start"))),
        )
        .pipe(Effect.result);
      expect(offPlan._tag).toBe("Failure");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "records delegated slots, replays retries, updates nested status and progress, cancels every live thread, and restores state",
    () =>
      Effect.gen(function* () {
        const h = harness(),
          service = yield* h.open,
          workflow = workflowFixture();
        yield* service.mutate({ type: "save", workflow });
        const { leadThreadId, runId } = yield* service.start({
          workflowId: workflow.id,
          task: "Build",
        });
        const child = ThreadId.make("worker"),
          grandchild = ThreadId.make("helper");
        for (const id of [child, grandchild])
          h.projections.set(id, idleThreadProjection(liveThreadShell(id)));
        const execute = () =>
          Effect.succeed({
            taskId: NodeId.make("task"),
            childRunId: null,
            workState: "working" as const,
            providerInstanceId: selection.instanceId,
            model: selection.model,
            childThreadId: child,
            status: "running" as const,
          });
        yield* service.delegate(
          leadThreadId,
          "key",
          { task: "Work", target: { model: selection.model }, title: "worker" },
          selection,
          execute,
        );
        yield* service.delegate(leadThreadId, "key", { task: "Work" }, selection, execute);
        yield* service.delegate(
          child,
          "nested",
          { task: "Help", title: "helper", target: { model: selection.model } },
          selection,
          () =>
            Effect.succeed({
              taskId: NodeId.make("nested"),
              childRunId: null,
              workState: "working" as const,
              providerInstanceId: selection.instanceId,
              model: selection.model,
              childThreadId: grandchild,
              status: "waiting" as const,
              hasPendingQuestion: true as const,
            }),
        );
        expect((yield* snapshot(service)).runs[0]!.agents.map((a) => [a.nodeId, a.slot])).toEqual([
          ["lead", 0],
          ["worker", 0],
          ["helper", 0],
        ]);
        const restored = yield* h.open;
        expect((yield* snapshot(restored)).runs[0]!.id).toBe(runId);
        yield* service.mutate({ type: "cancelRun", runId });
        expect(new Set(h.interrupted)).toEqual(new Set([leadThreadId, child, grandchild]));
        expect((yield* snapshot(service)).runs[0]).toMatchObject({
          status: "cancelled",
          agents: [
            expect.objectContaining({ status: "cancelled" }),
            expect.objectContaining({ status: "cancelled" }),
            expect.objectContaining({ status: "cancelled" }),
          ],
        });
        yield* service.mutate({ type: "deleteRun", runId });
        expect((yield* snapshot(service)).runs).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a workflow open for the lead's monitor wake and subsequent delegation", () =>
    Effect.gen(function* () {
      let openMonitor = true;
      const settled = yield* Queue.unbounded<ThreadId>();
      const h = harness([], Stream.never, ServerSettings.layerTest({ workflowsBeta: true }), [
        Layer.mock(MonitorService.MonitorService)({
          hasOpenWork: () => openMonitor,
          ownsCwd: () => false,
          canDeliver: () => true,
          settled: Stream.fromQueue(settled),
        }),
      ]);
      const service = yield* h.openScoped;
      const workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      const { leadThreadId } = yield* service.start({ workflowId: workflow.id, task: "Build" });
      const lead = idleThreadProjection(liveThreadShell(leadThreadId));
      const first = runProjection(leadThreadId, "completed");
      h.projections.set(leadThreadId, { ...lead, runs: [first] });
      yield* service.refresh;
      expect((yield* snapshot(service)).runs[0]!.agents[0]!.status).toBe("waiting");

      const wake = {
        ...runProjection(leadThreadId, "running"),
        id: RunId.make("monitor-wake"),
        ordinal: 2,
      };
      h.projections.set(leadThreadId, { ...lead, runs: [first, wake] });
      openMonitor = false;
      yield* Queue.offer(settled, leadThreadId);
      yield* TestClock.adjust("100 millis");
      yield* service.subscribe().pipe(
        Stream.filter((state) => state.runs[0]?.agents[0]?.status === "running"),
        Stream.runHead,
      );
      const child = ThreadId.make("after-monitor");
      const result = yield* service.delegate(
        leadThreadId,
        "wake",
        { task: "Continue" },
        selection,
        () => Effect.succeed(delegationResult(child)),
      );
      expect(result.childThreadId).toBe(child);
      expect((yield* snapshot(service)).runs[0]!.agents.map((a) => a.threadId)).toContain(child);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([{ wakes: true }, { wakes: false }])(
    "keeps a workflow open for what the lead's own program runs in the background: $wakes",
    ({ wakes }) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const h = harness([], Stream.fromQueue(events));
        const service = yield* h.openScoped;
        const workflow = workflowFixture();
        yield* service.mutate({ type: "save", workflow });
        const { leadThreadId } = yield* service.start({ workflowId: workflow.id, task: "Build" });
        const lead = idleThreadProjection(liveThreadShell(leadThreadId));
        const first = runProjection(leadThreadId, "completed");
        h.projections.set(leadThreadId, {
          ...lead,
          runs: [first],
          providerThreads: [
            leadProviderThread(leadThreadId, [
              { taskId: "build", kind: "command", wakesAgent: true },
            ]),
          ],
        });
        yield* service.refresh;
        const run = Effect.map(snapshot(service), (state) => state.runs[0]!);
        expect(yield* run).toMatchObject({ status: "waiting", completedAt: null });

        // The build ended; the agent hears of it and starts a turn a moment later, or never.
        const ended = leadProviderThread(leadThreadId, []);
        h.projections.set(leadThreadId, { ...lead, runs: [first], providerThreads: [ended] });
        yield* Queue.offer(events, {
          id: EventId.make("event-build-ended"),
          type: "provider-thread.updated",
          threadId: leadThreadId,
          occurredAt: ended.updatedAt,
          payload: ended,
        });
        yield* TestClock.adjust("10 seconds");
        expect((yield* run).status).toBe("waiting");
        if (wakes) {
          const wake = {
            ...runProjection(leadThreadId, "running"),
            id: RunId.make("own-wake"),
            ordinal: 2,
          };
          h.projections.set(leadThreadId, {
            ...lead,
            runs: [first, wake],
            providerThreads: [ended],
          });
          yield* service.refresh;
        }
        yield* TestClock.adjust("40 seconds");
        yield* service.subscribe().pipe(
          Stream.filter((state) => state.runs[0]!.status === (wakes ? "running" : "completed")),
          Stream.runHead,
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  const at = (minute: number) =>
    DateTime.makeUnsafe(`2026-11-06T12:${String(minute).padStart(2, "0")}:00.000Z`);
  type Turn = OrchestrationV2ThreadProjection["runs"][number];
  /** A turn of a chat, by minute: started, ended, and what it goes on from. */
  const turnOf = (
    thread: ThreadId,
    ordinal: number,
    status: Turn["status"],
    from: number,
    to: number | null = null,
    extra: Partial<Turn> = {},
  ): Turn => ({
    ...runProjection(thread, status),
    id: RunId.make(`turn-${ordinal}-${thread}`),
    userMessageId: MessageId.make(`turn-message-${ordinal}-${thread}`),
    ordinal,
    requestedAt: at(from),
    startedAt: status === "queued" ? null : at(from),
    completedAt: to === null ? null : at(to),
    ...extra,
  });
  const startedRun = (h: ReturnType<typeof harness>, chat?: ThreadId) =>
    Effect.gen(function* () {
      const service = yield* h.open;
      const workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      const { leadThreadId, runId } = yield* service.start({
        workflowId: workflow.id,
        task: "Build",
        ...(chat ? { chatThreadId: chat } : {}),
      });
      const turns = (thread: ThreadId, runs: ReadonlyArray<Turn>, extra = {}) =>
        h.projections.set(thread, {
          ...idleThreadProjection(liveThreadShell(thread)),
          runs: [...runs],
          ...extra,
        });
      const run = service.refresh.pipe(
        Effect.andThen(snapshot(service)),
        Effect.map((state) => state.runs[0]!),
      );
      const delegate = (from: ThreadId, title: string, child = `child-${title}`) =>
        service.delegate(
          from,
          `key-${child}`,
          { task: "Work", title, target: { model: selection.model } },
          selection,
          () => Effect.succeed(delegationResult(ThreadId.make(child))),
        );
      return { service, leadThreadId, runId, turns, run, delegate };
    });

  const continuations = [
    ["a restart", "interrupted", (cut: Turn) => ({ restartContinuationOfRunId: cut.id })],
    ["a provider retry", "failed", (cut: Turn) => ({ providerRetryContinuationOfRunId: cut.id })],
    [
      "a usage limit",
      "failed",
      (cut: Turn) => ({
        userMessageId: MessageId.make(`limit-resume:${cut.threadId}:${cut.id}:1:arm`),
      }),
    ],
    [
      "a sign-out",
      "failed",
      (cut: Turn) => ({
        userMessageId: MessageId.make(`signin-resume:${cut.threadId}:${cut.id}`),
      }),
    ],
  ] as const;
  it.effect.each(
    continuations.flatMap(([cause, ending, continuation]) =>
      [undefined, ThreadId.make("own-chat")].map(
        (chat) => [cause, chat ? "chat" : "run", ending, continuation, chat] as const,
      ),
    ),
  )("goes on after %s ended the turn of a %s's lead", ([, , ending, continuation, chat]) =>
    Effect.gen(function* () {
      const run = yield* startedRun(harness(), chat);
      const cut = turnOf(run.leadThreadId, 1, ending, 1, 2);
      run.turns(run.leadThreadId, [cut]);
      expect((yield* run.run).status).toBe(ending === "failed" ? "failed" : "cancelled");
      run.turns(run.leadThreadId, [
        cut,
        turnOf(run.leadThreadId, 2, "running", 3, null, continuation(cut)),
      ]);
      yield* run.delegate(run.leadThreadId, "worker");
      const again = yield* run.run;
      expect(again).toMatchObject({ status: "running", completedAt: null });
      expect(again.agents.map((a) => a.nodeId)).toEqual(["lead", "worker"]);
      // The drawing still holds.
      const offPlan = yield* run.delegate(run.leadThreadId, "worker", "second").pipe(Effect.flip);
      expect(offPlan).toMatchObject({ message: expect.stringContaining("count is full") });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(continuations)(
    "is at work again after %s in a chat's own lead, before it hands out anything",
    ([, ending, continuation]) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const chat = ThreadId.make("own-chat");
        const h = harness([], Stream.fromQueue(events));
        const run = yield* startedRun(
          { ...h, open: Effect.provideService(h.openScoped, Scope.Scope, yield* Effect.scope) },
          chat,
        );
        const cut = turnOf(chat, 1, ending, 1, 2);
        run.turns(chat, [cut]);
        expect((yield* run.run).completedAt).not.toBeNull();
        const next = turnOf(chat, 2, "running", 3, null, continuation(cut));
        run.turns(chat, [cut, next]);
        yield* Queue.offer(events, {
          id: EventId.make("event-goes-on"),
          type: "run.updated",
          threadId: chat,
          occurredAt: at(3),
          payload: next,
        });
        yield* TestClock.adjust("10 seconds");
        yield* run.service.subscribe().pipe(
          Stream.filter((state) => state.runs[0]!.status === "running"),
          Stream.runHead,
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("goes on after a restart when a subagent of the lead is back first", () =>
    Effect.gen(function* () {
      const run = yield* startedRun(harness());
      run.turns(run.leadThreadId, [turnOf(run.leadThreadId, 1, "running", 1)]);
      const worker = ThreadId.make("child-worker");
      yield* run.delegate(run.leadThreadId, "worker");
      const cut = turnOf(worker, 1, "interrupted", 1, 2);
      run.turns(run.leadThreadId, [turnOf(run.leadThreadId, 1, "interrupted", 1, 2)]);
      run.turns(worker, [cut]);
      expect((yield* run.run).status).toBe("cancelled");
      run.turns(worker, [
        cut,
        turnOf(worker, 2, "running", 3, null, { restartContinuationOfRunId: cut.id }),
      ]);
      yield* run.delegate(worker, "helper");
      expect((yield* run.run).agents.map((a) => a.nodeId)).toEqual(["lead", "worker", "helper"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("goes on when the user answers a lead that ended its turn with a question", () =>
    Effect.gen(function* () {
      const run = yield* startedRun(harness());
      const asked = turnOf(run.leadThreadId, 1, "completed", 1, 2);
      run.turns(run.leadThreadId, [asked]);
      expect((yield* run.run).status).toBe("completed");
      run.turns(run.leadThreadId, [asked, turnOf(run.leadThreadId, 2, "running", 3)]);
      yield* run.delegate(run.leadThreadId, "worker");
      expect((yield* run.run).status).toBe("running");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("goes on when the user stops the run and then writes to its lead", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(at(5)));
      const run = yield* startedRun(harness());
      const first = turnOf(run.leadThreadId, 1, "running", 1);
      run.turns(run.leadThreadId, [first]);
      yield* run.service.mutate({ type: "cancelRun", runId: run.runId });
      // The stopped turn may still try to hand out work.
      const refused = yield* run.delegate(run.leadThreadId, "worker").pipe(Effect.flip);
      expect(refused).toMatchObject({ message: "Workflow run has ended." });
      expect((yield* run.run).status).toBe("cancelled");
      run.turns(run.leadThreadId, [
        turnOf(run.leadThreadId, 1, "interrupted", 1, 5),
        turnOf(run.leadThreadId, 2, "running", 6),
      ]);
      yield* run.delegate(run.leadThreadId, "worker");
      const again = yield* run.run;
      expect(again.status).toBe("running");
      expect(again.agents.map((a) => a.status)).toEqual(["running", "running"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("lets a chat send its own subagents again after the run in it was stopped", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(at(5)));
      const run = yield* startedRun(harness(), ThreadId.make("own-chat"));
      const own = () =>
        run.service.delegate(
          run.leadThreadId,
          "own",
          { task: "Something else", target: { model: "another-model" } },
          selection,
          () => Effect.succeed(delegationResult(ThreadId.make("own-child"))),
        );
      run.turns(run.leadThreadId, [turnOf(run.leadThreadId, 1, "running", 1)]);
      yield* run.run;
      yield* run.service.mutate({ type: "cancelRun", runId: run.runId });
      // The stopped turn may still try to hand out work.
      expect(yield* own().pipe(Effect.flip)).toMatchObject({ message: "Workflow run has ended." });
      run.turns(run.leadThreadId, [
        turnOf(run.leadThreadId, 1, "interrupted", 1, 5),
        turnOf(run.leadThreadId, 2, "running", 6),
      ]);
      expect((yield* own()).childThreadId).toBe("own-child");
      expect(yield* run.run).toMatchObject({ status: "cancelled", agents: [{ nodeId: "lead" }] });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("stops a run again after its lead went on", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(at(5)));
      const h = harness();
      const run = yield* startedRun(h);
      run.turns(run.leadThreadId, [turnOf(run.leadThreadId, 1, "running", 1)]);
      yield* run.service.mutate({ type: "cancelRun", runId: run.runId });
      run.turns(run.leadThreadId, [
        turnOf(run.leadThreadId, 1, "interrupted", 1, 5),
        turnOf(run.leadThreadId, 2, "running", 6),
      ]);
      yield* run.delegate(run.leadThreadId, "worker");
      expect((yield* run.run).status).toBe("running");
      run.turns(ThreadId.make("child-worker"), []);
      yield* TestClock.setTime(DateTime.toEpochMillis(at(7)));
      yield* run.service.mutate({ type: "cancelRun", runId: run.runId });
      expect(h.interrupted).toEqual([run.leadThreadId, run.leadThreadId, "child-worker"]);
      expect((yield* run.run).status).toBe("cancelled");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "takes a run back out of a busy chat's queue and leaves the chat's own turn alone",
    () =>
      Effect.gen(function* () {
        const h = harness();
        const run = yield* startedRun(h, ThreadId.make("busy-chat"));
        const start = turnOf(run.leadThreadId, 2, "queued", 2, null, {
          userMessageId: MessageId.make(`workflow:${run.runId}`),
        });
        run.turns(run.leadThreadId, [turnOf(run.leadThreadId, 1, "running", 1), start]);
        yield* run.service.mutate({ type: "cancelRun", runId: run.runId });
        expect(h.interrupted).toEqual([]);
        expect(
          h.dispatched.filter((command) => command.type === "queued-run.cancel"),
        ).toMatchObject([{ threadId: run.leadThreadId, runId: start.id }]);
        expect((yield* run.run).status).toBe("cancelled");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("stops an agent whose task is done while its own subagent still works", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(at(5)));
      const h = harness();
      const run = yield* startedRun(h);
      const worker = ThreadId.make("child-worker"),
        helper = ThreadId.make("child-helper");
      const tasks = (from: ThreadId, child: ThreadId, status: "completed" | "running") => ({
        subagents: [taskProjection(from, child, status)],
      });
      run.turns(run.leadThreadId, [turnOf(run.leadThreadId, 1, "running", 1)]);
      yield* run.delegate(run.leadThreadId, "worker");
      run.turns(worker, [turnOf(worker, 1, "running", 1)]);
      yield* run.delegate(worker, "helper");
      run.turns(run.leadThreadId, [turnOf(run.leadThreadId, 1, "running", 1)], {
        ...tasks(run.leadThreadId, worker, "completed"),
      });
      run.turns(worker, [turnOf(worker, 1, "completed", 1, 2)], tasks(worker, helper, "running"));
      run.turns(helper, [turnOf(helper, 1, "running", 1)]);
      expect((yield* run.run).agents.map((a) => a.status)).toEqual([
        "running",
        "waiting",
        "running",
      ]);
      yield* run.service.mutate({ type: "cancelRun", runId: run.runId });
      expect(h.interrupted).toEqual([run.leadThreadId, worker, helper]);
      expect((yield* run.run).agents.map((a) => a.status)).toEqual([
        "cancelled",
        "cancelled",
        "cancelled",
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("leaves the chat to its user once a run ended, and takes a drawn box up again", () =>
    Effect.gen(function* () {
      const run = yield* startedRun(harness(), ThreadId.make("own-chat"));
      const start = turnOf(run.leadThreadId, 1, "interrupted", 1, 2);
      run.turns(run.leadThreadId, [start]);
      yield* run.run;
      run.turns(run.leadThreadId, [start, turnOf(run.leadThreadId, 2, "running", 3)]);
      const own = yield* run.service.delegate(
        run.leadThreadId,
        "own",
        { task: "Something else", target: { model: "another-model" } },
        selection,
        (input) => {
          expect(input.task).toBe("Something else");
          return Effect.succeed(delegationResult(ThreadId.make("own-child")));
        },
      );
      expect(own.childThreadId).toBe("own-child");
      expect(yield* run.run).toMatchObject({ status: "cancelled", agents: [{ nodeId: "lead" }] });
      yield* run.delegate(run.leadThreadId, "worker");
      expect(yield* run.run).toMatchObject({
        status: "running",
        agents: [{ nodeId: "lead" }, { nodeId: "worker" }],
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps the lead at work beside a queued message and after one is taken back", () =>
    Effect.gen(function* () {
      const run = yield* startedRun(harness());
      const working = turnOf(run.leadThreadId, 1, "running", 1);
      run.turns(run.leadThreadId, [working, turnOf(run.leadThreadId, 2, "queued", 2)]);
      expect((yield* run.run).agents[0]!.status).toBe("running");
      // A subagent's question that the user answered first.
      run.turns(run.leadThreadId, [
        working,
        turnOf(run.leadThreadId, 2, "cancelled", 2, 3, { startedAt: null }),
      ]);
      expect((yield* run.run).status).toBe("running");
      yield* run.delegate(run.leadThreadId, "worker");
      // Stop leaves the queue to the user.
      run.turns(run.leadThreadId, [
        turnOf(run.leadThreadId, 1, "interrupted", 1, 4),
        turnOf(run.leadThreadId, 2, "queued", 2, null, { queueHeld: true }),
      ]);
      expect((yield* run.run).agents[0]!.status).toBe("interrupted");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not take over a chat before the run's own message starts there", () =>
    Effect.gen(function* () {
      const run = yield* startedRun(harness(), ThreadId.make("busy-chat"));
      run.turns(run.leadThreadId, [
        turnOf(run.leadThreadId, 1, "running", 1),
        turnOf(run.leadThreadId, 2, "queued", 2, null, {
          userMessageId: MessageId.make(`workflow:${run.runId}`),
        }),
      ]);
      expect((yield* run.run).status).toBe("starting");
      yield* run.service.delegate(
        run.leadThreadId,
        "before",
        { task: "Earlier work", target: { model: "another-model" } },
        selection,
        () => Effect.succeed(delegationResult(ThreadId.make("earlier-child"))),
      );
      expect((yield* run.run).agents).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("clears the workflow lead's usage wait when its turn resumes", () =>
    Effect.gen(function* () {
      const run = yield* startedRun(harness());
      const lead = run.leadThreadId;
      const cut = turnOf(lead, 1, "failed", 1, 2);
      run.turns(lead, [cut], {
        thread: {
          ...idleThreadProjection(liveThreadShell(lead)).thread,
          limitRecovery: { runId: cut.id, resetAt: DateTime.formatIso(at(3)), autoResume: true },
        },
      });
      expect((yield* run.run).agents[0]).toMatchObject({
        status: "waiting",
        progress: "Out of usage. Goes on by itself after the reset.",
      });
      const resumed = turnOf(lead, 2, "running", 3, null, {
        userMessageId: MessageId.make(`limit-resume:${lead}:${cut.id}:1:arm`),
      });
      run.turns(lead, [cut, resumed]);
      const active = yield* run.run;
      expect(active.status).toBe("running");
      expect(active.agents[0]?.progress).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("waits for a wake the lead is still owed and for a subagent out of usage", () =>
    Effect.gen(function* () {
      const run = yield* startedRun(harness());
      const worker = ThreadId.make("child-worker");
      const lead = turnOf(run.leadThreadId, 1, "completed", 1, 2);
      run.turns(run.leadThreadId, [turnOf(run.leadThreadId, 1, "running", 1)]);
      yield* run.delegate(run.leadThreadId, "worker");
      const task = taskProjection(run.leadThreadId, worker);
      const pause = { resetAt: "2026-11-06T17:00:00.000Z", planName: "Codex Pro" };
      const limited = turnOf(worker, 1, "failed", 1, 3);
      const child = idleThreadProjection(liveThreadShell(worker));
      run.turns(run.leadThreadId, [lead], { subagents: [{ ...task, usageLimitPause: pause }] });
      run.turns(worker, [limited], {
        thread: {
          ...child.thread,
          limitRecovery: {
            runId: limited.id,
            resetAt: pause.resetAt,
            autoResume: true,
            delegated: pause,
          },
        },
      });
      const paused = yield* run.run;
      expect(paused.status).toBe("waiting");
      expect(paused.agents[1]).toMatchObject({
        status: "waiting",
        progress: "Out of usage. Goes on by itself after the reset.",
      });
      // The result is saved, the lead's wake is not queued yet.
      run.turns(run.leadThreadId, [lead], {
        subagents: [
          {
            ...taskProjection(run.leadThreadId, worker, "completed"),
            completionDelivery: { state: "pending" },
          },
        ],
      });
      run.turns(worker, [
        limited,
        turnOf(worker, 2, "completed", 4, 5, { delegatedLimitContinuationOfRunId: limited.id }),
      ]);
      const owed = yield* run.run;
      expect(owed.status).toBe("waiting");
      expect(owed.agents[1]!.status).toBe("completed");
      expect(owed.agents[1]!.progress).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("an agent stopped while it waited for its plan no longer says it goes on", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(at(5)));
      const run = yield* startedRun(harness());
      const worker = ThreadId.make("child-worker");
      yield* run.delegate(run.leadThreadId, "worker");
      const pause = { resetAt: "2026-11-06T17:00:00.000Z", planName: "Codex Pro" };
      const wait = (threadId: ThreadId, taskId?: ThreadId) => {
        const limited = turnOf(threadId, 1, "failed", 1, 3);
        run.turns(threadId, [limited], {
          ...(taskId
            ? { subagents: [{ ...taskProjection(threadId, taskId), usageLimitPause: pause }] }
            : {}),
          thread: {
            ...idleThreadProjection(liveThreadShell(threadId)).thread,
            limitRecovery: { runId: limited.id, resetAt: pause.resetAt, autoResume: true },
          },
        });
      };
      wait(run.leadThreadId, worker);
      wait(worker);
      const goesOn = "Out of usage. Goes on by itself after the reset.";
      expect((yield* run.run).agents.map((agent) => agent.progress)).toEqual([goesOn, goesOn]);
      yield* run.service.mutate({ type: "cancelRun", runId: run.runId });
      for (const agents of [(yield* run.run).agents, (yield* run.run).agents])
        expect(agents.map((agent) => [agent.status, agent.progress])).toEqual([
          ["cancelled", undefined],
          ["cancelled", undefined],
        ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "a stopped run whose agent could not be stopped does not hold the chat's next run",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(at(5)));
        const h = harness();
        const chat = ThreadId.make("own-chat");
        const first = yield* startedRun(h, chat);
        const worker = ThreadId.make("child-worker");
        first.turns(chat, [turnOf(chat, 1, "running", 1)]);
        yield* first.run;
        yield* first.delegate(chat, "worker");
        first.turns(worker, [turnOf(worker, 1, "running", 1)]);
        h.interruptFailures.add(worker);
        yield* first.service.mutate({ type: "cancelRun", runId: first.runId }).pipe(Effect.exit);
        first.turns(chat, [turnOf(chat, 1, "interrupted", 1, 5), turnOf(chat, 2, "running", 6)]);
        const { runId } = yield* first.service.start({
          workflowId: workflowFixture().id,
          task: "Build it again",
          chatThreadId: chat,
        });
        first.turns(chat, [
          turnOf(chat, 1, "interrupted", 1, 5),
          turnOf(chat, 2, "running", 6, null, {
            userMessageId: MessageId.make(`workflow:${runId}`),
          }),
        ]);
        yield* first.delegate(chat, "worker", "second-worker");
        const { runs } = yield* snapshot(first.service);
        expect(runs.map((run) => [run.id, run.agents.map((a) => a.threadId)])).toEqual([
          [runId, [chat, "second-worker"]],
          [first.runId, [chat, worker]],
        ]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("a second workflow in the lead's chat keeps its own agents, not the first run's", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(at(5)));
      const first = yield* startedRun(harness());
      const chat = first.leadThreadId;
      const stopped = turnOf(chat, 1, "failed", 1, 2);
      first.turns(chat, [stopped]);
      expect((yield* first.run).status).toBe("failed");
      first.turns(chat, [stopped, turnOf(chat, 2, "running", 6)]);
      const { runId } = yield* first.service.start({
        workflowId: workflowFixture().id,
        task: "Build it again",
        chatThreadId: chat,
      });
      first.turns(chat, [
        stopped,
        turnOf(chat, 2, "running", 6, null, { userMessageId: MessageId.make(`workflow:${runId}`) }),
      ]);
      yield* first.delegate(chat, "worker");
      yield* first.service.refresh;
      const { runs } = yield* snapshot(first.service);
      expect(runs.map((run) => [run.id, run.status, run.agents.map((a) => a.nodeId)])).toEqual([
        [runId, "running", ["lead", "worker"]],
        [first.runId, "failed", ["lead"]],
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "a refused Try again leaves the agent as it was and nothing to run after a restart",
    () =>
      Effect.gen(function* () {
        const h = harness();
        const run = yield* startedRun(h);
        run.turns(run.leadThreadId, [turnOf(run.leadThreadId, 1, "failed", 1, 2)]);
        const before = yield* run.run;
        h.launchFailure.current = new ThreadManagementProviderInstanceDisabledError({
          projectId: liveThreadShell(run.leadThreadId).projectId,
          instanceId: selection.instanceId,
        });
        const refused = yield* run.service
          .mutate({ type: "retryAgent", runId: run.runId, threadId: run.leadThreadId })
          .pipe(Effect.flip);
        expect(refused.message).toBe(
          "This agent's account is turned off. Turn it on, then try again.",
        );
        expect(yield* run.run).toMatchObject({
          status: "failed",
          leadThreadId: run.leadThreadId,
          agents: before.agents,
        });
        h.launchFailure.current = undefined;
        const restored = yield* h.openScoped;
        yield* restored.refresh;
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
        expect(h.launches).toHaveLength(1);
        yield* restored.mutate({
          type: "retryAgent",
          runId: run.runId,
          threadId: run.leadThreadId,
        });
        expect(h.launches).toHaveLength(2);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["a start", "Try again"] as const)(
    "%s cut by a crash and refused at the next start shows as failed and can be tried again",
    (what) =>
      Effect.gen(function* () {
        const h = harness();
        const service = yield* h.open;
        const workflow = workflowFixture();
        yield* service.mutate({ type: "save", workflow });
        const crash = Effect.die("the server ends here");
        if (what === "a start") {
          h.launchCrash.current = crash;
          yield* service.start({ workflowId: workflow.id, task: "Build" }).pipe(Effect.exit);
        } else {
          const { runId, leadThreadId } = yield* service.start({
            workflowId: workflow.id,
            task: "Build",
          });
          h.projections.set(leadThreadId, {
            ...idleThreadProjection(liveThreadShell(leadThreadId)),
            runs: [runProjection(leadThreadId, "failed")],
          });
          yield* service.refresh;
          h.launchCrash.current = crash;
          yield* service
            .mutate({ type: "retryAgent", runId, threadId: leadThreadId })
            .pipe(Effect.exit);
        }
        h.launchCrash.current = undefined;
        const launchedBefore = h.launches.length;
        h.launchFailure.current = new ThreadManagementProviderInstanceDisabledError({
          projectId: liveThreadShell(ThreadId.make("any")).projectId,
          instanceId: selection.instanceId,
        });

        const restored = yield* h.openScoped;
        for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
        yield* restored.refresh;
        const failed = (yield* snapshot(restored)).runs[0]!;
        expect(failed.status).toBe("failed");
        expect(failed.agents.at(-1)!.status).toBe("failed");
        expect(failed.completedAt).not.toBeNull();

        // The account is back: nothing starts by itself, and Try again does.
        h.launchFailure.current = undefined;
        const later = yield* h.openScoped;
        for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
        expect(h.launches).toHaveLength(launchedBefore);
        yield* later.mutate({
          type: "retryAgent",
          runId: failed.id,
          threadId: failed.agents.at(-1)!.threadId,
        });
        expect(h.launches).toHaveLength(launchedBefore + 1);
        expect((yield* snapshot(later)).runs[0]!.status).not.toBe("failed");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("starts in a chat without a project, whose own folder is not a worktree", () =>
    Effect.gen(function* () {
      const h = harness();
      const chat = ThreadId.make("no-project-chat");
      const base = idleThreadProjection(liveThreadShell(chat));
      h.projections.set(chat, {
        ...base,
        thread: { ...base.thread, worktreePath: "/test/scratch/2026-11-07-build" },
      });
      const run = yield* startedRun(h, chat);
      expect(run.leadThreadId).toBe(chat);
      expect(h.dispatched.map((command) => command.type)).toEqual(["message.dispatch"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("rejects concurrent count overflow and releases failed reservations", () =>
    Effect.gen(function* () {
      const h = harness(),
        service = yield* h.open,
        workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      const { leadThreadId } = yield* service.start({ workflowId: workflow.id, task: "Work" });
      const entered = yield* Deferred.make<void>(),
        release = yield* Deferred.make<void>();
      const input = { task: "Work", target: { model: selection.model } };
      const pending = yield* service
        .delegate(leadThreadId, "one", input, selection, (_adjusted, record) =>
          Effect.gen(function* () {
            expect(record?.plan).not.toContain("lead brief");
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
            return delegationResult(ThreadId.make("first"));
          }),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const overflow = yield* service
        .delegate(leadThreadId, "two", input, selection, () =>
          Effect.succeed(delegationResult(ThreadId.make("other"))),
        )
        .pipe(Effect.result);
      expect(overflow._tag).toBe("Failure");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(pending);
      const second = yield* service.start({ workflowId: workflow.id, task: "Again" });
      yield* service
        .delegate(second.leadThreadId, "fail", input, selection, () => Effect.fail("failed"))
        .pipe(Effect.result);
      yield* service.delegate(second.leadThreadId, "retry", input, selection, () =>
        Effect.succeed(delegationResult(ThreadId.make("retry"))),
      );
      expect((yield* snapshot(service)).runs[0]!.agents).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "streams waiting, running, progress and completion from persisted run and lineage records",
    () =>
      Effect.gen(function* () {
        const h = harness(),
          service = yield* h.open,
          workflow = workflowFixture();
        yield* service.mutate({ type: "save", workflow });
        const { leadThreadId } = yield* service.start({ workflowId: workflow.id, task: "Work" });
        const child = ThreadId.make("tracking-worker");
        yield* service.delegate(
          leadThreadId,
          "tracking",
          { task: "Work", target: { model: selection.model } },
          selection,
          () => Effect.succeed(delegationResult(child, "waiting")),
        );
        const base = idleThreadProjection(liveThreadShell(leadThreadId));
        const time = DateTime.makeUnsafe("2026-11-06T12:00:00.000Z");
        const run: OrchestrationV2ThreadProjection["runs"][number] = {
          id: RunId.make("tracked"),
          threadId: leadThreadId,
          ordinal: 1,
          providerInstanceId: selection.instanceId,
          modelSelection: selection,
          providerThreadId: null,
          userMessageId: MessageId.make("tracked"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "waiting",
          requestedAt: time,
          startedAt: time,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        };
        const task: OrchestrationV2ThreadProjection["subagents"][number] = {
          id: NodeId.make("tracking-task"),
          threadId: leadThreadId,
          runId: run.id,
          parentNodeId: NodeId.make("tracking-parent"),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: selection.instanceId,
          providerThreadId: null,
          childThreadId: child,
          nativeTaskRef: null,
          prompt: "Work",
          title: "worker",
          model: selection.model,
          status: "waiting",
          progress: "Reading the files",
          result: null,
          startedAt: time,
          completedAt: null,
          updatedAt: time,
        };
        h.projections.set(leadThreadId, { ...base, runs: [run], subagents: [task] });
        yield* service.refresh;
        expect((yield* snapshot(service)).runs[0]!.status).toBe("waiting");
        expect((yield* snapshot(service)).runs[0]!.agents[1]!.progress).toBe("Reading the files");
        h.projections.set(leadThreadId, {
          ...base,
          runs: [{ ...run, status: "running" }],
          subagents: [task],
        });
        yield* service.refresh;
        expect((yield* snapshot(service)).runs[0]!.status).toBe("running");
        // The lead ends its turn while its child works: the run stays open.
        h.projections.set(leadThreadId, {
          ...base,
          runs: [{ ...run, status: "completed", completedAt: time }],
          subagents: [{ ...task, status: "running" }],
        });
        yield* service.refresh;
        expect((yield* snapshot(service)).runs[0]).toMatchObject({
          status: "running",
          agents: [
            expect.objectContaining({ status: "waiting", completedAt: null }),
            expect.anything(),
          ],
        });
        // The child's turn ended too, but its own subagent still works.
        const childBase = idleThreadProjection(liveThreadShell(child));
        h.projections.set(child, {
          ...childBase,
          runs: [{ ...run, threadId: child, status: "completed", completedAt: time }],
          subagents: [{ ...task, threadId: child, childThreadId: ThreadId.make("grandchild") }],
        });
        h.projections.set(leadThreadId, {
          ...base,
          runs: [{ ...run, status: "completed", completedAt: time }],
          subagents: [{ ...task, status: "completed", completedAt: time }],
        });
        yield* service.refresh;
        expect((yield* snapshot(service)).runs[0]!.status).toBe("waiting");
        h.projections.delete(child);
        h.projections.set(leadThreadId, {
          ...base,
          runs: [{ ...run, status: "completed", completedAt: time }],
          subagents: [{ ...task, status: "completed", completedAt: time }],
        });
        const complete = yield* service.subscribe().pipe(
          Stream.filter((s) => s.runs[0]?.status === "completed"),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* service.refresh;
        const observed = yield* Fiber.join(complete);
        expect(Option.getOrThrow(observed).runs[0]!.agents[0]).toMatchObject({
          status: "completed",
          completedAt: "2026-11-06T12:00:00.000Z",
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "names untitled and agent-saved workflows like chats, never a name the user typed",
    () =>
      Effect.gen(function* () {
        const h = harness(["**Fizzbuzz Relay Team.**", "Parser Review Crew"]),
          service = yield* h.openScoped;
        // Naming waits for edits to pause; let the forked wait start, then pass it.
        const pause = Effect.gen(function* () {
          for (let i = 0; i < 5; i++) yield* Effect.yieldNow;
          yield* TestClock.adjust("5 seconds");
          for (let i = 0; i < 5; i++) yield* Effect.yieldNow;
        });
        const untitled = { ...workflowFixture(), name: "Untitled workflow" };
        // Saving the new name writes a real file; wait for the state, not a fixed time.
        const named = (name: string) =>
          service.subscribe().pipe(
            Stream.map((state) => state.workflows.find((w) => w.name === name)),
            Stream.filter((w) => w !== undefined),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
            Effect.timeout("30 seconds"),
          );
        yield* service.mutate({ type: "save", workflow: untitled });
        yield* pause;
        const renamed = yield* named("Fizzbuzz Relay Team").pipe(TestClock.withLive);
        expect(h.prompts.at(-1)).toContain("Name this saved team of AI agents");
        // The user renames it: theirs from now on, even after more edits.
        yield* service.mutate({
          type: "save",
          workflow: { ...renamed, name: "My team", description: "x" },
        });
        yield* pause;
        expect((yield* snapshot(service)).workflows[0]!.name).toBe("My team");
        expect(h.prompts).toHaveLength(1);
        // An agent's new workflow: its long name is only a seed.
        const fromAgent = {
          ...workflowFixture(),
          id: WorkflowId.make("wf_agent"),
          name: "Opus lead with Sol managers and Haiku subagents",
        };
        yield* service.mutate({ type: "save", workflow: fromAgent });
        yield* service.agentSaved(fromAgent.id, undefined);
        yield* pause;
        expect((yield* named("Parser Review Crew").pipe(TestClock.withLive)).id).toBe(fromAgent.id);
        // An agent re-saving the user's workflow keeps the user's name.
        yield* service.agentSaved(untitled.id, "My team");
        yield* pause;
        expect(h.prompts).toHaveLength(2);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("cancels a child whose creation commits while cancellation is in flight", () =>
    Effect.gen(function* () {
      const h = harness(),
        service = yield* h.open,
        workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      const { leadThreadId, runId } = yield* service.start({
        workflowId: workflow.id,
        task: "Work",
      });
      const entered = yield* Deferred.make<void>(),
        release = yield* Deferred.make<void>(),
        child = ThreadId.make("late-child");
      const creating = yield* service
        .delegate(
          leadThreadId,
          "late",
          { task: "Work", target: { model: selection.model } },
          selection,
          () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
              h.projections.set(child, idleThreadProjection(liveThreadShell(child)));
              return delegationResult(child);
            }),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* service.mutate({ type: "cancelRun", runId });
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(creating);
      expect(new Set(h.interrupted)).toEqual(new Set([leadThreadId, child]));
      expect(
        (yield* snapshot(service)).runs[0]!.agents.every((a) => a.status === "cancelled"),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not publish a state whose atomic write failed", () =>
    Effect.gen(function* () {
      const h = harness(),
        service = yield* h.open,
        fs = yield* FileSystem.FileSystem,
        config = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(`${config.stateDir}/workflows.json`);
      const result = yield* service
        .mutate({ type: "save", workflow: workflowFixture() })
        .pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect((yield* snapshot(service)).workflows).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "uses the server switch and applies setting changes without polling client storage",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem,
          config = yield* ServerConfig.ServerConfig;
        yield* fs.writeFileString(`${config.stateDir}/client-settings.json`, "not JSON");
        const change = yield* Deferred.make<void>(),
          delivered = yield* Deferred.make<void>();
        const h = harness(
          [],
          Stream.never,
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, workflowsBeta: false }),
            subscribeChanges: Effect.succeed(
              Stream.fromEffect(Deferred.await(change)).pipe(
                Stream.map(() => ({ ...DEFAULT_SERVER_SETTINGS, workflowsBeta: true })),
                Stream.ensuring(Deferred.succeed(delivered, undefined)),
              ),
            ),
          }),
        );
        const service = yield* h.openScoped;
        expect(workflowsBetaEnabled()).toBe(false);
        yield* service.mutate({ type: "save", workflow: workflowFixture() });
        expect(
          (yield* service
            .start({ workflowId: workflowFixture().id, task: "Build" })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect(h.launches).toHaveLength(0);
        yield* Deferred.succeed(change, undefined);
        yield* Deferred.await(delivered);
        expect(workflowsBetaEnabled()).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("doesn't call a lead's per-chat scratch folder a worktree", () =>
    Effect.gen(function* () {
      const h = harness(),
        service = yield* h.open,
        workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      const { leadThreadId } = yield* service.start({ workflowId: workflow.id, task: "Build" });
      const base = idleThreadProjection(liveThreadShell(leadThreadId));
      h.projections.set(leadThreadId, {
        ...base,
        thread: { ...base.thread, worktreePath: "/test/scratch/2026-11-07-build" },
      });
      yield* service.refresh;
      const run = (yield* snapshot(service)).runs[0]!;
      expect(run.diagnostics?.map((d) => d.kind) ?? []).not.toContain("placement");
      expect(run.agents.find((a) => a.threadId === leadThreadId)?.isolation).toBe("shared");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("exposes observed model and workspace differences in run state", () =>
    Effect.gen(function* () {
      const h = harness(),
        service = yield* h.open,
        workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      const { leadThreadId } = yield* service.start({ workflowId: workflow.id, task: "Build" });
      const base = idleThreadProjection(liveThreadShell(leadThreadId));
      h.projections.set(leadThreadId, {
        ...base,
        thread: {
          ...base.thread,
          modelSelection: { ...selection, model: "different-model" },
          worktreePath: "/test/isolated",
        },
      });
      yield* service.refresh;
      expect((yield* snapshot(service)).runs[0]!.diagnostics?.map((d) => d.kind)).toEqual(
        expect.arrayContaining(["model", "placement"]),
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("refreshes only the indexed run affected by a thread event", () =>
    Effect.gen(function* () {
      const event =
        yield* Deferred.make<
          Stream.Success<Threads.ThreadManagementService["Service"]["streamDomainEvents"]>
        >();
      const h = harness([], Stream.fromEffect(Deferred.await(event))),
        service = yield* h.openScoped;
      const workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      const first = yield* service.start({ workflowId: workflow.id, task: "First" });
      const second = yield* service.start({ workflowId: workflow.id, task: "Second" });
      const time = DateTime.makeUnsafe("2026-11-06T12:00:00.000Z");
      const run: OrchestrationV2ThreadProjection["runs"][number] = {
        id: RunId.make("event-run"),
        threadId: first.leadThreadId,
        ordinal: 1,
        providerInstanceId: selection.instanceId,
        modelSelection: selection,
        providerThreadId: null,
        userMessageId: MessageId.make("event-message"),
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: time,
        startedAt: time,
        completedAt: time,
        checkpointId: null,
        contextHandoffId: null,
      };
      const base = idleThreadProjection(liveThreadShell(first.leadThreadId));
      h.projections.set(first.leadThreadId, { ...base, runs: [run] });
      h.recordReads.length = 0;
      const changed = yield* service.subscribe().pipe(
        Stream.filter((s) => s.runs.find((r) => r.id === first.runId)?.status === "completed"),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Deferred.succeed(event, {
        id: EventId.make("workflow-event"),
        type: "run.updated",
        threadId: first.leadThreadId,
        occurredAt: time,
        payload: run,
      });
      yield* Fiber.join(changed);
      expect(h.recordReads).toEqual([first.leadThreadId]);
      expect(h.recordReads).not.toContain(second.leadThreadId);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "keeps policy ownership when terminal history is full and while a cancelled run still has live agents",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem,
          config = yield* ServerConfig.ServerConfig;
        const active = {
          ...runFixture(),
          id: WorkflowRunId.make("old-active"),
          status: "cancelled" as const,
        };
        const history = Array.from({ length: 205 }, (_, i) => ({
          ...runFixture(),
          id: WorkflowRunId.make(`history-${i}`),
          status: "completed" as const,
          agents: [],
        }));
        yield* fs.writeFileString(
          `${config.stateDir}/workflows.json`,
          JSON.stringify({ version: 1, workflows: [], runs: [...history, active] }),
        );
        const h = harness(),
          service = yield* h.open;
        expect((yield* snapshot(service)).runs).toHaveLength(201);
        yield* service.mutate({ type: "deleteRun", runId: active.id });
        expect((yield* snapshot(service)).runs.some((r) => r.id === active.id)).toBe(true);
        const stored = JSON.parse(yield* fs.readFileString(`${config.stateDir}/workflows.json`));
        expect(stored.activeRuns.map((run: { id: string }) => run.id)).toEqual([active.id]);
        expect(stored.runs).toHaveLength(200);
        expect(stored.runs.some((run: { id: string }) => run.id === active.id)).toBe(false);
        let executed = false;
        const denied = yield* service
          .delegate(active.leadThreadId, "closed", { task: "Off plan" }, selection, () =>
            Effect.sync(() => {
              executed = true;
              return delegationResult(ThreadId.make("never"));
            }),
          )
          .pipe(Effect.result);
        expect(denied._tag).toBe("Failure");
        expect(executed).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("preserves unreadable storage and retries after the I/O error is repaired", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem,
        config = yield* ServerConfig.ServerConfig;
      const path = `${config.stateDir}/workflows.json`;
      // Reading a directory fails as I/O, independently of the test user's permissions.
      yield* fs.makeDirectory(path);
      const h = harness();
      const service = yield* h.open;
      const result = yield* snapshot(service).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") expect(result.failure).toMatchObject({ reason: "read" });
      expect(yield* fs.exists(`${path}.unreadable`)).toBe(false);
      expect(yield* fs.exists(path)).toBe(true);
      yield* fs.remove(path, { recursive: true });
      yield* fs.writeFileString(
        path,
        JSON.stringify({ version: 1, workflows: [workflowFixture()], runs: [] }),
      );
      expect((yield* snapshot(service)).workflows).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("a chat outside workflows gets its subagents while the file cannot be read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem,
        config = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(`${config.stateDir}/workflows.json`);
      const service = yield* harness().open;
      const child = delegationResult(ThreadId.make("own-child"));
      const delegate = (context?: OrchestrationMessageContext) =>
        service.delegate(
          ThreadId.make("own-chat"),
          "own",
          { task: "Something" },
          selection,
          () => Effect.succeed(child),
          context,
        );
      expect(yield* delegate()).toEqual(child);
      // A turn that a workflow asked for is held to its drawing, which is in that file.
      const refused = yield* delegate({ version: 1, records: [] }).pipe(Effect.flip);
      expect(refused).toMatchObject({ reason: "read" });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["by its message", "by its task"] as const)(
    "a workflow's agent gets no plain subagents while the file cannot be read (%s)",
    (known) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem,
          config = yield* ServerConfig.ServerConfig;
        const h = harness();
        const before = yield* h.open;
        const workflow = workflowFixture();
        yield* before.mutate({ type: "save", workflow });
        const agent = ThreadId.make("workflow-lead");
        const asked =
          known === "by its message"
            ? (yield* before.start({ workflowId: workflow.id, task: "Build" }),
              h.launches[0]!.initialMessage!)
            : { text: `Build\n\n${compactWorkflowPlan(workflow, workflow.rootNodeId!)}` };
        const file = `${config.stateDir}/workflows.json`;
        yield* fs.remove(file);
        yield* fs.makeDirectory(file);
        const chat = idleThreadProjection(liveThreadShell(agent));
        h.projections.set(agent, {
          ...chat,
          messages: [
            {
              id: MessageId.make("asked"),
              threadId: agent,
              runId: RunId.make("run-1"),
              nodeId: null,
              role: "user",
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "server",
              createdAt: testTime,
              updatedAt: testTime,
              ...asked,
            } as OrchestrationV2ThreadProjection["messages"][number],
          ],
        });
        // The server restarted, and something else than the workflow's message woke the agent.
        const service = yield* h.open;
        const refused = yield* service
          .delegate(agent, "own", { task: "Something" }, selection, () =>
            Effect.succeed(delegationResult(ThreadId.make("plain-child"))),
          )
          .pipe(Effect.flip);
        expect(refused).toMatchObject({ reason: "read" });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("goes on with a start cut by a crash once the file can be read again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem,
        config = yield* ServerConfig.ServerConfig;
      const file = `${config.stateDir}/workflows.json`;
      const h = harness();
      const service = yield* h.open;
      const workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      h.launchCrash.current = Effect.die("the server ends here");
      yield* service.start({ workflowId: workflow.id, task: "Build" }).pipe(Effect.exit);
      h.launchCrash.current = undefined;

      yield* fs.rename(file, `${file}.away`);
      yield* fs.makeDirectory(file);
      const restored = yield* h.openScoped;
      for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
      expect(h.launches).toHaveLength(0);
      yield* fs.remove(file, { recursive: true });
      yield* fs.rename(`${file}.away`, file);
      yield* restored.refresh;
      for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
      expect(h.launches).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("a refused start shows as failed once the disk takes that note again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem,
        config = yield* ServerConfig.ServerConfig;
      const h = harness();
      const service = yield* h.open;
      const workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      h.launchCrash.current = Effect.die("the server ends here");
      yield* service.start({ workflowId: workflow.id, task: "Build" }).pipe(Effect.exit);
      h.launchCrash.current = undefined;
      h.launchFailure.current = new ThreadManagementProviderInstanceDisabledError({
        projectId: liveThreadShell(ThreadId.make("any")).projectId,
        instanceId: selection.instanceId,
      });

      const refusedSave = yield* Deferred.make<void>();
      yield* fs.chmod(config.stateDir, 0o555);
      const restored = yield* h.openScoped.pipe(
        Effect.provide(
          Logger.layer([
            Logger.make(({ message }) => {
              if (String(message).includes("Could not end a refused workflow agent."))
                Deferred.doneUnsafe(refusedSave, Effect.void);
            }),
          ]),
        ),
      );
      yield* Deferred.await(refusedSave);
      expect((yield* snapshot(restored)).runs[0]!.status).toBe("starting");
      yield* fs.chmod(config.stateDir, 0o755);
      yield* TestClock.adjust("30 seconds");
      const failed = yield* restored.subscribe().pipe(
        Stream.map((state) => state.runs[0]!),
        Stream.filter((run) => run.status !== "starting"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(failed.status).toBe("failed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "a stale workflow save cannot overwrite the winning edit or recreate a deleted drawing",
    () =>
      Effect.gen(function* () {
        const service = yield* harness().open;
        const shown = workflowFixture();
        yield* service.mutate({ type: "save", workflow: shown });
        const edit = (name: string) =>
          service.mutate({
            type: "save",
            workflow: { ...shown, name, updatedAt: "2026-11-07T00:00:00.000Z" },
            expectedUpdatedAt: shown.updatedAt,
          });
        const results = yield* Effect.all(
          [Effect.result(edit("First")), Effect.result(edit("Second"))],
          { concurrency: 2 },
        );
        expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
        const winner = (yield* snapshot(service)).workflows[0]!;
        expect(winner.name).toBe(results[0]._tag === "Success" ? "First" : "Second");
        yield* service.mutate({ type: "delete", id: shown.id });
        expect((yield* Effect.result(edit("Late")))._tag).toBe("Failure");
        expect((yield* snapshot(yield* harness().open)).workflows).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("a stale workflow deletion keeps the newer drawing on disk", () =>
    Effect.gen(function* () {
      const service = yield* harness().open;
      const shown = workflowFixture();
      const newer = { ...shown, name: "Revised", updatedAt: "2026-11-07T00:00:00.000Z" };
      yield* service.mutate({ type: "save", workflow: shown });
      yield* service.mutate({ type: "save", workflow: newer });
      const remove = (expectedUpdatedAt: string) =>
        service.mutate({ type: "delete", id: shown.id, expectedUpdatedAt });
      const stale = yield* Effect.result(remove(shown.updatedAt));
      expect((yield* snapshot(yield* harness().open)).workflows).toEqual([newer]);
      expect(stale).toMatchObject({
        _tag: "Failure",
        // The window asks which copy to keep only when it is told this.
        failure: { message: expect.stringContaining("changed"), changed: true },
      });
      yield* remove(newer.updatedAt);
      expect((yield* snapshot(service)).workflows).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("never saves over a new copy it could not read, and adopts it on retry", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const path = `${stateDir}/workflows.json`;
      const service = yield* harness().open;
      const incoming = JSON.stringify({ version: 1, workflows: [workflowFixture()], runs: [] });
      yield* fs.writeFileString(path, incoming);
      yield* fs.chmod(path, 0o000);
      const save = service.mutate({
        type: "save",
        workflow: { ...workflowFixture(), id: WorkflowId.make("new") },
      });
      const result = yield* Effect.result(save);
      yield* fs.chmod(path, 0o600);
      expect(yield* fs.readFileString(path)).toBe(incoming);
      expect(result._tag).toBe("Failure");
      yield* save;
      expect((yield* snapshot(yield* harness().open)).workflows.map((w) => w.id)).toEqual([
        "test",
        "new",
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["opening", "recovering", "saving"] as const)(
    "keeps a copy that replaces the file as the server finishes %s it",
    (during) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const path = `${stateDir}/workflows.json`;
        const incoming = `${path}.incoming`;
        const original = workflowFixture();
        const contents = (name: string) =>
          JSON.stringify({ version: 1, workflows: [{ ...original, name }], runs: [] });
        if (during === "recovering") yield* fs.makeDirectory(path);
        else if (during === "opening") yield* fs.writeFileString(path, contents("First"));
        yield* fs.writeFileString(incoming, contents("Later"));
        let replaced = false;
        const replace = Effect.gen(function* () {
          if (replaced) return;
          yield* fs.rename(incoming, path);
          replaced = true;
        });
        const service = yield* harness().open.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (file, options) =>
              fs
                .readFileString(file, options)
                .pipe(
                  Effect.tap(() => (file === path && during !== "saving" ? replace : Effect.void)),
                ),
            rename: (from, to) =>
              fs
                .rename(from, to)
                .pipe(
                  Effect.tap(() => (to === path && during === "saving" ? replace : Effect.void)),
                ),
          }),
        );
        if (during === "recovering") {
          yield* fs.remove(path, { recursive: true });
          yield* fs.writeFileString(path, contents("First"));
          yield* service.refresh;
        } else if (during === "saving") {
          yield* service.mutate({ type: "save", workflow: { ...original, name: "First" } });
        }
        expect(replaced).toBe(true);
        yield* service.mutate({
          type: "save",
          workflow: { ...original, id: WorkflowId.make("local"), name: "Local" },
        });
        expect((yield* snapshot(yield* harness().open)).workflows.map((w) => w.name)).toEqual([
          "Later",
          "Local",
        ]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a replacement that arrives while a local save is being written", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const path = `${stateDir}/workflows.json`;
      const incoming = `${path}.incoming`;
      const original = workflowFixture();
      const contents = (name: string) =>
        JSON.stringify({ version: 1, workflows: [{ ...original, name }], runs: [] });
      // A rename can replace a drawing with another of the same size in the same millisecond.
      yield* fs.writeFileString(path, contents("First"));
      yield* fs.writeFileString(incoming, contents("Later"));
      yield* fs.utimes(path, 1, 1);
      yield* fs.utimes(incoming, 1, 1);
      let replace = true;
      const service = yield* harness().open.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (file, text, options) =>
            Effect.gen(function* () {
              yield* fs.writeFileString(file, text, options);
              if (replace && file.endsWith("contents.tmp")) {
                replace = false;
                yield* fs.rename(incoming, path);
              }
            }),
        }),
      );
      const save = service.mutate({
        type: "save",
        workflow: { ...original, id: WorkflowId.make("local"), name: "Local" },
      });
      yield* save;
      expect(replace).toBe(false);
      expect((yield* snapshot(yield* harness().open)).workflows.map((w) => w.name)).toEqual([
        "Later",
        "Local",
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("adopts definitions another writer saved under it and keeps its own runs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem,
        config = yield* ServerConfig.ServerConfig;
      const path = `${config.stateDir}/workflows.json`;
      const mine = workflowFixture();
      yield* fs.writeFileString(
        path,
        JSON.stringify({ version: 1, workflows: [mine], runs: [runFixture()] }),
      );
      const service = yield* harness().open;
      const run = (yield* snapshot(service)).runs[0]!;
      // Another writer rewrites only the definitions.
      const stored = JSON.parse(yield* fs.readFileString(path));
      const edited = {
        ...mine,
        name: "Edited on the Mac",
        nodes: mine.nodes.map((node) => ({ ...node, instructions: "a new brief" })),
      };
      const fromMac = { ...mine, id: WorkflowId.make("from-mac"), name: "From the Mac" };
      yield* fs.writeFileString(path, JSON.stringify({ ...stored, workflows: [edited, fromMac] }));
      const after = yield* snapshot(service);
      expect(after.workflows.map((w) => w.name)).toEqual(["Edited on the Mac", "From the Mac"]);
      // A run keeps the snapshot it started with.
      expect(after.runs.find((r) => r.id === run.id)?.snapshot).toEqual(run.snapshot);
      // A save here writes the adopted definitions, never its older copy, beside its own runs.
      const own = { ...mine, id: WorkflowId.make("own"), name: "Made here" };
      yield* service.mutate({ type: "save", workflow: own });
      const written = JSON.parse(yield* fs.readFileString(path)) as {
        workflows: ReadonlyArray<{ name: string }>;
        runs: ReadonlyArray<{ id: string }>;
        activeRuns?: ReadonlyArray<{ id: string }>;
      };
      expect(written.workflows.map((w) => w.name)).toEqual([
        "Edited on the Mac",
        "From the Mac",
        "Made here",
      ]);
      expect([...(written.activeRuns ?? []), ...written.runs].map((r) => r.id)).toContain(run.id);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it("applies a save's own edits over definitions another writer saved meanwhile", () => {
    const base = workflowFixture();
    const workflow = (id: string, name = id) => ({ ...base, id: WorkflowId.make(id), name });
    const [a, b, c] = [workflow("a"), workflow("b"), workflow("c")];
    const adopted = [workflow("a", "a from the Mac"), b, workflow("d")];
    // Nothing edited: the other writer's definitions as they are.
    const before = [a, b, c];
    expect(Workflows.rebased(adopted, before, before)).toBe(adopted);
    // Edited c, deleted b, added e: those three; a and d as the other writer left them.
    const e = workflow("e");
    const next = [a, workflow("c", "c edited"), e];
    expect(Workflows.rebased(adopted, before, next).map((w) => w.name)).toEqual([
      "a from the Mac",
      "d",
      "c edited",
      "e",
    ]);
  });

  it.effect("recovers corrupt storage and bounds newest runs at 200", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem,
        config = yield* ServerConfig.ServerConfig;
      const path = `${config.stateDir}/workflows.json`;
      yield* fs.writeFileString(path, "bad");
      const h = harness();
      expect((yield* snapshot(yield* h.open)).runs).toEqual([]);
      expect(yield* fs.readFileString(`${path}.unreadable`)).toBe("bad");
      const run = runFixture(),
        data: WorkflowsState = {
          version: 1,
          workflows: [],
          runs: Array.from({ length: 205 }, (_, i) => ({
            ...run,
            id: WorkflowRunId.make(`run-${i}`),
            status: "completed",
            agents: run.agents.map((a) => ({ ...a, status: "completed" })),
          })),
        };
      yield* fs.writeFileString(path, JSON.stringify(data));
      const service = yield* h.open,
        state = yield* snapshot(service);
      expect(state.runs).toHaveLength(200);
      expect(state.runs[199]!.id).toBe("run-199");
      yield* service.mutate({ type: "save", workflow: workflowFixture() });
      expect(JSON.parse(yield* fs.readFileString(path)).runs).toHaveLength(200);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect(
    "stops only one branch, including its descendants, and leaves sibling admission open",
    () =>
      Effect.gen(function* () {
        const h = harness();
        const service = yield* h.open,
          source = workflowFixture();
        const workflow = {
          ...source,
          nodes: source.nodes.map((n) =>
            n.id === "worker" && n.kind === "agent"
              ? { ...n, count: { kind: "upTo" as const, max: 2 } }
              : n,
          ),
        };
        yield* service.mutate({ type: "save", workflow });
        const { runId, leadThreadId } = yield* service.start({
          workflowId: workflow.id,
          task: "Build",
        });
        const worker = ThreadId.make("stop-worker"),
          sibling = ThreadId.make("keep-worker"),
          nested = ThreadId.make("stop-nested");
        for (const [key, child] of [
          ["worker-a", worker],
          ["worker-b", sibling],
        ] as const)
          yield* service.delegate(leadThreadId, key, { task: "Work" }, selection, () =>
            Effect.succeed(delegationResult(child)),
          );
        yield* service.delegate(worker, "nested", { task: "Help" }, selection, () =>
          Effect.succeed(delegationResult(nested)),
        );
        const parent = idleThreadProjection(liveThreadShell(worker));
        h.projections.set(worker, { ...parent, subagents: [taskProjection(worker, nested)] });
        h.projections.set(nested, idleThreadProjection(liveThreadShell(nested)));
        yield* service.mutate({ type: "stopAgent", runId, threadId: worker });
        expect(h.interrupted).toEqual([worker, nested]);
        const run = (yield* snapshot(service)).runs[0]!;
        expect(run.status).not.toBe("cancelled");
        expect(run.agents.filter((a) => a.status === "cancelled").map((a) => a.threadId)).toEqual([
          worker,
          nested,
        ]);
        expect(run.agents.find((a) => a.threadId === sibling)?.status).toBe("running");
        expect(
          (yield* service
            .delegate(worker, "late", { task: "Help" }, selection, () =>
              Effect.succeed(delegationResult(ThreadId.make("forbidden"))),
            )
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect(h.dispatched.filter((c) => c.type === "message.dispatch")).toHaveLength(0);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "retries the original brief and placement in one slot, keeps history, and sends one parent notice",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(at(5)));
        const h = harness(),
          service = yield* h.open,
          workflow = workflowFixture();
        yield* service.mutate({ type: "save", workflow });
        const { runId, leadThreadId } = yield* service.start({
          workflowId: workflow.id,
          task: "Build",
        });
        const base = idleThreadProjection(liveThreadShell(leadThreadId));
        h.projections.set(leadThreadId, {
          ...base,
          runs: [runProjection(leadThreadId, "running")],
        });
        const child = ThreadId.make("original-child");
        let originalBrief = "";
        yield* service.delegate(
          leadThreadId,
          "original",
          { task: "Keep this brief", target: { model: selection.model }, isolation: "shared" },
          selection,
          (input) =>
            Effect.sync(() => {
              originalBrief = input.task;
              return delegationResult(child, "completed");
            }),
        );
        const task = taskProjection(leadThreadId, child, "completed");
        h.projections.set(leadThreadId, {
          ...base,
          runs: [runProjection(leadThreadId, "completed")],
          subagents: [task],
        });
        yield* service.refresh;
        yield* service.mutate({ type: "retryAgent", runId, threadId: child });
        yield* service.mutate({ type: "retryAgent", runId, threadId: child });
        const run = (yield* snapshot(service)).runs[0]!,
          retried = run.agents[2]!;
        expect(retried).toMatchObject({
          nodeId: "worker",
          slot: 0,
          retryOf: child,
          parentThreadId: leadThreadId,
          isolation: "shared",
          status: "running",
        });
        expect(run.agents[1]).toMatchObject({ threadId: child, status: "completed" });
        expect(h.dispatched.filter((c) => c.type === "delegated_task.request")).toEqual([
          expect.objectContaining({
            task: originalBrief,
            parentThreadId: leadThreadId,
            completionWake: "always",
            modelSelection: selection,
            context: { version: 1, records: [expect.objectContaining({ nodeId: "worker" })] },
          }),
        ]);
        expect(h.dispatched.filter((c) => c.type === "message.dispatch")).toHaveLength(1);
        expect(
          (yield* service
            .mutate({ type: "retryAgent", runId, threadId: retried.threadId })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        yield* service.mutate({ type: "stopAgent", runId, threadId: retried.threadId });
        yield* service.mutate({ type: "retryAgent", runId, threadId: retried.threadId });
        expect((yield* snapshot(service)).runs[0]!.agents[3]).toMatchObject({
          retryOf: retried.threadId,
          slot: 0,
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "persists explicit membership before launch and replays an accepted launch after a lost response",
    () =>
      Effect.gen(function* () {
        const h = harness(),
          service = yield* h.open,
          source = workflowFixture();
        const model = { ...selection, options: [{ id: "reasoningEffort", value: "low" }] };
        const workflow = {
          ...source,
          nodes: source.nodes.map((n) =>
            n.kind === "agent" && n.id === "worker" ? { ...n, model } : n,
          ),
        };
        yield* service.mutate({ type: "save", workflow });
        const { runId, leadThreadId } = yield* service.start({
          workflowId: workflow.id,
          task: "Build",
        });
        const parentRun = runProjection(leadThreadId, "running");
        const key = "durable-child",
          child = derive.delegatedTaskThread({ commandId: CommandId.make(key) });
        let context: WorkflowContextRecord | undefined;
        yield* service
          .delegate(
            leadThreadId,
            key,
            { task: "Original task", title: "Renamed task" },
            selection,
            (input, record, admit) =>
              Effect.gen(function* () {
                context = record;
                const fs = yield* FileSystem.FileSystem,
                  config = yield* ServerConfig.ServerConfig;
                const stored = JSON.parse(
                  yield* fs.readFileString(`${config.stateDir}/workflows.json`),
                );
                expect(stored.activeRuns[0].agents[1]).toMatchObject({
                  threadId: child,
                  nodeId: "worker",
                  slot: 0,
                });
                expect(stored.admissions.find((a: { key: string }) => a.key === key).launched).toBe(
                  false,
                );
                expect(record?.nodeId).toBe("worker");
                expect(input.target?.options).toEqual(model.options);
                yield* admit!({
                  type: "delegated_task.request",
                  commandId: CommandId.make(key),
                  parentThreadId: leadThreadId,
                  parentRunId: parentRun.id,
                  parentNodeId: parentRun.rootNodeId!,
                  task: input.task,
                  modelSelection: model,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  createdBy: "agent",
                  creationSource: "mcp",
                });
                return yield* Effect.fail("lost response");
              }),
          )
          .pipe(Effect.result);
        const restored = yield* h.openScoped;
        yield* restored.subscribe().pipe(
          Stream.filter((s) => s.runs.find((r) => r.id === runId)?.agents[1]?.status === "running"),
          Stream.runHead,
        );
        expect(h.dispatched.filter((c) => c.type === "delegated_task.request")).toEqual([
          expect.objectContaining({ modelSelection: model }),
        ]);
        expect((yield* snapshot(restored)).runs[0]!.agents[1]).toMatchObject({
          nodeId: "worker",
          slot: 0,
          threadId: child,
        });
        expect(context?.nodeId).toBe("worker");
        const wrong = ThreadId.make("unmapped-same-model-title");
        h.projections.set(leadThreadId, {
          ...idleThreadProjection(liveThreadShell(leadThreadId)),
          subagents: [taskProjection(leadThreadId, wrong)],
        });
        yield* restored.refresh;
        expect((yield* snapshot(restored)).runs[0]!.agents.some((a) => a.threadId === wrong)).toBe(
          false,
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "refreshes needs on request events and lead grades on ranking events without publishing notes",
    () =>
      Effect.gen(function* () {
        const events =
          yield* PubSub.unbounded<
            Stream.Success<Threads.ThreadManagementService["Service"]["streamDomainEvents"]>
          >();
        const rankings = yield* Layer.build(Rankings.layer).pipe(
          Effect.map((c) => Context.get(c, Rankings.SubagentRankings)),
        );
        const h = harness(
          [],
          Stream.fromPubSub(events),
          ServerSettings.layerTest({ workflowsBeta: true }),
          [Layer.succeed(Rankings.SubagentRankings, rankings)],
        );
        const service = yield* h.openScoped,
          workflow = workflowFixture();
        yield* service.mutate({ type: "save", workflow });
        const { leadThreadId } = yield* service.start({ workflowId: workflow.id, task: "Work" });
        const request = {
          id: RuntimeRequestId.make("approval"),
          nodeId: NodeId.make("request-node"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command" as const,
          status: "pending" as const,
          responseCapability: {
            type: "live" as const,
            providerSessionId: ProviderSessionId.make("test"),
          },
          createdAt: testTime,
          resolvedAt: null,
        };
        const base = idleThreadProjection(liveThreadShell(leadThreadId));
        const observe = (predicate: (s: WorkflowsState) => boolean) =>
          service.subscribe().pipe(Stream.filter(predicate), Stream.runHead, Effect.forkChild);
        const pending = yield* observe((s) => s.runs[0]?.agents[0]?.needs === "approval");
        h.projections.set(leadThreadId, { ...base, runtimeRequests: [request] });
        yield* PubSub.publish(events, {
          id: EventId.make("requested"),
          type: "runtime-request.updated",
          threadId: leadThreadId,
          occurredAt: testTime,
          payload: request,
        });
        yield* Fiber.join(pending);
        const answered = { ...request, status: "resolved" as const, resolvedAt: testTime };
        const cleared = yield* observe((s) => s.runs[0]?.agents[0]?.needs === undefined);
        h.projections.set(leadThreadId, { ...base, runtimeRequests: [answered] });
        yield* PubSub.publish(events, {
          id: EventId.make("answered"),
          type: "runtime-request.updated",
          threadId: leadThreadId,
          occurredAt: testTime,
          payload: answered,
        });
        yield* Fiber.join(cleared);
        const child = ThreadId.make("graded-child");
        yield* service.delegate(leadThreadId, "graded", { task: "Work" }, selection, () =>
          Effect.succeed(delegationResult(child, "completed")),
        );
        const task = taskProjection(leadThreadId, child, "completed");
        h.projections.set(leadThreadId, { ...base, subagents: [task] });
        yield* service.refresh;
        yield* rankings.record([
          {
            taskId: task.id,
            instanceId: selection.instanceId,
            model: selection.model,
            family: "gpt",
            kind: "code",
            outcome: "completed",
            elapsedMs: 1,
            fixRounds: 0,
            finishedAt: DateTime.toEpochMillis(yield* DateTime.now),
          },
        ]);
        const graded = yield* observe((s) => s.runs[0]?.agents[1]?.grade === 4);
        yield* rankings.grade(task.id, { score: 4, note: "Private review note" });
        const result = Option.getOrThrow(yield* Fiber.join(graded));
        expect(JSON.stringify(result)).not.toContain("Private review note");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect("retries with the admitted worktree commit, repository, options and brief", () =>
    Effect.gen(function* () {
      const h = harness(),
        service = yield* h.open,
        source = workflowFixture();
      const model = { ...selection, options: [{ id: "effort", value: "high" }] };
      const workflow = {
        ...source,
        nodes: source.nodes.map((n) =>
          n.id === "worker" && n.kind === "agent"
            ? { ...n, isolation: "worktree" as const, model }
            : n,
        ),
      };
      yield* service.mutate({ type: "save", workflow });
      const { leadThreadId, runId } = yield* service.start({
        workflowId: workflow.id,
        task: "Build",
      });
      const parentRun = runProjection(leadThreadId, "completed"),
        child = ThreadId.make("isolated-original");
      const workspaceStrategy = {
        type: "worktree" as const,
        baseRef: "original-commit",
        sourcePath: "/private/tmp/original-repo",
        startFromOrigin: false,
      };
      yield* service.delegate(
        leadThreadId,
        "isolated",
        {
          task: "Original work",
          isolation: "worktree",
          repositoryPath: workspaceStrategy.sourcePath,
        },
        selection,
        (input, _context, admit) =>
          Effect.gen(function* () {
            yield* admit!({
              type: "delegated_task.request",
              commandId: CommandId.make("isolated"),
              parentThreadId: leadThreadId,
              parentRunId: parentRun.id,
              parentNodeId: parentRun.rootNodeId!,
              task: input.task,
              modelSelection: model,
              runtimeMode: "full-access",
              interactionMode: "default",
              workspaceStrategy,
              createdBy: "agent",
              creationSource: "mcp",
            });
            return delegationResult(child, "completed");
          }),
      );
      yield* service.mutate({ type: "retryAgent", runId, threadId: child });
      expect(h.dispatched.find((c) => c.type === "delegated_task.request")).toMatchObject({
        workspaceStrategy,
        modelSelection: model,
        task: expect.stringContaining("Original work"),
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("retries a dedicated lead in its root slot and preserves the old chat", () =>
    Effect.gen(function* () {
      const h = harness(),
        service = yield* h.open,
        source = workflowFixture();
      const model = { ...selection, options: [{ id: "reasoningEffort", value: "xhigh" }] };
      const workflow = {
        ...source,
        nodes: source.nodes.map((n) =>
          n.kind === "agent" && n.id === "lead" ? { ...n, model } : n,
        ),
      };
      yield* service.mutate({ type: "save", workflow });
      const { leadThreadId, runId } = yield* service.start({
        workflowId: workflow.id,
        task: "Root brief",
      });
      h.projections.set(leadThreadId, {
        ...idleThreadProjection(liveThreadShell(leadThreadId)),
        runs: [runProjection(leadThreadId, "failed")],
      });
      yield* service.refresh;
      yield* service.mutate({ type: "retryAgent", runId, threadId: leadThreadId });
      const run = (yield* snapshot(service)).runs[0]!;
      expect(run.leadThreadId).not.toBe(leadThreadId);
      expect(run.agents).toEqual([
        expect.objectContaining({ threadId: leadThreadId, status: "failed" }),
        expect.objectContaining({
          nodeId: "lead",
          slot: 0,
          retryOf: leadThreadId,
          parentThreadId: null,
        }),
      ]);
      expect(h.launches.map((l) => l.modelSelection)).toEqual([model, model]);
      expect(h.launches[1]!.initialMessage?.text).toBe(h.launches[0]!.initialMessage?.text);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("restores a workflow lead admitted as an external parent's task before launch", () =>
    Effect.gen(function* () {
      const h = harness(),
        service = yield* h.open,
        source = workflowFixture();
      const model = { ...selection, options: [{ id: "reasoningEffort", value: "xhigh" }] };
      const workflow = {
        ...source,
        nodes: source.nodes.map((n) =>
          n.kind === "agent" && n.id === "lead" ? { ...n, model } : n,
        ),
      };
      yield* service.mutate({ type: "save", workflow });
      const parent = ThreadId.make("outer-parent"),
        key = "external-lead",
        lead = derive.delegatedTaskThread({ commandId: CommandId.make(key) });
      h.projections.set(parent, {
        ...idleThreadProjection(liveThreadShell(parent)),
        runs: [runProjection(parent, "completed")],
      });
      yield* service
        .startChild(
          {
            workflowId: workflow.id,
            task: "Lead brief",
            key,
            leadThreadId: lead,
            parentThreadId: parent,
          },
          () => Effect.fail("crash before spawn"),
        )
        .pipe(Effect.result);
      const restored = yield* h.openScoped;
      yield* restored.subscribe().pipe(
        Stream.filter((s) => s.runs[0]?.agents[0]?.status === "running"),
        Stream.runHead,
      );
      expect(h.dispatched.find((c) => c.type === "delegated_task.request")).toMatchObject({
        parentThreadId: parent,
        modelSelection: model,
        context: { records: [expect.objectContaining({ nodeId: "lead" })] },
      });
      expect((yield* snapshot(restored)).runs[0]!.leadThreadId).toBe(lead);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  const restoreAfterStop = (h: ReturnType<typeof harness>) =>
    Effect.gen(function* () {
      const refused = yield* Deferred.make<void>();
      const restored = yield* h.openScoped.pipe(
        Effect.provide(
          Logger.layer([
            Logger.make(({ message }) => {
              if (String(message).includes("Could not recover workflow agent."))
                Deferred.doneUnsafe(refused, Effect.void);
            }),
          ]),
        ),
      );
      return { restored, refused };
    });

  it.effect.each(["restart", "retry"] as const)(
    "retires a saved Stop for a chat deleted before %s without rewriting on refusal",
    (when) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(at(5)));
        const h = harness();
        const { service, runId, delegate, leadThreadId, turns } = yield* startedRun(h);
        const child = ThreadId.make("child-worker");
        turns(child, [turnOf(child, 1, "running", 1)]);
        yield* delegate(leadThreadId, "worker");
        h.interruptFailures.add(child);
        yield* service.mutate({ type: "stopAgent", runId, threadId: child }).pipe(Effect.flip);
        yield* service.refresh;
        const fs = yield* FileSystem.FileSystem;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const path = `${stateDir}/workflows.json`;
        const before = yield* fs.stat(path);
        const remove = () => {
          h.projections.delete(child);
          h.interruptFailures.delete(child);
        };
        if (when === "restart") remove();
        const { refused, restored } = yield* restoreAfterStop(h);
        if (when === "retry") {
          yield* Deferred.await(refused);
          expect((yield* fs.stat(path)).ino).toEqual(before.ino);
          remove();
          yield* TestClock.adjust("30 seconds");
        }
        yield* restored.subscribe().pipe(
          Stream.filter((s) => s.runs[0]?.agents[1]?.status === "cancelled"),
          Stream.runHead,
        );
        expect(yield* fs.readFileString(path)).toContain('"stopApplied":true');
        yield* restored.refresh;
        const retired = yield* fs.stat(path);
        yield* TestClock.adjust("2 minutes");
        yield* h.openScoped;
        expect(h.stopAttempts).toEqual(when === "restart" ? [child] : [child, child]);
        expect((yield* fs.stat(path)).ino).toEqual(retired.ino);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("still stops a turn that was queued at Stop and started before recovery", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(at(5)));
      const h = harness();
      const { service, runId, delegate, leadThreadId, turns } = yield* startedRun(h);
      const child = ThreadId.make("child-worker");
      const queued = turnOf(child, 2, "queued", 4);
      turns(child, [turnOf(child, 1, "running", 1), queued]);
      yield* delegate(leadThreadId, "worker");
      h.interruptFailures.add(child);
      yield* service.mutate({ type: "stopAgent", runId, threadId: child }).pipe(Effect.flip);
      h.interruptFailures.delete(child);
      turns(child, [
        turnOf(child, 1, "completed", 1, 5),
        { ...queued, status: "running", startedAt: at(6) },
      ]);
      const restored = yield* h.openScoped;
      yield* restored.subscribe().pipe(
        Stream.filter((s) => s.runs[0]?.agents[1]?.status === "cancelled"),
        Stream.runHead,
      );
      expect(h.interrupted).toEqual([child]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["restart", "retry"] as const)(
    "a refused Stop still ends the turn its own work went on in, and what waits behind (%s)",
    (when) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(at(5)));
        const h = harness();
        const { service, runId, delegate, leadThreadId, turns } = yield* startedRun(h);
        const child = ThreadId.make("child-worker");
        const first = turnOf(child, 1, "running", 1);
        turns(child, [first]);
        yield* delegate(leadThreadId, "worker");
        h.interruptFailures.add(child);
        yield* service.mutate({ type: "stopAgent", runId, threadId: child }).pipe(Effect.flip);
        const goOn = () => {
          h.interruptFailures.delete(child);
          turns(child, [
            turnOf(child, 1, "failed", 1, 5),
            turnOf(child, 2, "running", 6, null, { providerRetryContinuationOfRunId: first.id }),
            turnOf(child, 3, "queued", 6),
          ]);
        };
        if (when === "restart") goOn();
        const { refused, restored } = yield* restoreAfterStop(h);
        if (when === "retry") {
          yield* Deferred.await(refused);
          goOn();
          yield* restored.refresh;
          yield* TestClock.adjust("30 seconds");
        }
        yield* restored.subscribe().pipe(
          Stream.filter((s) => s.runs[0]?.agents[1]?.status === "cancelled"),
          Stream.runHead,
        );
        yield* restored.refresh;
        expect((yield* snapshot(restored)).runs[0]?.agents[1]?.status).toBe("cancelled");
        expect(h.interrupted).toEqual([child]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows an agent at work again once a person sends on what its Stop held", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(at(5)));
      const h = harness();
      const { service, runId, delegate, leadThreadId, turns } = yield* startedRun(h);
      const child = ThreadId.make("child-worker");
      turns(child, [turnOf(child, 1, "running", 1), turnOf(child, 2, "queued", 4)]);
      yield* delegate(leadThreadId, "worker");
      yield* service.mutate({ type: "stopAgent", runId, threadId: child });
      const status = service.refresh.pipe(
        Effect.andThen(snapshot(service)),
        Effect.map((s) => s.runs[0]?.agents[1]?.status),
      );
      const stopped = turnOf(child, 1, "interrupted", 1, 5);
      turns(child, [stopped, turnOf(child, 2, "queued", 4, null, { queueHeld: true })]);
      expect(yield* status).toBe("cancelled");
      turns(child, [stopped, turnOf(child, 2, "running", 4, null, { startedAt: at(10) })]);
      expect(yield* status).toBe("running");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps an agent stopped that had only a message in its queue", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(at(5)));
      const h = harness();
      const { service, runId, delegate, leadThreadId, turns } = yield* startedRun(h);
      const child = ThreadId.make("child-worker");
      const waiting = turnOf(child, 1, "queued", 4);
      turns(child, [waiting]);
      yield* delegate(leadThreadId, "worker");
      yield* service.mutate({ type: "stopAgent", runId, threadId: child });
      const status = service.refresh.pipe(
        Effect.andThen(snapshot(service)),
        Effect.map((s) => s.runs[0]?.agents[1]?.status),
      );
      turns(child, [{ ...waiting, queueHeld: true }]);
      expect(yield* status).toBe("cancelled");
      turns(child, [{ ...waiting, status: "running", startedAt: at(10) }]);
      expect(yield* status).toBe("running");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("a repeated Stop names only the turns it was first asked for", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(at(5)));
      const h = harness();
      const { service, runId, delegate, leadThreadId, turns } = yield* startedRun(h);
      const child = ThreadId.make("child-worker");
      const first = turnOf(child, 1, "running", 1);
      turns(child, [first]);
      yield* delegate(leadThreadId, "worker");
      h.interruptFailures.add(child);
      const stop = { type: "stopAgent", runId, threadId: child } as const;
      yield* service.mutate(stop).pipe(Effect.flip);
      h.interruptFailures.delete(child);
      turns(child, [first, turnOf(child, 2, "queued", 8)]);
      yield* service.mutate(stop);
      expect(h.dispatched.findLast((command) => command.type === "thread.stop")).toMatchObject({
        stopRunIds: [first.id],
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["restart", "retry"] as const)(
    "leaves a later user turn alone when recovering a refused Stop at %s",
    (when) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(at(5)));
        const h = harness();
        const { service, runId, delegate, leadThreadId, turns } = yield* startedRun(h);
        const child = ThreadId.make("child-worker");
        turns(child, [turnOf(child, 1, "running", 1)]);
        yield* delegate(leadThreadId, "worker");
        h.interruptFailures.add(child);
        yield* service.mutate({ type: "stopAgent", runId, threadId: child }).pipe(Effect.flip);

        const goOn = () => {
          h.interruptFailures.delete(child);
          turns(child, [
            turnOf(child, 1, "completed", 1, 5),
            turnOf(child, 2, "running", 6, null, {
              requestedAt: when === "restart" ? at(5) : at(6),
            }),
          ]);
        };
        if (when === "restart") goOn();
        const { refused, restored } = yield* restoreAfterStop(h);
        if (when === "retry") {
          yield* Deferred.await(refused);
          goOn();
          yield* TestClock.adjust("30 seconds");
        }
        yield* restored.subscribe().pipe(
          Stream.filter((s) => {
            const agent = s.runs[0]?.agents[1];
            return agent?.status === "cancelled" || agent?.startedAt === DateTime.formatIso(at(6));
          }),
          Stream.runHead,
        );
        yield* restored.refresh;
        expect(h.interrupted).toEqual([]);
        expect((yield* snapshot(restored)).runs[0]?.agents[1]?.status).toBe("running");
        const fs = yield* FileSystem.FileSystem;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        expect(yield* fs.readFileString(`${stateDir}/workflows.json`)).not.toContain(
          '"stopped":true',
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["retry", "manual stop"] as const)(
    "recovers a saved Stop after a refusal at restart without stopping twice (%s)",
    (how) =>
      Effect.gen(function* () {
        const h = harness();
        const { service, runId, delegate, leadThreadId } = yield* startedRun(h);
        const child = ThreadId.make("child-worker");
        yield* delegate(leadThreadId, "worker");
        h.projections.set(child, idleThreadProjection(liveThreadShell(child)));
        const stop = { type: "stopAgent", runId, threadId: child } as const;
        h.interruptFailures.add(child);
        yield* service.mutate(stop).pipe(Effect.flip);

        const { refused, restored } = yield* restoreAfterStop(h);
        yield* Deferred.await(refused);
        expect(h.interrupted).toEqual([]);
        h.interruptFailures.delete(child);
        if (how === "manual stop") yield* restored.mutate(stop);
        yield* TestClock.adjust("30 seconds");
        yield* restored.subscribe().pipe(
          Stream.filter((s) => s.runs[0]?.agents[1]?.status === "cancelled"),
          Stream.runHead,
        );
        yield* TestClock.adjust("1 minute");
        yield* restored.refresh;
        expect(h.interrupted).toEqual([child]);
        expect(h.launches).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a failed stop live and refuses to retry it until interruption succeeds", () =>
    Effect.gen(function* () {
      const h = harness(),
        service = yield* h.open,
        workflow = workflowFixture();
      yield* service.mutate({ type: "save", workflow });
      const { leadThreadId, runId } = yield* service.start({
        workflowId: workflow.id,
        task: "Build",
      });
      const child = ThreadId.make("blocked-stop");
      h.projections.set(child, idleThreadProjection(liveThreadShell(child)));
      yield* service.delegate(leadThreadId, "blocked-stop", { task: "Work" }, selection, () =>
        Effect.succeed(delegationResult(child)),
      );
      h.interruptFailures.add(child);
      expect(
        (yield* service.mutate({ type: "stopAgent", runId, threadId: child }).pipe(Effect.result))
          ._tag,
      ).toBe("Failure");
      yield* service.refresh;
      expect((yield* snapshot(service)).runs[0]!.agents[1]!.status).toBe("running");
      expect(
        (yield* service.mutate({ type: "retryAgent", runId, threadId: child }).pipe(Effect.result))
          ._tag,
      ).toBe("Failure");
      h.interruptFailures.delete(child);
      yield* service.mutate({ type: "stopAgent", runId, threadId: child });
      expect((yield* snapshot(service)).runs[0]!.agents[1]!.status).toBe("cancelled");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect("starts the next step at once when the one before it has just finished", () =>
    Effect.gen(function* () {
      const h = harness(),
        service = yield* h.open,
        source = workflowFixture();
      const workflow = {
        ...source,
        edges: [
          source.edges[0]!,
          { ...source.edges[1]!, from: WorkflowNodeId.make("lead") },
          {
            id: WorkflowEdgeId.make("sequence"),
            kind: "then" as const,
            from: WorkflowNodeId.make("worker"),
            to: WorkflowNodeId.make("helper"),
          },
        ],
      };
      yield* service.mutate({ type: "save", workflow });
      const { leadThreadId } = yield* service.start({ workflowId: workflow.id, task: "Build" });
      const lead = {
        ...idleThreadProjection(liveThreadShell(leadThreadId)),
        runs: [runProjection(leadThreadId, "running")],
      };
      h.projections.set(leadThreadId, lead);
      const worker = ThreadId.make("first-step");
      yield* service.delegate(
        leadThreadId,
        "first",
        { task: "Work", title: "worker" },
        selection,
        () => Effect.succeed(delegationResult(worker)),
      );
      const second = service.delegate(
        leadThreadId,
        "second",
        { task: "Review", title: "helper" },
        selection,
        ({ task }) =>
          Effect.sync(() => {
            expect(task).toContain("first-step-output");
            return delegationResult(ThreadId.make("second-step"));
          }),
      );
      const child = (yield* snapshot(service)).runs[0]!.agents[1]!.threadId;
      const finish = (status: "running" | "completed") => {
        h.projections.set(leadThreadId, {
          ...lead,
          subagents: [
            { ...taskProjection(leadThreadId, child, status), result: "first-step-output" },
          ],
        });
        h.projections.set(child, {
          ...idleThreadProjection(liveThreadShell(child)),
          runs: [runProjection(child, status)],
        });
      };
      finish("running");
      expect((yield* second.pipe(Effect.flip)).message).toContain("Wait for worker to complete.");
      // The lead has its answer before the run's own note of the change is written.
      finish("completed");
      expect((yield* second)?.childThreadId).toBe("second-step");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("passes only the newest predecessor result after a retry", () =>
    Effect.gen(function* () {
      const h = harness(),
        service = yield* h.open,
        source = workflowFixture();
      const workflow = {
        ...source,
        edges: [
          ...source.edges.map((e) =>
            e.to === "helper" ? { ...e, from: WorkflowNodeId.make("lead") } : e,
          ),
          {
            id: WorkflowEdgeId.make("sequence"),
            kind: "then" as const,
            from: WorkflowNodeId.make("worker"),
            to: WorkflowNodeId.make("helper"),
          },
        ],
      };
      yield* service.mutate({ type: "save", workflow });
      const { leadThreadId, runId } = yield* service.start({
        workflowId: workflow.id,
        task: "Build",
      });
      const parent = idleThreadProjection(liveThreadShell(leadThreadId));
      h.projections.set(leadThreadId, {
        ...parent,
        runs: [runProjection(leadThreadId, "running")],
      });
      const original = ThreadId.make("old-predecessor");
      yield* service.delegate(
        leadThreadId,
        "predecessor",
        { task: "Work", title: "worker" },
        selection,
        () => Effect.succeed(delegationResult(original, "completed")),
      );
      yield* service.mutate({ type: "retryAgent", runId, threadId: original });
      const retry = (yield* snapshot(service)).runs[0]!.agents.find((a) => a.retryOf === original)!;
      h.projections.set(leadThreadId, {
        ...parent,
        runs: [runProjection(leadThreadId, "running")],
        subagents: [
          { ...taskProjection(leadThreadId, original, "completed"), result: "obsolete-output" },
          {
            ...taskProjection(leadThreadId, retry.threadId, "completed"),
            result: "current-output",
          },
        ],
      });
      h.projections.set(retry.threadId, {
        ...idleThreadProjection(liveThreadShell(retry.threadId)),
        runs: [runProjection(retry.threadId, "completed")],
      });
      yield* service.refresh;
      yield* service.delegate(
        leadThreadId,
        "successor",
        { task: "Review", title: "helper" },
        selection,
        (input) =>
          Effect.sync(() => {
            expect(input.task).toContain("current-output");
            expect(input.task).not.toContain("obsolete-output");
            return delegationResult(ThreadId.make("successor"));
          }),
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("retainWorkflowRuns", () => {
  it("never trims a run still going, however much finished history follows it", () => {
    const finished = Array.from({ length: 250 }, (_, i) => ({
      id: `done-${i}`,
      status: "completed",
    }));
    const runs = [
      ...finished.slice(0, 220),
      { id: "active", status: "running" },
      ...finished.slice(220),
    ];
    const kept = Workflows.retainWorkflowRuns(runs);
    expect(kept.some((run) => run.id === "active")).toBe(true);
    expect(kept.filter((run) => run.status === "completed")).toHaveLength(200);
    expect(kept[0]?.id).toBe("done-0");
  });
});
