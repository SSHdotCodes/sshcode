import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as CodexAdapterV2 from "./CodexAdapterV2.ts";

const modelSelection = {
  provider: ProviderDriverKind.make("codex"),
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

const mcpSession = (threadId: ThreadId) => ({
  threadId,
  environmentId: EnvironmentId.make("environment-perm"),
  providerSessionId: "mcp-session-perm",
  providerInstanceId: ProviderInstanceId.make("codex"),
  endpoint: "http://127.0.0.1:1/mcp",
  authorizationHeader: "Bearer test",
  browserToolsAvailable: false,
});

const testLayer = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  ServerConfig.layerTest(process.cwd(), { prefix: "codex-perm-sec-" }),
).pipe(Layer.provideMerge(NodeServices.layer));

it.effect("names the limits of a thread that was loaded without Codex's own text", () =>
  Effect.gen(function* () {
    const line = (policy: Partial<ProviderAdapter.ProviderAdapterV2RuntimePolicy>) =>
      CodexAdapterV2.buildCodexTurnStartParams({
        nativeThreadId: "native-limits",
        codexInput: [{ type: "text", text: "go on" }],
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: null,
          ...policy,
        },
        modelSelection,
        withoutPermissionsText: true,
      }).pipe(Effect.map((params) => params.additionalContext?.t3_code_access?.value));
    assert.strictEqual(
      yield* line({ runtimeMode: "approval-required" }),
      "Commands can read files but not write them, without network access. The user approves them unless a rule does. Request more with `sandbox_permissions` and `justification`, not in a message.",
    );
    for (const runtimeMode of ["auto-accept-edits", "auto"] as const) {
      assert.strictEqual(
        yield* line({ runtimeMode }),
        "Commands can write only in the workspace and temporary folders, without network access. Request more with `sandbox_permissions` and `justification`, not in a message.",
      );
    }
    assert.strictEqual(
      yield* line({ approvalPolicy: "never", sandboxPolicy: { type: "readOnly" } }),
      "Commands can read files but not write them, without network access. Nothing more can be approved.",
    );
  }),
);

it.effect(
  "tells a live full-access thread its limits once it switches to a stricter mode, and leaves them to Codex after it was loaded again",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const crypto = yield* Crypto.Crypto;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const requests: Array<{ readonly method: string; readonly params: unknown }> = [];
      let turnCounter = 0;
      const nativeThreadId = "perm-switch-thread";

      const rawRequest = (method: string, params?: unknown) =>
        Effect.sync(() => {
          requests.push({ method, params });
          if (method === "initialize") return { userAgent: "codex/0.180.0" };
          if (method === "config/read") return { config: {} };
          if (method === "thread/start" || method === "thread/resume") {
            return {
              thread: {
                id: nativeThreadId,
                createdAt: 1770000000,
                updatedAt: 1770000000,
              },
            };
          }
          if (method === "turn/start") {
            turnCounter += 1;
            return { turn: { id: `turn-${turnCounter}`, status: "inProgress", items: [] } };
          }
          return {};
        });

      const threadId = ThreadId.make("thread-perm-switch");
      yield* mcpSessions.set(mcpSession(threadId));

      const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
        instanceId: ProviderInstanceId.make("codex"),
        settings: CodexAdapterV2.CodexAdapterV2Driver.defaultConfig(),
        environment: {},
        clientFactory: {
          open: () =>
            Effect.succeed({
              raw: {
                request: rawRequest as never,
                notify: () => Effect.void,
                respond: () => Effect.void,
                respondError: () => Effect.void,
                handleServerNotification: () => Effect.void,
                handleServerRequest: () => Effect.void,
                messages: Stream.empty,
              },
              request: rawRequest as never,
              notify: () => Effect.void,
              respond: () => Effect.void,
              respondError: () => Effect.void,
              handleServerNotification: () => Effect.void,
              handleServerRequest: () => Effect.void,
              events: Stream.empty,
            } as never),
        },
        crypto,
        fileSystem,
        idAllocator,
        serverConfig,
      });

      const fullAccessPolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
      };
      const runtime = yield* adapter.openSession({
        providerSessionId: ProviderSessionId.make("session-perm-switch"),
        threadId,
        modelSelection,
        runtimePolicy: fullAccessPolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: fullAccessPolicy,
      });
      const startedThread = requests.find((req) => req.method === "thread/start");
      assert.strictEqual(
        (startedThread?.params as { config?: Record<string, unknown> })?.config
          ?.include_permissions_instructions,
        false,
      );

      const now = yield* DateTime.now;
      const makeThread = (
        runtimeMode: "full-access" | "approval-required",
      ): OrchestrationV2AppThread => ({
        id: threadId,
        projectId: ProjectId.make("project-perm-switch"),
        title: "Permission switch",
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection,
        runtimeMode,
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThread.id,
        createdBy: "user",
        creationSource: "web",
        forkedFrom: null,
        lineage: {
          parentThreadId: null,
          rootThreadId: threadId,
          relationshipToParent: null,
        },
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      });

      // Turn 1: full-access -> no resume needed, sends t3_code_access
      yield* runtime.startTurn({
        threadId,
        runId: RunId.make("run-1"),
        runOrdinal: 1,
        rootNodeId: NodeId.make("node-1"),
        attemptId: RunAttemptId.make("attempt-1"),
        appThread: makeThread("full-access"),
        providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
        providerTurnOrdinal: 1,
        modelSelection,
        runtimePolicy: fullAccessPolicy,
        message: {
          messageId: MessageId.make("msg-1"),
          text: "first turn",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.strictEqual(
        requests.filter((req) => req.method === "thread/resume").length,
        0,
        "steady-state full-access turn must not issue an extra thread/resume",
      );

      // Turn 2: the chat switches to approval-required. Codex takes the setting only when it
      // loads a thread, so SSHCode's own line names the limits.
      const stricterPolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: null,
      };
      yield* runtime.startTurn({
        threadId,
        runId: RunId.make("run-2"),
        runOrdinal: 2,
        rootNodeId: NodeId.make("node-2"),
        attemptId: RunAttemptId.make("attempt-2"),
        appThread: makeThread("approval-required"),
        providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
        providerTurnOrdinal: 2,
        modelSelection,
        runtimePolicy: stricterPolicy,
        message: {
          messageId: MessageId.make("msg-2"),
          text: "second turn in supervised mode",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });

      const accessLines = () =>
        requests
          .filter((req) => req.method === "turn/start")
          .map(
            (req) =>
              (
                req.params as {
                  additionalContext?: { t3_code_access?: { value: string } };
                }
              ).additionalContext?.t3_code_access?.value,
          );
      assert.strictEqual(requests.filter((req) => req.method === "thread/resume").length, 0);
      assert.deepStrictEqual(
        accessLines().map((line) => line?.split(".")[0]),
        [
          "Commands have full disk and network access",
          "Commands can read files but not write them, without network access",
        ],
      );

      // Let go of and loaded again, the thread has Codex's own text.
      yield* runtime.unloadThread!({ providerThread });
      yield* runtime.resumeThread({
        providerThread,
        modelSelection,
        runtimePolicy: stricterPolicy,
      });
      assert.strictEqual(
        (
          requests.find((req) => req.method === "thread/resume")?.params as {
            config?: Record<string, unknown>;
          }
        )?.config?.include_permissions_instructions,
        true,
      );
      yield* runtime.startTurn({
        threadId,
        runId: RunId.make("run-3"),
        runOrdinal: 3,
        rootNodeId: NodeId.make("node-3"),
        attemptId: RunAttemptId.make("attempt-3"),
        appThread: makeThread("approval-required"),
        providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
        providerTurnOrdinal: 3,
        modelSelection,
        runtimePolicy: stricterPolicy,
        message: {
          messageId: MessageId.make("msg-3"),
          text: "third turn",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.strictEqual(accessLines().length, 3);
      assert.isUndefined(accessLines()[2]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

const makePermissionsHarness = (options?: { readonly nativeThreadId?: string }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const crypto = yield* Crypto.Crypto;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    const requests: Array<{ readonly method: string; readonly params: unknown }> = [];
    const notificationHandlers = new Map<string, (payload: unknown) => Effect.Effect<void>>();
    let turnCounter = 0;
    let forkCounter = 0;
    const nativeThreadId = options?.nativeThreadId ?? "perm-lifecycle-thread";

    const rawRequest = (method: string, params?: unknown) =>
      Effect.sync(() => {
        requests.push({ method, params });
        if (method === "initialize") return { userAgent: "codex/0.180.0" };
        if (method === "config/read") return { config: {} };
        if (method === "thread/start" || method === "thread/resume") {
          const requestedId =
            typeof (params as { threadId?: unknown })?.threadId === "string"
              ? (params as { threadId: string }).threadId
              : nativeThreadId;
          return {
            thread: {
              id: requestedId,
              createdAt: 1770000000,
              updatedAt: 1770000000,
            },
          };
        }
        if (method === "thread/fork") {
          forkCounter += 1;
          return {
            thread: {
              id: `${nativeThreadId}-fork-${forkCounter}`,
              createdAt: 1770000000,
              updatedAt: 1770000000,
            },
          };
        }
        if (method === "turn/start") {
          turnCounter += 1;
          return { turn: { id: `turn-${turnCounter}`, status: "inProgress", items: [] } };
        }
        return {};
      });

    const handleServerNotification = (
      method: string,
      handler: (payload: unknown) => Effect.Effect<void>,
    ) =>
      Effect.sync(() => {
        notificationHandlers.set(method, handler);
      });

    const threadId = ThreadId.make("thread-perm-lifecycle");
    yield* mcpSessions.set(mcpSession(threadId));

    const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
      instanceId: ProviderInstanceId.make("codex"),
      settings: CodexAdapterV2.CodexAdapterV2Driver.defaultConfig(),
      environment: {},
      clientFactory: {
        open: () =>
          Effect.succeed({
            raw: {
              request: rawRequest as never,
              notify: () => Effect.void,
              respond: () => Effect.void,
              respondError: () => Effect.void,
              handleServerNotification: handleServerNotification as never,
              handleServerRequest: () => Effect.void,
              messages: Stream.empty,
            },
            request: rawRequest as never,
            notify: () => Effect.void,
            respond: () => Effect.void,
            respondError: () => Effect.void,
            handleServerNotification: handleServerNotification as never,
            handleServerRequest: () => Effect.void,
            events: Stream.empty,
          } as never),
      },
      crypto,
      fileSystem,
      idAllocator,
      serverConfig,
    });

    const now = yield* DateTime.now;
    const makeAppThread = (
      providerThreadId: ProviderThreadId,
      runtimeMode: "full-access" | "approval-required",
    ): OrchestrationV2AppThread => ({
      id: threadId,
      projectId: ProjectId.make("project-perm-lifecycle"),
      title: "Permission lifecycle",
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection,
      runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      createdBy: "user",
      creationSource: "web",
      forkedFrom: null,
      lineage: {
        parentThreadId: null,
        rootThreadId: threadId,
        relationshipToParent: null,
      },
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    });

    const turnStartParams = () =>
      requests
        .filter((req) => req.method === "turn/start")
        .map(
          (req) =>
            req.params as {
              additionalContext?: { t3_code_access?: { value: string } };
            },
        );

    return {
      adapter,
      threadId,
      requests,
      now,
      makeAppThread,
      turnStartParams,
      emitNotification: (method: string, payload: unknown) =>
        notificationHandlers.get(method)?.(payload) ?? Effect.void,
    };
  });

it.effect(
  "clears unloaded state on thread/closed so a later resume with Codex's text stops sending t3_code_access",
  () =>
    Effect.gen(function* () {
      const h = yield* makePermissionsHarness({ nativeThreadId: "perm-closed-thread" });
      const fullAccess: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
      };
      const approvalRequired: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: null,
      };
      const runtime = yield* h.adapter.openSession({
        providerSessionId: ProviderSessionId.make("session-perm-closed"),
        threadId: h.threadId,
        modelSelection,
        runtimePolicy: fullAccess,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId: h.threadId,
        modelSelection,
        runtimePolicy: fullAccess,
      });

      // Codex closes the idle thread on its own (without unloadThread).
      yield* h.emitNotification("thread/closed", { threadId: "perm-closed-thread" });
      yield* runtime.resumeThread({
        providerThread,
        modelSelection,
        runtimePolicy: approvalRequired,
      });
      yield* runtime.startTurn({
        threadId: h.threadId,
        runId: RunId.make("run-after-closed"),
        runOrdinal: 1,
        rootNodeId: NodeId.make("node-after-closed"),
        attemptId: RunAttemptId.make("attempt-after-closed"),
        appThread: h.makeAppThread(ProviderThreadId.make(providerThread.id), "approval-required"),
        providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
        providerTurnOrdinal: 1,
        modelSelection,
        runtimePolicy: approvalRequired,
        message: {
          messageId: MessageId.make("msg-after-closed"),
          text: "work safely",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.isUndefined(
        h.turnStartParams()[0]?.additionalContext?.t3_code_access,
        "resuming after thread/closed gives Codex its own permissions text",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect(
  "does not emit t3_code_access on a thread loaded with Codex's own text when switching to full-access, resuming while loaded, and switching back",
  () =>
    Effect.gen(function* () {
      const h = yield* makePermissionsHarness({ nativeThreadId: "perm-loaded-with-text" });
      const approvalRequired: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: null,
      };
      const fullAccess: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
      };
      const runtime = yield* h.adapter.openSession({
        providerSessionId: ProviderSessionId.make("session-perm-loaded-with-text"),
        threadId: h.threadId,
        modelSelection,
        runtimePolicy: approvalRequired,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId: h.threadId,
        modelSelection,
        runtimePolicy: approvalRequired,
      });

      // Turn 1: approval-required (Codex has its own permissions text).
      yield* runtime.startTurn({
        threadId: h.threadId,
        runId: RunId.make("run-t1"),
        runOrdinal: 1,
        rootNodeId: NodeId.make("node-t1"),
        attemptId: RunAttemptId.make("attempt-t1"),
        appThread: h.makeAppThread(ProviderThreadId.make(providerThread.id), "approval-required"),
        providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
        providerTurnOrdinal: 1,
        modelSelection,
        runtimePolicy: approvalRequired,
        message: {
          messageId: MessageId.make("msg-t1"),
          text: "first",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });

      // Turn 2: switch live to full-access. Codex already has include_permissions_instructions: true.
      yield* runtime.startTurn({
        threadId: h.threadId,
        runId: RunId.make("run-t2"),
        runOrdinal: 2,
        rootNodeId: NodeId.make("node-t2"),
        attemptId: RunAttemptId.make("attempt-t2"),
        appThread: h.makeAppThread(ProviderThreadId.make(providerThread.id), "full-access"),
        providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
        providerTurnOrdinal: 2,
        modelSelection,
        runtimePolicy: fullAccess,
        message: {
          messageId: MessageId.make("msg-t2"),
          text: "second",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });

      // Resuming an already-loaded thread in full-access is ignored by real Codex 0.180.
      yield* runtime.resumeThread({
        providerThread,
        modelSelection,
        runtimePolicy: fullAccess,
      });

      // Turn 3: back to approval-required -> still has Codex's own text, must not inject t3_code_access.
      yield* runtime.startTurn({
        threadId: h.threadId,
        runId: RunId.make("run-t3"),
        runOrdinal: 3,
        rootNodeId: NodeId.make("node-t3"),
        attemptId: RunAttemptId.make("attempt-t3"),
        appThread: h.makeAppThread(ProviderThreadId.make(providerThread.id), "approval-required"),
        providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
        providerTurnOrdinal: 3,
        modelSelection,
        runtimePolicy: approvalRequired,
        message: {
          messageId: MessageId.make("msg-t3"),
          text: "third",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });

      const turns = h.turnStartParams();
      assert.strictEqual(turns.length, 3);
      assert.isUndefined(turns[0]?.additionalContext?.t3_code_access);
      assert.isUndefined(
        turns[1]?.additionalContext?.t3_code_access,
        "must not inject t3_code_access on a thread loaded with Codex's own permissions text",
      );
      assert.isUndefined(
        turns[2]?.additionalContext?.t3_code_access,
        "resume of already-loaded thread must not flip it into without-permissions-text state",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect(
  "tracks permissions text on fork-based rollback so a stricter turn afterward still states its limits",
  () =>
    Effect.gen(function* () {
      const h = yield* makePermissionsHarness({ nativeThreadId: "perm-rollback-fork" });
      const fullAccess: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
      };
      const approvalRequired: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: null,
      };
      const runtime = yield* h.adapter.openSession({
        providerSessionId: ProviderSessionId.make("session-perm-rollback"),
        threadId: h.threadId,
        modelSelection,
        runtimePolicy: fullAccess,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId: h.threadId,
        modelSelection,
        runtimePolicy: fullAccess,
      });
      const turn1 = {
        id: ProviderTurnId.make("pturn-1"),
        threadId: h.threadId,
        runId: RunId.make("run-rb-1"),
        runAttemptId: RunAttemptId.make("attempt-rb-1"),
        nodeId: NodeId.make("node-rb-1"),
        providerThreadId: providerThread.id,
        ordinal: 1,
        status: "completed" as const,
        nativeTurnRef: {
          driver: CodexAdapterV2.CODEX_DRIVER_KIND,
          nativeId: "turn-1",
          strength: "strong" as const,
        },
        startedAt: h.now,
        completedAt: h.now,
      };
      const turn2 = {
        ...turn1,
        id: ProviderTurnId.make("pturn-2"),
        runId: RunId.make("run-rb-2"),
        runAttemptId: RunAttemptId.make("attempt-rb-2"),
        nodeId: NodeId.make("node-rb-2"),
        ordinal: 2,
        nativeTurnRef: {
          driver: CodexAdapterV2.CODEX_DRIVER_KIND,
          nativeId: "turn-2",
          strength: "strong" as const,
        },
      };
      const rolled = yield* runtime.rollbackThread!({
        providerThread,
        providerThreadTurns: [turn1, turn2],
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint-rb-1"),
          appRunOrdinal: 1,
          providerTurn: turn1,
        },
        dropsInjectedHistory: true,
        modelSelection,
        runtimePolicy: fullAccess,
      });
      yield* runtime.startTurn({
        threadId: h.threadId,
        runId: RunId.make("run-rb-3"),
        runOrdinal: 3,
        rootNodeId: NodeId.make("node-rb-3"),
        attemptId: RunAttemptId.make("attempt-rb-3"),
        appThread: h.makeAppThread(
          ProviderThreadId.make(rolled.providerThread.id),
          "approval-required",
        ),
        providerThread: {
          ...rolled.providerThread,
          id: ProviderThreadId.make(rolled.providerThread.id),
        },
        providerTurnOrdinal: 2,
        modelSelection,
        runtimePolicy: approvalRequired,
        message: {
          messageId: MessageId.make("msg-rb-3"),
          text: "after undo in stricter mode",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.strictEqual(
        h.turnStartParams()[0]?.additionalContext?.t3_code_access?.value,
        "Commands can read files but not write them, without network access. The user approves them unless a rule does. Request more with `sandbox_permissions` and `justification`, not in a message.",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect(
  "omits additionalContext on unchanged turns and resends only when the access mode changes",
  () =>
    Effect.gen(function* () {
      const h = yield* makePermissionsHarness({ nativeThreadId: "perm-cache-thread" });
      const fullAccess: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
      };
      const approvalRequired: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: null,
      };
      const runtime = yield* h.adapter.openSession({
        providerSessionId: ProviderSessionId.make("session-perm-cache"),
        threadId: h.threadId,
        modelSelection,
        runtimePolicy: fullAccess,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId: h.threadId,
        modelSelection,
        runtimePolicy: fullAccess,
      });

      const sendTurn = (
        ordinal: number,
        mode: "full-access" | "approval-required",
        policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
      ) =>
        runtime.startTurn({
          threadId: h.threadId,
          runId: RunId.make(`run-cache-${ordinal}`),
          runOrdinal: ordinal,
          rootNodeId: NodeId.make(`node-cache-${ordinal}`),
          attemptId: RunAttemptId.make(`attempt-cache-${ordinal}`),
          appThread: h.makeAppThread(ProviderThreadId.make(providerThread.id), mode),
          providerThread: { ...providerThread, id: ProviderThreadId.make(providerThread.id) },
          providerTurnOrdinal: ordinal,
          modelSelection,
          runtimePolicy: policy,
          message: {
            messageId: MessageId.make(`msg-cache-${ordinal}`),
            text: `turn ${ordinal}`,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });

      yield* sendTurn(1, "full-access", fullAccess);
      yield* sendTurn(2, "full-access", fullAccess);
      yield* sendTurn(3, "approval-required", approvalRequired);
      yield* sendTurn(4, "approval-required", approvalRequired);
      yield* sendTurn(5, "full-access", fullAccess);

      const turns = h.turnStartParams();
      assert.strictEqual(turns.length, 5);
      assert.isDefined(turns[0]?.additionalContext?.t3_code_access);
      assert.isUndefined(turns[1]?.additionalContext, "unchanged full-access must preserve cache");
      assert.include(
        turns[2]?.additionalContext?.t3_code_access?.value ?? "",
        "Commands can read files but not write them",
      );
      assert.isUndefined(
        turns[3]?.additionalContext,
        "unchanged approval-required must preserve cache",
      );
      assert.strictEqual(
        turns[4]?.additionalContext?.t3_code_access?.value,
        "Commands have full disk and network access. None needs approval.",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
