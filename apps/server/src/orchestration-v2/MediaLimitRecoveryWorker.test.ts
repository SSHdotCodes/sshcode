import { assert, it as effectIt } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  RunId,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ServerProvider,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as ExecutionResources from "../execution/ExecutionResources.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CLAUDE_CONTEXT_FULL_MESSAGE } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

import {
  ANTIGRAVITY_MEDIA_LIMIT_CODE,
  antigravityPromptStopFailure,
} from "../provider/acp/AntigravityProtocol.ts";
import { nextAutomaticProviderRetry } from "./ProviderRetry.ts";
import {
  makeSweep,
  MEDIA_LIMIT_MESSAGE,
  compactionCommand,
  failedOnMediaLimit,
  freshSessionRecoveryCommand,
  isExplicitUserRequest,
  isMediaLimitReply,
  mediaLimitedSessionCandidate,
  mediaLimitPromptRecoveryIsSafe,
  mediaLimitRecoveryCommands,
  strandedMediaLimitWorkCandidate,
} from "./MediaLimitRecoveryWorker.ts";

const AGY_WARNING =
  "⚠ agent executor error: generating and executing: resolving message[205] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824";

const provider = (names: ReadonlyArray<string>) =>
  ({ slashCommands: names.map((name) => ({ name })) }) as unknown as ServerProvider;

describe("media limit recovery", () => {
  it("matches the OpenCode Zen gateway's wording", () => {
    expect(
      "Upstream request failed: [airlock_error] inlined media exceeds the 33554432 byte total limit",
    ).toContain(MEDIA_LIMIT_MESSAGE);
  });

  it("uses the harness's own compaction command", () => {
    expect(compactionCommand(provider(["compact", "review"]))).toBe("/compact");
    expect(compactionCommand(provider(["compress", "summarize"]))).toBe("/compress");
    expect(compactionCommand(provider(["review"]))).toBeNull();
    expect(compactionCommand(undefined)).toBeNull();
  });

  it("compacts first, then queues one continuation, both keyed to the failed run", () => {
    const threadId = ThreadId.make("thread-media-limit");
    const [compact, resume] = mediaLimitRecoveryCommands(
      { threadId, runId: "run:thread-media-limit:ordinal:4" },
      "/compact",
    );
    expect(compact).toMatchObject({
      type: "message.dispatch",
      commandId: "media-limit-compact:run:thread-media-limit:ordinal:4",
      threadId,
      text: "/compact",
      dispatchMode: { type: "queue_after_active" },
    });
    expect(resume).toMatchObject({
      type: "message.dispatch",
      commandId: "media-limit-continue:run:thread-media-limit:ordinal:4",
      threadId,
      dispatchMode: { type: "queue_after_active" },
    });
    expect(resume?.type === "message.dispatch" ? resume.text : "").toMatch(/smaller size/);
  });
});

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
// No effect worker: runs stay unstarted, which is enough to see what the
// orchestrator accepts and in which order the runs line up.
const layerOrchestrator = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "media-limit-recovery" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ExecutionResources.layer),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

effectIt.effect(
  "the orchestrator starts the compaction and queues the continuation behind it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make("thread:media-limit-recovery");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:media-limit-recovery"),
        threadId,
        projectId: ProjectId.make("project:media-limit-recovery"),
        title: "media limit",
        modelSelection: { instanceId, model: "gpt-5.1-codex" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      for (const command of mediaLimitRecoveryCommands(
        { threadId, runId: "run:thread:media-limit-recovery:ordinal:1" },
        "/compact",
      )) {
        yield* threads.dispatch(command);
      }
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const textOf = (messageId: string) =>
        projection.messages.find((message) => message.id === messageId)?.text ?? "";
      assert.deepEqual(
        projection.runs.map((run) => [
          textOf(run.userMessageId).slice(0, 8),
          run.status === "queued" ? "queued" : "starts",
        ]),
        [
          ["/compact", "starts"],
          ["Continue", "queued"],
        ],
      );
    }).pipe(Effect.provide(layerOrchestrator)),
);

effectIt.effect("a repeated fresh-session continuation starts one run", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const threadId = ThreadId.make("thread:media-limit-fresh");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:media-limit-fresh"),
      threadId,
      projectId: ProjectId.make("project:media-limit-recovery"),
      title: "media limit",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const command = freshSessionRecoveryCommand({ threadId, runId: "run:failed:media" });
    // A second sweep, or one after a restart, replays the same command id.
    yield* threads.dispatch(command);
    yield* Effect.result(threads.dispatch(command));
    const projection = yield* orchestrator.getThreadProjection(threadId);
    assert.lengthOf(projection.runs, 1);
    assert.lengthOf(
      projection.messages.filter((message) => message.id === command.messageId),
      1,
    );
  }).pipe(Effect.provide(layerOrchestrator)),
);

effectIt.effect("a chat too long for Claude is compacted and goes on, once", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("context-full");
    const stop = {
      threadId,
      runId: RunId.make("context-full:failed"),
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "claude-opus-5-6" },
      completedAt: yield* DateTime.now,
    };
    const dispatched: Array<OrchestrationV2Command> = [];
    let request = { id: "manual", text: "/compact" };
    const sweep = yield* makeSweep.pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        getSignedOutStops: (options: { readonly messageContains: string }) =>
          Effect.succeed(options.messageContains === CLAUDE_CONTEXT_FULL_MESSAGE ? [stop] : []),
        getThreadRecords: () =>
          Effect.succeed({
            runs: [{ id: stop.runId, userMessageId: request.id }],
            messages: [{ ...request, attachments: [] }],
            turnItems: [
              {
                type: "error",
                status: "failed",
                failure: { class: "provider_error", message: CLAUDE_CONTEXT_FULL_MESSAGE },
              },
            ],
          }),
        getThreadShell: () =>
          Effect.succeed({
            id: threadId,
            lineage: { relationshipToParent: null },
            providerInstanceId: instanceId,
            modelSelection: stop.modelSelection,
            latestRunId: stop.runId,
            status: "failed",
            pendingRuntimeRequest: null,
            settledOverride: null,
            archivedAt: null,
            deletedAt: null,
          }),
      } as never),
      Effect.provideService(ThreadManagementService.ThreadManagementService, {
        dispatch: (command: OrchestrationV2Command) =>
          Effect.sync(() => void dispatched.push(command)),
      } as never),
      Effect.provideService(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.succeed([
          { ...provider(["compact"]), instanceId, driver: "claudeAgent" },
        ]),
      } as never),
    );
    yield* sweep();
    assert.isEmpty(dispatched);
    request = { id: "request", text: "Go on." };
    yield* TestClock.adjust("1 minute");
    yield* sweep();
    yield* TestClock.adjust("1 minute");
    yield* sweep();
    // The continuation itself fails a minute later. It is still a recent failure
    // when the original recovery drops out of the worker's in-memory window.
    const continuation = dispatched[1];
    if (continuation?.type !== "message.dispatch") return assert.fail("Missing continuation");
    request = { id: continuation.messageId, text: continuation.text };
    stop.runId = RunId.make("context-full:continuation");
    stop.completedAt = yield* DateTime.now;
    yield* TestClock.adjust("29 minutes");
    yield* sweep();
    assert.deepEqual(
      dispatched.map((command) => [
        command.commandId,
        command.type === "message.dispatch" ? command.text.slice(0, 22) : command.type,
      ]),
      [
        ["context-full-compact:context-full:failed", "/compact"],
        ["context-full-continue:context-full:failed", "The chat was compacted"],
      ] as Array<[CommandId, string]>,
    );
  }),
);

effectIt.effect.each([
  "unchanged",
  "delegated task",
  "expired snooze",
  "new run",
  "provider",
  "model",
  "snooze",
  "settled",
  "pending request",
  "active",
  "archived",
  "deleted",
])("does not compact a stale media failure after provider lookup: %s", (change) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("media-revalidate");
    const now = yield* DateTime.now;
    const stop = {
      threadId,
      runId: RunId.make("media-revalidate:failed"),
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "gpt-5.4" },
      completedAt: now,
    };
    const entered = yield* Deferred.make<void>();
    const ready = yield* Deferred.make<void>();
    const thread = {
      id: threadId,
      lineage: { relationshipToParent: change === "delegated task" ? "subagent" : null },
      creationSource: change === "delegated task" ? "mcp" : "web",
      providerInstanceId: instanceId,
      modelSelection: stop.modelSelection,
      latestRunId: stop.runId,
      status: "failed",
      pendingRuntimeRequest: null,
      settledOverride: null,
      snoozedUntil: null,
      archivedAt: null,
      deletedAt: null,
    } as Record<string, unknown>;
    const dispatched: Array<unknown> = [];
    const sweep = yield* makeSweep.pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        getSignedOutStops: () => Effect.succeed([stop]),
        getThreadShell: () => Effect.sync(() => (change === "deleted" ? null : thread)),
      } as never),
      Effect.provideService(ThreadManagementService.ThreadManagementService, {
        dispatch: (command: unknown) => Effect.sync(() => void dispatched.push(command)),
      } as never),
      Effect.provideService(ProviderRegistry.ProviderRegistry, {
        getProviders: Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(ready)),
          Effect.as([{ ...provider(["compact"]), instanceId }]),
        ),
      } as never),
    );
    const fiber = yield* sweep().pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    switch (change) {
      case "expired snooze":
        thread.snoozedUntil = DateTime.subtract(now, { hours: 1 });
        break;
      case "new run":
        thread.latestRunId = RunId.make("media-revalidate:new");
        break;
      case "provider":
        thread.providerInstanceId = ProviderInstanceId.make("other");
        break;
      case "model":
        thread.modelSelection = { ...stop.modelSelection, model: "other-model" };
        break;
      case "snooze":
        thread.snoozedUntil = DateTime.add(now, { hours: 1 });
        break;
      case "settled":
        thread.settledOverride = "settled";
        break;
      case "pending request":
        thread.pendingRuntimeRequest = {};
        break;
      case "active":
        thread.status = "running";
        break;
      case "archived":
        thread.archivedAt = now;
        break;
    }
    yield* Deferred.succeed(ready, undefined);
    yield* Fiber.join(fiber);
    // Snooze only moves a chat down and mutes it, so a snoozed chat still resumes.
    const resumes = change === "unchanged" || change === "expired snooze" || change === "snooze";
    assert.lengthOf(dispatched, resumes ? 2 : 0);
  }),
);

describe("Antigravity media-limit recovery", () => {
  const nativeId = "agy-session-1";
  const runId = RunId.make("run:agy:2");
  const message = (overrides: Record<string, unknown> = {}) =>
    ({
      id: "message:agy:2",
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: "Render the frames and compare them",
      attachments: [],
      ...overrides,
    }) as unknown as OrchestrationV2ConversationMessage;
  const providerThread = (overrides: Record<string, unknown> = {}) =>
    ({
      id: "provider-thread:agy",
      driver: "antigravity",
      nativeThreadRef: { driver: "antigravity", nativeId, strength: "strong" },
      nativeMetadata: { invalidatedAcpSessionId: nativeId },
      ...overrides,
    }) as unknown as OrchestrationV2ProviderThread;
  const run = (overrides: Record<string, unknown> = {}) =>
    ({
      id: runId,
      ordinal: 2,
      status: "failed",
      userMessageId: "message:agy:2",
      providerThreadId: "provider-thread:agy",
      activeAttemptId: "attempt:agy:2",
      startedAt: DateTime.makeUnsafe("2026-12-15T20:00:00Z"),
      ...overrides,
    }) as unknown as OrchestrationV2Run;
  const attempt = (overrides: Record<string, unknown> = {}) =>
    ({ id: "attempt:agy:2", runId, nativeThreadId: nativeId, ...overrides }) as never;
  const item = (type: string, extra: Record<string, unknown> = {}) =>
    ({ runId, type, ...extra }) as unknown as OrchestrationV2TurnItem;
  const mediaError = item("error", {
    failure: { class: "provider_error", code: ANTIGRAVITY_MEDIA_LIMIT_CODE, message: "x" },
  });
  const context = (overrides: Record<string, unknown> = {}) => ({
    runs: [run()],
    attempts: [attempt()],
    messages: [message()],
    providerThreads: [providerThread()],
    turnItems: [item("user_message"), item("reasoning"), item("assistant_message"), mediaError],
    ...overrides,
  });

  it("asks only for what the user typed", () => {
    expect(isExplicitUserRequest(message())).toBe(true);
    expect(isExplicitUserRequest(message({ creationSource: "mobile" }))).toBe(true);
    for (const other of [
      { createdBy: "agent", creationSource: "provider" },
      { createdBy: "agent", creationSource: "server" },
      { creationSource: "mcp" },
      { scheduledTaskId: "task-1" },
      { notification: { source: { kind: "background_task" } } },
      { senderThreadId: "thread:lead" },
      { text: "/compact" },
    ]) {
      expect(isExplicitUserRequest(message(other))).toBe(false);
    }
  });

  it("matches only agy's whole warning as a reply", () => {
    expect(isMediaLimitReply(`\n${AGY_WARNING}\n`)).toBe(true);
    expect(isMediaLimitReply(`It said: ${AGY_WARNING}`)).toBe(false);
    expect(isMediaLimitReply(null)).toBe(false);
  });

  it.each([
    ["nothing ran before the failure", {}, true],
    ["a command ran", { turnItems: [item("command_execution"), mediaError] }, false],
    ["a file changed", { turnItems: [item("file_change"), mediaError] }, false],
    ["a tool ran", { turnItems: [item("dynamic_tool"), mediaError] }, false],
    ["a subagent started", { turnItems: [item("subagent"), mediaError] }, false],
    ["a plan was updated", { turnItems: [item("todo_list"), mediaError] }, false],
    [
      "another failure",
      { turnItems: [item("error", { failure: { code: "NOT_FOUND", message: "x" } })] },
      false,
    ],
    ["a wake", { messages: [message({ createdBy: "agent", creationSource: "provider" })] }, false],
    ["a scheduled task", { messages: [message({ scheduledTaskId: "task-1" })] }, false],
    ["a slash command", { messages: [message({ text: "/compact" })] }, false],
    ["a retry or restart", { attempts: [attempt(), attempt({ id: "attempt:agy:2b" })] }, false],
    [
      "a session the adapter did not retire",
      { providerThreads: [providerThread({ nativeMetadata: undefined })] },
      false,
    ],
    [
      "a session replaced since",
      {
        providerThreads: [
          providerThread({
            nativeThreadRef: { driver: "antigravity", nativeId: "agy-session-2" },
          }),
        ],
      },
      false,
    ],
    ["another session's attempt", { attempts: [attempt({ nativeThreadId: "older" })] }, false],
    ["a completed run", { runs: [run({ status: "completed" })] }, false],
    ["another provider", { providerThreads: [providerThread({ driver: "codex" })] }, false],
  ] as const)("recovers a failed prompt by itself only when %s", (_name, overrides, safe) => {
    expect(mediaLimitPromptRecoveryIsSafe(context(overrides) as never, runId)).toBe(safe);
  });

  const nextTurn = run({ id: RunId.make("run:agy:3"), ordinal: 3, status: "starting" });
  const legacy = (overrides: Record<string, unknown> = {}) => ({
    run: nextTurn,
    message: message(),
    providerThread: providerThread({ nativeMetadata: undefined }),
    runs: [run({ status: "completed" }), nextTurn],
    attempts: [attempt()],
    ...overrides,
  });

  it.each([
    ["the user's next message", {}, true],
    ["a failed stop the adapter did not retire", { runs: [run(), nextTurn] }, true],
    ["a stop the user interrupted", { runs: [run({ status: "interrupted" }), nextTurn] }, false],
    ["another agent's message", { message: message({ creationSource: "mcp" }) }, false],
    ["a wake", { message: message({ createdBy: "agent", creationSource: "provider" }) }, false],
    [
      "an automatic retry",
      { run: run({ ...nextTurn, providerRetryContinuationOfRunId: runId }) },
      false,
    ],
    ["a restart", { run: run({ ...nextTurn, restartContinuationOfRunId: runId }) }, false],
    ["a session already retired", { providerThread: providerThread() }, false],
    ["a session replaced since", { attempts: [attempt({ nativeThreadId: "older" })] }, false],
    [
      "another provider",
      { providerThread: providerThread({ driver: "codex", nativeMetadata: undefined }) },
      false,
    ],
  ] as const)("reads an old session's last reply for %s", (_name, overrides, candidate) => {
    expect(mediaLimitedSessionCandidate(legacy(overrides) as never)?.id).toBe(
      candidate ? runId : undefined,
    );
  });

  it.each([
    ["a wake", { createdBy: "agent", creationSource: "provider" }, true],
    [
      "a background update",
      {
        createdBy: "agent",
        creationSource: "server",
        notification: { source: { kind: "background_task" } },
      },
      true,
    ],
    ["the user's message", {}, false],
    [
      "the guarded recovery",
      {
        createdBy: "agent",
        creationSource: "server",
        notification: { source: { kind: "system" } },
      },
      false,
    ],
    [
      "a delegated task's result",
      {
        createdBy: "agent",
        creationSource: "server",
        notification: { source: { kind: "delegated_task" } },
      },
      false,
    ],
  ] as const)("holds back %s from a retired session", (_name, overrides, stranded) => {
    const input = { ...legacy(), providerThread: providerThread(), runs: [run(), nextTurn] };
    expect(
      strandedMediaLimitWorkCandidate({ ...input, message: message(overrides) } as never)?.id,
    ).toBe(stranded ? runId : undefined);
    // A thinking-signature retirement is not this failure; the run's errors decide.
    expect(failedOnMediaLimit([mediaError])).toBe(true);
    expect(
      failedOnMediaLimit([item("error", { failure: { code: "INVALID_THINKING_SIGNATURE" } })]),
    ).toBe(false);
  });

  it("is never retried automatically on the same session", () => {
    const failure = antigravityPromptStopFailure({
      stopReason: "end_turn",
      replyText: AGY_WARNING,
      now: DateTime.makeUnsafe("2026-12-15T20:00:00Z"),
    });
    expect(failure?.message).toContain(MEDIA_LIMIT_MESSAGE);
    expect(
      nextAutomaticProviderRetry(failure!, undefined, DateTime.makeUnsafe("2026-12-15T20:00:00Z")),
    ).toBeUndefined();
  });

  it("sends one fresh-session continuation per failed run, never a compaction", () => {
    const command = freshSessionRecoveryCommand({ threadId: ThreadId.make("t"), runId });
    expect(command).toMatchObject({
      type: "message.dispatch",
      commandId: `media-limit-fresh-session:${runId}`,
      messageId: `media-limit-fresh-session:${runId}`,
      createdBy: "agent",
      creationSource: "server",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    });
    expect(command.type === "message.dispatch" && command.text).not.toMatch(/^\//);
    // The recovery's own failure is never recovered again: it is not the user's request.
    if (command.type === "message.dispatch")
      expect(
        isExplicitUserRequest(message({ createdBy: command.createdBy, creationSource: "server" })),
      ).toBe(false);
    // A leading file path is a normal request, while a slash command is not.
    expect(isExplicitUserRequest(message({ text: "/home/me/photo.png explain this" }))).toBe(true);
    expect(isExplicitUserRequest(message({ text: "/compact" }))).toBe(false);
  });

  const agyInstance = ProviderInstanceId.make("antigravity");
  const sweepWith = (options: {
    readonly context: ReturnType<typeof context>;
    readonly change?: (thread: Record<string, unknown>) => void;
  }) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const stop = {
        threadId: ThreadId.make("agy-media"),
        runId,
        providerInstanceId: agyInstance,
        modelSelection: { instanceId: agyInstance, model: "gemini-test" },
        completedAt: now,
      };
      const thread = {
        id: stop.threadId,
        lineage: { relationshipToParent: null },
        creationSource: "web",
        providerInstanceId: agyInstance,
        modelSelection: stop.modelSelection,
        latestRunId: runId,
        status: "failed",
        pendingRuntimeRequest: null,
        settledOverride: null,
        snoozedUntil: null,
        archivedAt: null,
        deletedAt: null,
      } as Record<string, unknown>;
      const dispatched: Array<OrchestrationV2Command> = [];
      const sweep = yield* makeSweep.pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, {
          getSignedOutStops: () => Effect.succeed([stop]),
          getTurnStartContext: () =>
            Effect.sync(() => {
              // The chat moves on while the sweep reads it.
              options.change?.(thread);
              return options.context;
            }),
          getThreadShell: () => Effect.succeed(thread),
        } as never),
        Effect.provideService(ThreadManagementService.ThreadManagementService, {
          dispatch: (command: OrchestrationV2Command) =>
            Effect.sync(() => void dispatched.push(command)),
        } as never),
        Effect.provideService(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed([
            {
              ...provider(["compact"]),
              instanceId: agyInstance,
              driver: ProviderDriverKind.make("antigravity"),
            },
          ]),
        } as never),
      );
      yield* sweep();
      return dispatched;
    });

  effectIt.effect("continues a safe failure once in a fresh session, without /compact", () =>
    Effect.gen(function* () {
      const dispatched = yield* sweepWith({ context: context() });
      assert.deepEqual(
        dispatched.map((command) => command.commandId),
        [`media-limit-fresh-session:${runId}`],
      );
    }),
  );

  effectIt.effect.each([
    [
      "work ran before the failure",
      { context: context({ turnItems: [item("command_execution"), mediaError] }) },
    ],
    [
      "the user sent a message meanwhile",
      {
        context: context(),
        change: (thread: Record<string, unknown>): void => void (thread.latestRunId = "run:agy:3"),
      },
    ],
    [
      "the user stopped the chat",
      {
        context: context(),
        change: (thread: Record<string, unknown>): void => void (thread.status = "interrupted"),
      },
    ],
    [
      "the chat was archived",
      {
        context: context(),
        change: (thread: Record<string, unknown>): void => void (thread.archivedAt = "now"),
      },
    ],
    [
      "the chat was settled",
      {
        context: context(),
        change: (thread: Record<string, unknown>): void =>
          void (thread.settledOverride = "settled"),
      },
    ],
    [
      "a lead manages the task",
      {
        context: context(),
        change: (thread: Record<string, unknown>): void =>
          void ((thread.lineage = { relationshipToParent: "subagent" }),
          (thread.creationSource = "mcp")),
      },
    ],
  ] as const)("leaves the failure for the user when %s", ([, options]) =>
    Effect.gen(function* () {
      assert.lengthOf(yield* sweepWith(options), 0);
    }),
  );
});
