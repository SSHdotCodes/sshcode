import * as LocalSubagentResources from "../execution/LocalSubagentResources.ts";
import * as ExecutionResources from "../execution/ExecutionResources.ts";
import * as TerminalHandoffState from "./TerminalHandoffState.ts";
import * as ChatTabs from "../sessionBoxes/chatTabs.ts";
import * as ServerConfig from "../config.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ProviderThread,
  ProviderThreadId,
  ProviderDriverKind,
  ProviderSessionId,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";

import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../workspace/restoreMissingWorktree.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { DispatchModeLimit, type DispatchModeRefusal } from "./DispatchModeLimit.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  };

  expect(
    ThreadManagementService.withCreationProvenance(command, {
      createdBy: "user",
      creationSource: "web",
    }),
  ).toMatchObject({
    createdBy: "user",
    creationSource: "web",
  });
});

it("leaves commands that do not create durable authored content unchanged", () => {
  const command: OrchestrationV2Command = {
    type: "run.interrupt",
    commandId: CommandId.make("command:thread-management:interrupt"),
    threadId: ThreadId.make("thread:thread-management:interrupt"),
    runId: RunId.make("run:thread-management:interrupt"),
  };

  expect(
    ThreadManagementService.withCreationProvenance(command, {
      createdBy: "user",
      creationSource: "web",
    }),
  ).toBe(command);
});

it("identifies every existing thread that must be hydrated before dispatch", () => {
  const sourceThreadId = ThreadId.make("thread:thread-management:source");
  const targetThreadId = ThreadId.make("thread:thread-management:target");
  const parentThreadId = ThreadId.make("thread:thread-management:parent");

  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:thread-management:create"),
      threadId: targetThreadId,
      projectId: ProjectId.make("project:thread-management"),
      title: "Created thread",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    }),
  ).toEqual([]);

  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "thread.archive",
      commandId: CommandId.make("command:thread-management:archive"),
      threadId: targetThreadId,
    }),
  ).toEqual([targetThreadId]);

  // Read-state commands skip transcript hydration entirely: they fire on
  // every activity bump while a thread is open and never touch messages.
  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "thread.visit",
      commandId: CommandId.make("command:thread-management:visit"),
      threadId: targetThreadId,
      visitedAt: "2026-07-30T00:00:00.000Z",
    }),
  ).toEqual([]);

  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "thread.mark-unread",
      commandId: CommandId.make("command:thread-management:mark-unread"),
      threadId: targetThreadId,
    }),
  ).toEqual([]);

  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "thread.fork",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:thread-management:fork"),
      sourceThreadId,
      targetThreadId,
      sourcePoint: {
        type: "run",
        runId: RunId.make("run:thread-management:source"),
      },
    }),
  ).toEqual([sourceThreadId]);

  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "thread.merge_back",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:thread-management:merge"),
      sourceThreadId,
      targetThreadId,
      sourcePoint: {
        type: "run",
        runId: RunId.make("run:thread-management:source"),
      },
    }),
  ).toEqual([sourceThreadId, targetThreadId]);

  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "delegated_task.request",
      createdBy: "agent",
      creationSource: "provider",
      commandId: CommandId.make("command:thread-management:delegate"),
      parentThreadId,
      parentRunId: RunId.make("run:thread-management:parent"),
      parentNodeId: NodeId.make("node:thread-management:parent"),
      task: "Inspect the migration",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
    }),
  ).toEqual([parentThreadId]);

  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "delegated_task.wake-policy",
      commandId: CommandId.make("command:thread-management:wake-policy"),
      parentThreadId,
      taskId: NodeId.make("node:thread-management:delegated"),
      completionWake: "always",
    }),
  ).toEqual([parentThreadId]);

  expect(
    ThreadManagementService.existingThreadIdsForCommand({
      type: "thread.created.record",
      commandId: CommandId.make("command:thread-management:record"),
      parentThreadId,
      parentRunId: RunId.make("run:thread-management:parent"),
      parentNodeId: NodeId.make("node:thread-management:parent"),
      targetThreadId,
      targetRunId: null,
    }),
  ).toEqual([parentThreadId, targetThreadId]);
});

it("derives thread management messages from structural error attributes", () => {
  const projectId = ProjectId.make("project:thread-management:errors");
  const threadId = ThreadId.make("thread:thread-management:errors");
  const runId = RunId.make("run:thread-management:errors");
  const messageId = MessageId.make("message:thread-management:errors");
  const infrastructureCause = new Error("private sqlite detail");

  const threadNotFound = new ThreadManagementService.ThreadManagementThreadNotFoundError({
    projectId,
    threadId,
  });
  expect(threadNotFound).toMatchObject({ projectId, threadId });
  expect(threadNotFound.message).toBe(`Thread ${threadId} was not found in project ${projectId}.`);

  const runNotFound = new ThreadManagementService.ThreadManagementRunNotFoundError({
    threadId,
    runId,
  });
  expect(runNotFound).toMatchObject({ threadId, runId });
  expect(runNotFound.message).toBe(`Run ${runId} does not belong to thread ${threadId}.`);

  const archived = new ThreadManagementService.ThreadManagementThreadArchivedError({
    threadId,
  });
  expect(archived).toMatchObject({ threadId });
  expect(archived.message).toBe(`Thread ${threadId} is archived and cannot receive messages.`);

  const notSteerable = new ThreadManagementService.ThreadManagementNoSteerableRunError({
    threadId,
    mode: "restart",
  });
  expect(notSteerable).toMatchObject({
    threadId,
    mode: "restart",
  });
  expect(notSteerable.message).toBe(
    `Thread ${threadId} has no running turn that can be restarted.`,
  );

  const notInterruptible = new ThreadManagementService.ThreadManagementThreadNotInterruptibleError({
    threadId,
    runId,
  });
  expect(notInterruptible).toMatchObject({ threadId, runId });
  expect(notInterruptible.message).toBe(`Run ${runId} is not currently interruptible.`);

  const listFailure = new ThreadManagementService.ThreadManagementProjectThreadsListError({
    projectId,
    cause: infrastructureCause,
  });
  expect(listFailure).toMatchObject({ projectId, cause: infrastructureCause });
  expect(listFailure.message).toBe(`Unable to list threads in project ${projectId}.`);
  expect(listFailure.message).not.toContain(infrastructureCause.message);

  const durableProjectionFailure =
    new ThreadManagementService.ThreadManagementDurableRunProjectionError({
      threadId,
      messageId,
    });
  expect(durableProjectionFailure).toMatchObject({ threadId, messageId });
  expect(durableProjectionFailure.message).toBe(
    `Message ${messageId} was accepted on thread ${threadId} without a durable run projection.`,
  );
});

const layerReceiptsTest = CommandReceiptStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);

const layerThreadManagementTest = (settingsLayer: ReturnType<typeof ServerSettings.layerTest>) =>
  ThreadManagementService.layer.pipe(
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
    Layer.provide(Layer.mock(Orchestrator.OrchestratorV2)({})),
    Layer.provide(settingsLayer),
    Layer.provide(layerReceiptsTest),
  );

it.effect("refuses a new turn when the project effectively disables the instance", () => {
  const projectId = ProjectId.make("project:thread-management:gate-disabled");
  const instanceId = ProviderInstanceId.make("codex_work");
  const commandId = CommandId.make("command:thread-management:gate-disabled");
  const layerTest = layerThreadManagementTest(
    ServerSettings.layerTest({
      providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    }),
  );

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const error = yield* Effect.flip(
      threads.assertProviderInstanceEnabled({ projectId, commandId, instanceId }),
    );

    expect(error).toBeInstanceOf(
      ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
    );
    expect(error).toMatchObject({ projectId, instanceId });
    expect(error.message).toBe(
      'The provider "codex_work" is turned off for this project. Turn it on in Settings, or pick another model.',
    );
  }).pipe(Effect.provide(layerTest));
});

it.effect("allows a new turn when the project enables an instance the machine disabled", () => {
  const projectId = ProjectId.make("project:thread-management:gate-enabled");
  const instanceId = ProviderInstanceId.make("codex_work");
  const commandId = CommandId.make("command:thread-management:gate-enabled");
  const layerTest = layerThreadManagementTest(
    ServerSettings.layerTest({
      providerInstances: { [instanceId]: { driver: "codex", enabled: false } },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    }),
  );

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads.assertProviderInstanceEnabled({ projectId, commandId, instanceId });
  }).pipe(Effect.provide(layerTest));
});

it.effect("inherits the machine value when the project has no override", () => {
  const projectId = ProjectId.make("project:thread-management:gate-inherit");
  const instanceId = ProviderInstanceId.make("codex_work");
  const commandId = CommandId.make("command:thread-management:gate-inherit");
  const layerTest = layerThreadManagementTest(
    ServerSettings.layerTest({
      providerInstances: { [instanceId]: { driver: "codex", enabled: false } },
    }),
  );

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const error = yield* Effect.flip(
      threads.assertProviderInstanceEnabled({ projectId, commandId, instanceId }),
    );

    expect(error).toBeInstanceOf(
      ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
    );
  }).pipe(Effect.provide(layerTest));
});

const layerDispatchChokepointTest =
  (settingsLayer: ReturnType<typeof ServerSettings.layerTest>) => (dispatched: Array<string>) =>
    ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: ThreadId.make("thread:thread-management:chokepoint"),
                projectId: ProjectId.make("project:thread-management:chokepoint"),
                deletedAt: null,
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex_work"),
                  model: "test",
                },
              },
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(settingsLayer),
      Layer.provideMerge(layerReceiptsTest),
    );

it.effect(
  "the dispatch chokepoint refuses a continuation message.dispatch on a project-disabled instance before reaching the orchestrator",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const commandId = CommandId.make("command:thread-management:chokepoint-disabled");
    const dispatched: Array<string> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      }),
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const error = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId,
          messageId: MessageId.make("message:thread-management:chokepoint-disabled"),
          text: "Background task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );

      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(error).toMatchObject({ projectId, instanceId });
      expect(dispatched).toEqual([]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect(
  "a replay of an already-accepted command id dispatches despite the instance now being disabled",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const commandId = CommandId.make("command:thread-management:chokepoint-replay");
    const dispatched: Array<string> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      }),
    )(dispatched);

    return Effect.gen(function* () {
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* receipts.insertIfAbsent({
        commandId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });

      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId,
        threadId,
        messageId: MessageId.make("message:thread-management:chokepoint-replay"),
        text: "Background task completed.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });

      expect(dispatched).toEqual(["message.dispatch"]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect("lists project chats without loading message previews for the sidebar", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:list-preview");
    const thread = idleThreadProjection(liveThreadShell(threadId)).thread;
    const now = thread.createdAt;
    yield* store.apply({
      id: EventId.make("list-thread"),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: thread,
    });
    yield* store.apply({
      id: EventId.make("list-message"),
      type: "message.updated",
      threadId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: MessageId.make("long-request"),
        threadId,
        runId: null,
        nodeId: null,
        role: "user",
        text: "Check the notes.",
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      },
    });
    const layer = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getShellSnapshot: (options) => store.getShellSnapshot(options).pipe(Effect.orDie),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const chats = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.flatMap((threads) =>
        threads.listProjectThreads({ projectId: thread.projectId, includeSubagents: true }),
      ),
      Effect.provide(layer),
    );
    expect(chats).toMatchObject([{ id: threadId, title: thread.title, latestRequest: null }]);
    expect((yield* store.getShellSnapshot()).threads[0]?.latestRequest).toBe("Check the notes.");
  }).pipe(
    Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);

it.effect("classifies projection infrastructure failures separately from a missing thread", () => {
  const projectId = ProjectId.make("project:thread-management:projection-failure");
  const threadId = ThreadId.make("thread:thread-management:projection-failure");
  const infrastructureCause = new Error("sqlite read failed");
  const projectionError = new Orchestrator.OrchestratorProjectionError({
    threadId,
    cause: infrastructureCause,
  });
  const layerTest = ThreadManagementService.layer.pipe(
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadProjection: () => Effect.fail(projectionError),
      }),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(layerReceiptsTest),
  );

  return Effect.gen(function* () {
    const service = yield* ThreadManagementService.ThreadManagementService;
    const error = yield* Effect.flip(service.getProjectThread({ projectId, threadId }));

    expect(error).toBeInstanceOf(ThreadManagementService.ThreadManagementProjectionLoadError);
    expect(error).toMatchObject({
      projectId,
      threadId,
      cause: projectionError,
    });
    expect(error.message).toBe(`Unable to load thread ${threadId} in project ${projectId}.`);
  }).pipe(Effect.provide(layerTest));
});

it.effect("uses thread-not-found only after a projection loads outside the project", () => {
  const projectId = ProjectId.make("project:thread-management:requested");
  const otherProjectId = ProjectId.make("project:thread-management:other");
  const threadId = ThreadId.make("thread:thread-management:wrong-project");
  const projection = {
    thread: {
      id: threadId,
      projectId: otherProjectId,
      deletedAt: null,
    },
  } as OrchestrationV2ThreadProjection;
  const layerTest = ThreadManagementService.layer.pipe(
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadProjection: () => Effect.succeed(projection),
      }),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(layerReceiptsTest),
  );

  return Effect.gen(function* () {
    const service = yield* ThreadManagementService.ThreadManagementService;
    const error = yield* Effect.flip(service.getProjectThread({ projectId, threadId }));

    expect(error).toBeInstanceOf(ThreadManagementService.ThreadManagementThreadNotFoundError);
    expect(error).toMatchObject({ projectId, threadId });
    expect("cause" in error).toBe(false);
  }).pipe(Effect.provide(layerTest));
});

it.effect.each([
  { label: "fails a send that starts a turn", running: false },
  { label: "still steers a running turn", running: true },
  { label: "checks a disabled account before restoration", running: false, disabled: true },
  { label: "replays an accepted receipt", running: false, replay: true },
  { label: "asks the sender's limit again before restoration", running: false, refused: true },
])(
  "sendToThread with a missing worktree that cannot be recreated $label",
  ({ running, replay = false, disabled = false, refused = false }) => {
    const projectId = ProjectId.make("project:thread-management:worktree-gone");
    const threadId = ThreadId.make("thread:thread-management:worktree-gone");
    const dispatched: Array<string> = [];
    const commandId = CommandId.make("command:thread-management:worktree-gone");
    let restores = 0;
    const layerTest = ThreadManagementService.layerWithLegacyImporter.pipe(
      Layer.provide(
        Layer.succeed(ThreadWorktreeRestore, {
          restore: () =>
            Effect.suspend(() => {
              restores++;
              return Effect.fail(
                new WorktreeRecreateError({
                  worktreePath: "/worktrees/gone",
                  branch: "t3/gone",
                  cause: new Error("branch_checked_out_in_worktree"),
                }),
              );
            }),
        }),
      ),
      Layer.provide(
        Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
          ensureTranscript: () =>
            Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
        }),
      ),
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: threadId,
                projectId,
                deletedAt: null,
                archivedAt: null,
                worktreePath: "/worktrees/gone",
                branch: "t3/gone",
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
              },
              runs: running
                ? [
                    {
                      id: RunId.make("run:thread-management:worktree-gone"),
                      status: "running",
                      activeAttemptId: "attempt:thread-management:worktree-gone",
                    },
                  ]
                : [],
              providerTurns: running
                ? [
                    {
                      runAttemptId: "attempt:thread-management:worktree-gone",
                      status: "running",
                    },
                  ]
                : [],
              messages: [],
              turnItems: [],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(
        ServerSettings.layerTest(
          disabled
            ? {
                providerInstances: {
                  [ProviderInstanceId.make("codex")]: { driver: "codex", enabled: false },
                },
              }
            : {},
        ),
      ),
      Layer.provideMerge(layerReceiptsTest),
    );

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      if (replay) {
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        yield* receipts.insertIfAbsent({
          commandId,
          threadId,
          commandType: "message.dispatch",
          acceptedAt: yield* DateTime.now,
          resultSequence: 1,
          status: "accepted",
          error: null,
        });
      }
      const error = yield* Effect.flip(
        threads
          .sendToThread({
            projectId,
            threadId,
            commandId,
            messageId: MessageId.make("message:thread-management:worktree-gone"),
            text: "Reply with ok.",
            attachments: [],
            mode: "auto",
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            Effect.provideService(
              DispatchModeLimit,
              refused
                ? {
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    recheck: Effect.fail(
                      new OrchestratorMcpFailure({
                        code: "capability_denied",
                        message: "Shared since.",
                      }),
                    ),
                  }
                : undefined,
            ),
          ),
      );
      // The mock records no message, so a dispatched send ends in the projection read.
      expect(error._tag).toBe(
        refused
          ? "OrchestratorDispatchError"
          : disabled
            ? "ThreadManagementProviderInstanceDisabledError"
            : running || replay
              ? "ThreadManagementDurableRunProjectionError"
              : "ThreadManagementWorktreeRestoreError",
      );
      expect(restores).toBe(refused || disabled || running || replay ? 0 : 1);
      expect(dispatched).toEqual(running || replay ? ["message.dispatch"] : []);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect("preserves failed legacy materialization when reading checkpoint context", () => {
  const threadId = ThreadId.make("thread:thread-management:checkpoint-import-failure");
  const importError = new LegacyV1ThreadImporter.LegacyV1ThreadImportError({
    threadId,
    operation: "hydrate transcript for",
    cause: new Error("checkpoint import failed"),
  });
  const layerTest = ThreadManagementService.layerWithLegacyImporter.pipe(
    Layer.provide(Layer.mock(ThreadWorktreeRestore)({})),
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getCheckpointContext: () =>
            Effect.succeed({ runs: [], checkpointScopes: [], checkpoints: [] }),
        }),
        Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
          ensureTranscript: () => Effect.fail(importError),
        }),
      ),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(layerReceiptsTest),
  );
  return Effect.gen(function* () {
    const service = yield* ThreadManagementService.ThreadManagementService;
    const error = yield* service.getCheckpointContext(threadId).pipe(Effect.flip);
    expect(error).toBeInstanceOf(Orchestrator.OrchestratorProjectionError);
    expect(error).toMatchObject({ threadId, cause: importError });
  }).pipe(Effect.provide(layerTest));
});

it.effect.each(["completed", "running"] as const)(
  "an interrupt refused because its run just ended says how it ended (%s)",
  (statusAfter) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:interrupt-late");
      const projectId = ProjectId.make("project:interrupt-late");
      const runId = RunId.make("run:just-ended");
      let status: "running" | "completed" = "running";
      const refusal = new Orchestrator.OrchestratorDispatchError({
        commandId: CommandId.make("late-interrupt"),
        commandType: "run.interrupt",
        cause: "Run run:just-ended is not interruptible.",
      });
      const layer = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadRecords: () =>
              Effect.sync(
                () =>
                  ({
                    thread: { id: threadId, projectId, deletedAt: null },
                    runs: [{ id: runId, status, ordinal: 1 }],
                  }) as unknown as OrchestrationV2ThreadProjection,
              ),
            dispatch: () => {
              status = statusAfter;
              return Effect.fail(refusal);
            },
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layer),
      );
      const result = yield* Effect.exit(
        service.interruptThread({ projectId, threadId, runId, commandId: refusal.commandId }),
      );
      if (statusAfter === "completed") {
        expect(Exit.isSuccess(result) && result.value).toMatchObject({
          type: "already_terminal",
          run: { id: runId, status: "completed" },
        });
      } else {
        expect(Exit.isFailure(result) && Cause.squash(result.cause)).toBe(refusal);
      }
    }),
);

it.effect.each([false, true])(
  "interrupt keeps the original target and identifies a live continuation (superseded=%s)",
  (superseded) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:interrupt-replay");
      const projectId = ProjectId.make("project:interrupt-replay");
      const first = RunId.make("run:interrupted");
      const next = RunId.make("run:still-running");
      let dispatched = false;
      const layer = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [
                  { id: first, status: "interrupted", ordinal: 1 },
                  {
                    id: next,
                    status: "running",
                    ordinal: 2,
                    ...(superseded ? { restartContinuationOfRunId: first } : {}),
                  },
                ],
              } as unknown as OrchestrationV2ThreadProjection),
            dispatch: () => {
              dispatched = true;
              return Effect.succeed({
                sequence: 1,
                storedEvents: [
                  {
                    event: {
                      threadId,
                      runId: first,
                      type: "turn-item.updated",
                      payload: { type: "run_interrupt_request", runId: first },
                    },
                  },
                ],
              } as never);
            },
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layer),
      );
      const result = yield* service.interruptThread({
        ...(superseded ? { runId: first } : {}),
        projectId,
        threadId,
        commandId: CommandId.make("same-interrupt"),
      });
      expect(dispatched).toBe(!superseded);
      expect(result.type === "already_terminal" && result.continuationRunId).toBe(
        superseded ? next : undefined,
      );
      expect(result).toMatchObject({
        type: "already_terminal",
        run: { id: first, status: "interrupted" },
      });
    }),
);

it.effect.each([
  { finalStatus: "completed" as const, timedOut: false },
  { finalStatus: "failed" as const, timedOut: false },
  { finalStatus: "cancelled" as const, timedOut: false },
  { finalStatus: "interrupted" as const, timedOut: false },
  { finalStatus: "rolled_back" as const, timedOut: false },
  { finalStatus: "running" as const, timedOut: true },
  { finalStatus: "missing" as const },
])("waitForThread timeout final read when selected run is $finalStatus", (scenario) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-timeout");
    const threadId = ThreadId.make("thread:thread-management:wait-timeout");
    const runId = RunId.make("run:thread-management:wait-timeout");
    const subscribed = yield* Deferred.make<void>();
    let reads = 0;
    const projection = (status: OrchestrationV2Run["status"] | "missing") =>
      ({
        thread: { id: threadId, projectId, deletedAt: null },
        runs: status === "missing" ? [] : [{ id: runId, status }],
      }) as unknown as OrchestrationV2ThreadProjection;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          // No run update arrives, so the timeout path runs while a final
          // projection read can still observe a terminal run.
          streamStoredEventsFrom: () =>
            Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.never),
            ),
          getThreadRecords: () =>
            Effect.sync(() => {
              reads += 1;
              return projection(reads === 1 ? "running" : scenario.finalStatus);
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .waitForThread({
        projectId,
        threadId,
        runId,
        timeoutMs: 1,
      })
      .pipe(Effect.result, Effect.forkChild);
    yield* Deferred.await(subscribed);
    yield* TestClock.adjust(Duration.millis(1));
    const result = yield* Fiber.join(fiber);

    if (scenario.finalStatus === "missing") {
      expect(result._tag).toBe("Failure");
      expect(result).toMatchObject({
        failure: expect.any(ThreadManagementService.ThreadManagementRunNotFoundError),
      });
      expect(result).toMatchObject({
        failure: { threadId, runId },
      });
    } else {
      expect(result._tag).toBe("Success");
      expect(result).toMatchObject({
        success: {
          threadId,
          timedOut: scenario.timedOut,
          run: { id: runId, status: scenario.finalStatus },
        },
      });
    }
  }),
);

it.effect("waitForThread reads the run again only when the run updates", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-event");
    const threadId = ThreadId.make("thread:thread-management:wait-event");
    const runId = RunId.make("run:thread-management:wait-event");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    let status: OrchestrationV2Run["status"] = "running";
    let reads = 0;
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          // Only the run.updated stream carries events in this test.
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.sync(() => {
              reads += 1;
              return {
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [{ id: runId, status }],
              } as unknown as OrchestrationV2ThreadProjection;
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
      .pipe(Effect.forkChild);
    yield* Deferred.await(subscribed);
    status = "completed";
    yield* Queue.offer(events, stored(1, { type: "run.updated", payload: { id: "other-run" } }));
    yield* Queue.offer(events, stored(2, { type: "run.updated", payload: { id: runId, status } }));
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({ timedOut: false, run: { id: runId, status: "completed" } });
    // The first read plus one for this run's update. The other run caused none.
    expect(reads).toBe(2);
  }),
);

it.effect("waitForThread follows a restart continuation instead of the cut run", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-restart");
    const threadId = ThreadId.make("thread:thread-management:wait-restart");
    const runId = RunId.make("run:thread-management:wait-restart");
    const continuationId = RunId.make("run:thread-management:wait-restart:2");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    // The restart cut the run; its continuation effect has not started yet.
    let runs: Array<{
      id: RunId;
      status: OrchestrationV2Run["status"];
      restartContinuationOfRunId?: RunId;
    }> = [{ id: runId, status: "cancelled" }];
    let pending = true;
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: (run) => Effect.succeed(pending && run.id === runId),
          awaitRestartContinuation: () => Effect.never,
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs,
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
      .pipe(Effect.forkChild);
    yield* Deferred.await(subscribed);
    const continuation = { id: continuationId, restartContinuationOfRunId: runId };
    runs = [...runs, { ...continuation, status: "running" }];
    pending = false;
    yield* Queue.offer(
      events,
      stored(1, { type: "run.updated", payload: { ...continuation, status: "running" } }),
    );
    runs = [runs[0]!, { ...continuation, status: "completed" }];
    yield* Queue.offer(
      events,
      stored(2, { type: "run.updated", payload: { ...continuation, status: "completed" } }),
    );
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({
      timedOut: false,
      run: { id: continuationId, status: "completed" },
    });
  }),
);

it.effect("waitForThread waits for a provider retry, unless the chat was settled", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-retry");
    const threadId = ThreadId.make("thread:thread-management:wait-retry");
    const runId = RunId.make("run:thread-management:wait-retry");
    const retryId = RunId.make("run:thread-management:wait-retry:2");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    let settledOverride: string | null = "settled";
    const failed = { id: runId, status: "failed" };
    const retried = { id: retryId, status: "completed", providerRetryContinuationOfRunId: runId };
    let runs: ReadonlyArray<object> = [
      { ...failed, automaticProviderRetry: { attempt: 1, status: "scheduled", scheduledAt: null } },
    ];
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.sync(
              () =>
                ({
                  thread: {
                    id: threadId,
                    projectId,
                    deletedAt: null,
                    archivedAt: null,
                    settledOverride,
                  },
                  runs,
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const wait = service.waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 });
    expect(yield* wait).toMatchObject({ timedOut: false, run: { id: runId, status: "failed" } });

    settledOverride = null;
    const fiber = yield* wait.pipe(Effect.forkChild);
    yield* Deferred.await(subscribed);
    runs = [
      { ...failed, automaticProviderRetry: { attempt: 1, status: "started", scheduledAt: null } },
      retried,
    ];
    yield* Queue.offer(events, {
      sequence: 1,
      event: { threadId, type: "run.updated", payload: retried },
    } as unknown as OrchestrationV2StoredEvent);
    expect(yield* Fiber.join(fiber)).toMatchObject({
      timedOut: false,
      run: { id: retryId, status: "completed" },
    });
  }),
);

it.effect.each([
  ["a usage limit", (source: string) => ({ userMessageId: `limit-resume:${source}:request:1` })],
  ["a sign-out", (source: string) => ({ userMessageId: `signin-resume:${source}` })],
  [
    "a subagent's usage limit",
    (source: string) => ({
      userMessageId: "message:next",
      delegatedLimitContinuationOfRunId: source.slice(source.indexOf(":") + 1),
    }),
  ],
] as const)("a stopped run's wait and Stop follow the run that went on after %s", ([, resumed]) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project-wait-resumed");
    const threadId = ThreadId.make("thread-wait-resumed");
    const runId = RunId.make("run-wait-resumed");
    const nextId = RunId.make("run-wait-resumed-2");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const run = { threadId, ordinal: 1, providerInstanceId: "codex", completedAt: null };
    const stopped = { ...run, id: runId, status: "failed", userMessageId: "message:first" };
    const next = { ...run, ...resumed(`${threadId}:${runId}`), id: nextId, ordinal: 2 };
    let runs = [stopped, { ...next, status: "running" }];
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null, archivedAt: null },
                  runs,
                  providerTurns: [],
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    expect(
      yield* service.interruptThread({
        commandId: CommandId.make("command:wait-resumed:stop"),
        projectId,
        threadId,
        runId,
      }),
    ).toMatchObject({ type: "already_terminal", continuationRunId: nextId });

    const waiting = yield* service
      .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
      .pipe(Effect.forkChild);
    yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(waiting));
    const done = { ...next, status: "completed" };
    runs = [stopped, done];
    yield* Queue.offer(events, {
      sequence: 1,
      event: { threadId, type: "run.updated", payload: done },
    } as unknown as OrchestrationV2StoredEvent);
    expect(yield* Fiber.join(waiting)).toMatchObject({
      timedOut: false,
      run: { id: nextId, status: "completed" },
    });
  }),
);

it.effect("waitForThread returns the cut run once its continuation is declined", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-declined");
    const threadId = ThreadId.make("thread:thread-management:wait-declined");
    const runId = RunId.make("run:thread-management:wait-declined");
    const subscribed = yield* Deferred.make<void>();
    const declined = yield* Deferred.make<void>();
    let pending = true;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(pending),
          awaitRestartContinuation: () => Deferred.await(declined),
          // Declining records no thread event.
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.never),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [{ id: runId, status: "cancelled" }],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
      .pipe(Effect.forkChild);
    yield* Deferred.await(subscribed);
    pending = false;
    yield* Deferred.succeed(declined, undefined);
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({ timedOut: false, run: { id: runId, status: "cancelled" } });
  }),
);

it.effect("waitForThread observes a continuation declined after the run is cut", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-late-decline");
    const threadId = ThreadId.make("thread:thread-management:wait-late-decline");
    const runId = RunId.make("run:thread-management:wait-late-decline");
    const subscribed = yield* Deferred.make<void>();
    const awaiting = yield* Deferred.make<void>();
    const declined = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    let status: OrchestrationV2Run["status"] = "running";
    let pending = false;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.sync(() => pending),
          awaitRestartContinuation: () =>
            Deferred.succeed(awaiting, undefined).pipe(Effect.andThen(Deferred.await(declined))),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs: [{ id: runId, status }],
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
      .pipe(Effect.forkChild);
    yield* Deferred.await(subscribed);
    status = "cancelled";
    pending = true;
    yield* Queue.offer(events, {
      sequence: 1,
      event: { threadId, type: "run.updated", payload: { id: runId } },
    } as unknown as OrchestrationV2StoredEvent);
    yield* Deferred.await(awaiting);
    pending = false;
    yield* Deferred.succeed(declined, undefined);
    expect(yield* Fiber.join(fiber)).toMatchObject({
      timedOut: false,
      run: { id: runId, status: "cancelled" },
    });
  }),
);

it.effect("backgrounds parallel tools by ID and skips native completions", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:background-one-item");
    const itemId = TurnItemId.make("item:background-one-item");
    const providerThreadId = ProviderThreadId.make("provider-thread:background-one-item");
    const sessionId = ProviderSessionId.make("session:background-one-item");
    const thread = idleThreadProjection(liveThreadShell(threadId)).thread;
    const now = thread.createdAt;
    const driver = ProviderDriverKind.make("claudeAgent");
    yield* store.apply({
      type: "thread.created",
      id: EventId.make("event:background-thread"),
      threadId,
      occurredAt: now,
      payload: thread,
    });
    yield* store.apply({
      type: "provider-thread.updated",
      id: EventId.make("event:background-provider"),
      threadId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        driver,
        providerInstanceId: thread.providerInstanceId,
        providerSessionId: sessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    const item = {
      id: itemId,
      threadId,
      runId: RunId.make("run:parallel-tools"),
      nodeId: null,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: { driver, nativeId: "native-tests", strength: "strong" as const },
      parentItemId: null,
      ordinal: 1001,
      type: "command_execution" as const,
      status: "running" as const,
      title: null,
      input: "pnpm test",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    yield* store.apply({
      type: "turn-item.updated",
      id: EventId.make("event:background-item"),
      threadId,
      occurredAt: now,
      payload: item,
    });
    yield* sql`WITH RECURSIVE sequence(value) AS (
      SELECT 1 UNION ALL SELECT value + 1 FROM sequence WHERE value < 1000
    ) INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
        type, status, ordinal, updated_at, payload_json)
      SELECT 'background-history:' || value, ${threadId}, NULL, NULL, NULL, NULL,
        'command_execution', 'completed', value, '2026-01-01T00:00:00.000Z', '{}'
      FROM sequence`;
    const attempted: string[] = [];
    const foreground = new Set(["native-tests"]);
    const failing = new Set<string>();
    /** How often Claude still says no: it can't move a command in its first 3 seconds. */
    const refusals = new Map<string, number>();
    const asking = yield* Queue.unbounded<string>();
    const runtime = {
      backgroundToolCall: ({ toolUseId }: { readonly toolUseId: string }) =>
        Effect.gen(function* () {
          attempted.push(toolUseId);
          if (failing.has(toolUseId)) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: "Cannot move this foreground task",
            });
          }
          Queue.offerUnsafe(asking, toolUseId);
          const left = refusals.get(toolUseId) ?? 0;
          if (left > 0) {
            refusals.set(toolUseId, left - 1);
            return false;
          }
          return foreground.delete(toolUseId);
        }),
    } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
    const [service, executor] = yield* Effect.all([
      ThreadManagementService.ThreadManagementService,
      ThreadCommandExecutor.ThreadCommandExecutor,
    ]).pipe(
      Effect.provide(
        ThreadManagementService.layer.pipe(
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadRecords: (id, fields, filter) =>
                store
                  .getThreadRecords(id, fields, filter)
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new Orchestrator.OrchestratorProjectionError({ threadId: id, cause }),
                    ),
                  ),
              getTurnItem: (input) =>
                store.getTurnItem(input).pipe(
                  Effect.mapError(
                    (cause) =>
                      new Orchestrator.OrchestratorProjectionError({
                        threadId: input.threadId,
                        cause,
                      }),
                  ),
                ),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () => Effect.succeed(Option.some(runtime)),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(layerReceiptsTest),
          Layer.merge(ThreadCommandExecutor.layer),
        ),
      ),
    );
    const statements: string[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          const query = span.attributes.get("db.query.text");
          if (
            typeof query === "string" &&
            query.includes("FROM orchestration_v2_projection_turn_items")
          )
            statements.push(query);
        };
        return span;
      },
    });
    expect(
      yield* service
        .backgroundToolCall({ threadId, turnItemId: itemId })
        .pipe(Effect.withTracer(tracer)),
    ).toBeUndefined();
    expect(attempted).toEqual(["native-tests"]);
    expect(statements).toHaveLength(1);
    const plan = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${statements[0]}`,
    );
    expect(plan.map((row) => row.detail)).toEqual([
      "SEARCH orchestration_v2_projection_turn_items USING INDEX sqlite_autoindex_orchestration_v2_projection_turn_items_1 (turn_item_id=?)",
    ]);

    const catId = TurnItemId.make("item:background-cat");
    yield* store.apply({
      type: "turn-item.updated",
      id: EventId.make("event:background-cat"),
      threadId,
      occurredAt: now,
      payload: {
        ...item,
        id: catId,
        ordinal: item.ordinal + 1,
        nativeItemRef: { ...item.nativeItemRef, nativeId: "native-cat" },
        input: "cat fixture.txt",
      },
    });
    const batch = { threadId, turnItemId: catId, additionalTurnItemIds: [itemId, catId] };
    /** Claude is asked again while it says no, so the clock moves on meanwhile. */
    const asTimePasses = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.raceFirst(effect, TestClock.adjust("500 millis").pipe(Effect.forever));

    // Claude has already finished cat, but both commands are still projected as running.
    foreground.add("native-tests");
    expect(yield* asTimePasses(service.backgroundToolCall(batch))).toEqual({ handledBatch: true });
    const asked = attempted.splice(1);
    expect(new Set(asked)).toEqual(new Set(["native-cat", "native-tests"]));
    expect(asked.filter((id) => id === "native-tests")).toHaveLength(1);
    expect(foreground.size).toBe(0);

    // A click that moved nothing is no success, and the legacy response is unchanged.
    expect(yield* asTimePasses(service.backgroundToolCall(batch).pipe(Effect.flip))).toMatchObject({
      reason: "failed",
      handledBatch: true,
    });
    expect(
      yield* asTimePasses(
        service.backgroundToolCall({ threadId, turnItemId: catId }).pipe(Effect.flip),
      ),
    ).toMatchObject({ reason: "not-running" });

    // "Send now" in a command's first seconds takes effect once Claude can move it.
    const testsOnly = { threadId, turnItemId: itemId, additionalTurnItemIds: [] };
    foreground.add("native-tests");
    refusals.set("native-tests", 6);
    yield* Queue.clear(asking);
    const early = yield* service.backgroundToolCall(testsOnly).pipe(Effect.forkChild);
    yield* Queue.take(asking);
    // Stop and other commands for the thread do not wait for it.
    expect(yield* executor.withLock(threadId, Effect.succeed("free"))).toBe("free");
    expect(yield* asTimePasses(Fiber.join(early))).toEqual({ handledBatch: true });
    expect(foreground.size).toBe(0);

    foreground.add("native-tests");
    failing.add("native-tests");
    const failure = yield* asTimePasses(service.backgroundToolCall(batch).pipe(Effect.flip));
    expect(failure).toMatchObject({ turnItemId: itemId, reason: "failed", handledBatch: true });
    expect(failure.message).toBe("The command did not move to the background. Try again.");

    // A real failure cannot prevent another call from being moved.
    foreground.add("native-cat");
    expect(yield* service.backgroundToolCall(batch)).toEqual({ handledBatch: true });
    expect(foreground).toEqual(new Set(["native-tests"]));

    // A completed or differently typed item and an absent ID still cannot be backgrounded.
    attempted.length = 0;
    yield* store.apply({
      type: "turn-item.updated",
      id: EventId.make("event:background-completed"),
      threadId,
      occurredAt: now,
      payload: { ...item, status: "completed" },
    });
    for (const turnItemId of [itemId, TurnItemId.make("missing")]) {
      expect(
        yield* service.backgroundToolCall({ threadId, turnItemId }).pipe(Effect.flip),
      ).toMatchObject({ reason: "not-running" });
    }
    yield* store.apply({
      type: "turn-item.updated",
      id: EventId.make("event:background-other-type"),
      threadId,
      occurredAt: now,
      payload: {
        ...item,
        type: "assistant_message",
        text: "fixture",
        messageId: MessageId.make("message:other-type"),
        streaming: false,
      },
    });
    expect(
      yield* service.backgroundToolCall({ threadId, turnItemId: itemId }).pipe(Effect.flip),
    ).toMatchObject({ reason: "not-running" });
    expect(attempted).toEqual([]);
  }).pipe(
    Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);

it.effect.each([
  "running",
  "missing",
  "completed",
  "unsupported",
  "remote",
  "missing-native-id",
  "wrong-thread",
  "no-session",
  "unsupported-runtime",
  "provider-failed",
  "provider-timeout",
  "within-limit",
  "runtime-raised",
  "interaction-raised",
] as const)("stops a persisted workflow with state %s", (state) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:workflow-stop");
    const subagentId = NodeId.make("node:workflow-stop");
    const runId = RunId.make("run:workflow-stop");
    const providerThreadId = ProviderThreadId.make("provider-thread:workflow-stop");
    const providerSessionId = ProviderSessionId.make("provider-session:workflow-stop");
    const driver = ProviderDriverKind.make("claudeAgent");
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const now = yield* DateTime.now;
    let targetModes: Pick<OrchestrationV2ThreadShell, "runtimeMode" | "interactionMode"> = {
      runtimeMode: "approval-required",
      interactionMode: "plan",
    };
    const task: OrchestrationV2Subagent = {
      id: subagentId,
      threadId,
      runId,
      parentNodeId: NodeId.make("node:workflow-parent"),
      origin: "provider_native",
      createdBy: "agent",
      driver,
      providerInstanceId: instanceId,
      providerThreadId: null,
      childThreadId: null,
      nativeTaskRef:
        state === "missing-native-id"
          ? null
          : {
              driver,
              nativeId: "native-workflow-id",
              strength: "strong",
            },
      workflow: { phases: [], agents: [] },
      prompt: "Run the workflow",
      title: null,
      model: null,
      status: state === "completed" ? "completed" : "running",
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      ...(state === "unsupported" ? { driver: ProviderDriverKind.make("codex") } : {}),
      ...(state === "remote" ? { remote: { environmentId: EnvironmentId.make("nova-test") } } : {}),
    };
    const providerThread: OrchestrationV2ProviderThread = {
      id: providerThreadId,
      driver,
      providerInstanceId: instanceId,
      providerSessionId,
      appThreadId: state === "wrong-thread" ? ThreadId.make("other-thread") : threadId,
      ownerNodeId: null,
      nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      contextUsage: null,
      nativeMetadata: null,
      createdAt: now,
      updatedAt: now,
    };
    const calls: Array<{ taskId: string; providerThread: OrchestrationV2ProviderThread }> = [];
    const stopStarted = yield* Deferred.make<void>();
    const runtime = {
      driver,
      providerSessionId,
      instanceId,
      ...(state === "unsupported-runtime"
        ? {}
        : {
            stopTask: (input: (typeof calls)[number]) =>
              state === "provider-failed"
                ? Effect.fail(
                    new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: "private provider detail",
                    }),
                  )
                : state === "provider-timeout"
                  ? Deferred.succeed(stopStarted, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.sync(() => {
                      calls.push(input);
                    }),
          }),
    } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadRecords: () =>
              Effect.sync(
                () =>
                  ({
                    thread: { id: threadId, deletedAt: null, ...targetModes },
                    subagents: state === "missing" ? [] : [task],
                    runs: [{ id: runId, providerThreadId }],
                    providerThreads: [providerThread],
                  }) as unknown as OrchestrationV2ThreadProjection,
              ),
          }),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            get: (id) => {
              expect(id).toBe(providerSessionId);
              return Effect.succeed(state === "no-session" ? Option.none() : Option.some(runtime));
            },
          }),
        ),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      const stop = service
        .stopWorkflow({ threadId, subagentId })
        .pipe(
          Effect.provideService(
            DispatchModeLimit,
            state === "within-limit" || state === "runtime-raised" || state === "interaction-raised"
              ? { runtimeMode: "approval-required", interactionMode: "plan", refused }
              : undefined,
          ),
          Effect.result,
        );
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const result =
        state === "runtime-raised" || state === "interaction-raised"
          ? yield* Effect.gen(function* () {
              const started = yield* Deferred.make<void>();
              const pending = yield* executor.withLock(
                threadId,
                Effect.gen(function* () {
                  const fiber = yield* Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(stop),
                    Effect.forkChild,
                  );
                  yield* Deferred.await(started);
                  targetModes =
                    state === "runtime-raised"
                      ? { ...targetModes, runtimeMode: "full-access" }
                      : { ...targetModes, interactionMode: "default" };
                  return fiber;
                }),
              );
              return yield* Fiber.join(pending);
            })
          : state === "provider-timeout"
            ? yield* Effect.gen(function* () {
                const finished = yield* Ref.make(false);
                const pending = yield* stop.pipe(
                  Effect.tap(() => Ref.set(finished, true)),
                  Effect.forkChild,
                );
                yield* Deferred.await(stopStarted);
                yield* TestClock.adjust("15 seconds");
                expect(yield* Ref.get(finished)).toBe(true);
                const result = yield* Fiber.join(pending);
                expect(yield* executor.withLock(threadId, Effect.succeed("lock-released"))).toBe(
                  "lock-released",
                );
                return result;
              })
            : yield* stop;
      if (state === "running" || state === "within-limit") {
        expect(result).toMatchObject({ _tag: "Success" });
        expect(calls).toEqual([{ taskId: "native-workflow-id", providerThread }]);
        expect(task.status).toBe("running");
      } else {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "OrchestrationV2StopWorkflowError",
            threadId,
            subagentId,
            reason:
              state === "missing" || state === "completed"
                ? "not-running"
                : state === "unsupported" || state === "unsupported-runtime" || state === "remote"
                  ? "unsupported"
                  : state === "provider-failed" || state === "provider-timeout"
                    ? "stop-failed"
                    : "unavailable",
          },
        });
        expect(calls).toEqual([]);
        if (state === "provider-timeout") {
          expect(result).toMatchObject({ failure: { cause: { _tag: "TimeoutError" } } });
        }
        if (state === "runtime-raised" || state === "interaction-raised") {
          expect(yield* Ref.get(refused)).toEqual({
            threadId,
            ...targetModes,
            mode: state === "runtime-raised" ? "runtime" : "interaction",
          });
        }
      }
    }).pipe(Effect.provide(Layer.merge(layerTest, ThreadCommandExecutor.layer)));
  }),
);

it.effect.each([
  { status: "completed" as const, settles: true },
  { status: "failed" as const, settles: false },
  { status: "interrupted" as const, settles: false },
])("settleAfterRun settles only when the run $status", ({ status, settles }) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:settle-after-run");
    const threadId = ThreadId.make("thread:thread-management:settle-after-run");
    const runId = RunId.make("run:thread-management:settle-after-run");
    const dispatched: Array<string> = [];
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [{ id: runId, status }],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );

    yield* service.settleAfterRun({ projectId, threadId, runId });

    expect(dispatched).toEqual(settles ? ["thread.settle"] : []);
  }),
);

it.effect.each(["settle", "archive"] as const)(
  "a chat that asked to %s itself after its turn does so when the server restarts in between",
  (action) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:close-after-restart");
      const threadId = ThreadId.make("thread:close-after-restart");
      const runId = RunId.make("run:close-after-restart");
      let status = "running";
      const dispatched = yield* Queue.unbounded<string>();
      const server = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            streamStoredEventsFrom: () => Stream.never,
            getThreadShell: () =>
              Effect.succeed({ id: threadId, projectId, activeRunId: runId } as never),
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [{ id: runId, status }],
              } as unknown as OrchestrationV2ThreadProjection),
            dispatch: (command) =>
              Queue.offer(dispatched, command.type).pipe(
                Effect.as({ sequence: 1, storedEvents: [] } as never),
              ),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const request = { threadId, commandId: CommandId.make("close"), byOwnAgent: true };
      yield* Effect.gen(function* () {
        const service = yield* ThreadManagementService.ThreadManagementService;
        yield* action === "settle" ? service.settleThread(request) : service.archiveThread(request);
        yield* TestClock.adjust(0);
      }).pipe(Effect.provide(server));
      expect(yield* Queue.size(dispatched)).toBe(0);
      status = "completed";
      const started = <A, E, R>(body: Effect.Effect<A, E, R>) =>
        ThreadManagementService.ThreadManagementService.pipe(
          Effect.andThen(body),
          Effect.provide(server),
        );
      // Observe the actual atomic replacement, independent of directory notifications.
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const file = `${stateDir}/close-after-run.json`;
      const saved = yield* Deferred.make<void>();
      yield* started(
        Effect.gen(function* () {
          expect(yield* Queue.take(dispatched)).toBe(`thread.${action}`);
          yield* Deferred.await(saved);
          expect(yield* fs.readFileString(file)).toBe("[]");
        }),
      ).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            rename: (from, to) =>
              fs
                .rename(from, to)
                .pipe(
                  Effect.tap(() =>
                    to === file ? Deferred.succeed(saved, undefined) : Effect.void,
                  ),
                ),
          }),
        ),
      );
      yield* started(TestClock.adjust(0));
      expect(yield* Queue.size(dispatched)).toBe(0);
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "close-after-run-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "accepts message dispatch while provider startup for the same thread is suspended",
  () => {
    const dispatched: string[] = [];
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const dependencies = layerDispatchChokepointTest(ServerSettings.layerTest())(dispatched).pipe(
      Layer.provideMerge(TerminalHandoffState.layer),
    );
    return Effect.gen(function* () {
      const state = yield* TerminalHandoffState.TerminalHandoffState;
      const service = yield* ThreadManagementService.ThreadManagementService;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const startup = yield* state
        .withStart(
          threadId,
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const send = yield* service
        .dispatch({
          type: "message.dispatch",
          dispatchMode: { type: "queue_after_active" },
          commandId: CommandId.make("follow-up"),
          threadId,
          messageId: MessageId.make("follow-up"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
          text: "Next",
          attachments: [],
          createdBy: "user",
          creationSource: "mobile",
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust(0);
      const replyWhileProviderBlocked = send.pollUnsafe();
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(startup);
      expect((yield* Fiber.join(send)).sequence).toBe(1);
      expect(replyWhileProviderBlocked).toBeDefined();
      expect(dispatched).toEqual(["message.dispatch"]);
    }).pipe(Effect.provide(dependencies));
  },
);

it.effect("refuses sends while handing off and in Terminal, then allows sends after return", () => {
  const dispatched: string[] = [];
  const threadId = ThreadId.make("thread:thread-management:chokepoint");
  const dependencies = Layer.mergeAll(
    TerminalHandoffState.layer,
    layerDispatchChokepointTest(ServerSettings.layerTest())(dispatched).pipe(
      Layer.provide(TerminalHandoffState.layer),
    ),
  );
  return Effect.gen(function* () {
    const state = yield* TerminalHandoffState.TerminalHandoffState;
    const service = yield* ThreadManagementService.ThreadManagementService;
    const released = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const handoff = yield* state
      .handoff(
        threadId,
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(released))),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(started);
    const send = (name: string) =>
      service.dispatch({
        type: "message.dispatch",
        dispatchMode: { type: "start_immediately" },
        commandId: CommandId.make(name),
        threadId,
        messageId: MessageId.make(name),
        text: "Continue",
        attachments: [],
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
        createdBy: "user",
        creationSource: "web",
      });
    expect(yield* send("handing-off").pipe(Effect.flip)).toMatchObject({
      message: "This chat is being handed to Terminal. Try again in a moment.",
    });
    yield* Deferred.succeed(released, undefined);
    yield* Fiber.join(handoff);
    expect(yield* send("in-terminal").pipe(Effect.flip)).toMatchObject({
      message: "This chat is open in Terminal. Bring it back to send here.",
    });
    expect(dispatched).toEqual([]);
    // The phone can reconnect after Terminal opens and retry a message that already committed.
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    yield* receipts.insertIfAbsent({
      commandId: CommandId.make("accepted-before-handoff"),
      threadId,
      commandType: "message.dispatch",
      acceptedAt: yield* DateTime.now,
      resultSequence: 1,
      status: "accepted",
      error: null,
    });
    expect((yield* send("accepted-before-handoff")).sequence).toBe(1);
    yield* state.bringBack(threadId, () => Effect.void);
    yield* send("returned");
    expect(dispatched).toEqual(["message.dispatch", "message.dispatch"]);
  }).pipe(Effect.provide(dependencies));
});
it.effect(
  "continues the chosen comparison chat and settles the others without deleting chats or messages",
  () =>
    Effect.gen(function* () {
      const chatTabs = ChatTabs.make().store;

      const ids = ["compare-a", "compare-b", "compare-c"].map((id) => ThreadId.make(id));
      const projectId = ProjectId.make("compare-folder");
      const commands: import("@t3tools/contracts").OrchestrationV2ServerCommand[] = [];
      const records = new Map(
        ids.map((id, index) => [
          id,
          {
            thread: {
              id,
              projectId,
              title: "Build a tool",
              updatedAt: DateTime.makeUnsafe("2026-10-26T12:00:00.000Z"),
              deletedAt: null,
              modelSelection: {
                instanceId: ProviderInstanceId.make("account"),
                model: `live-${index}`,
              },
              settledOverride: null as string | null,
            },
            runs:
              index === 0
                ? []
                : [{ id: RunId.make(`run-${index}`), status: index === 1 ? "running" : "queued" }],
            runtimeRequests: [],
            messages: [{ text: "Keep this history" }],
          },
        ]),
      );
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.succeed(ChatTabs.ChatTabs, chatTabs)),
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadShell: (id) =>
              Effect.succeed(records.get(id)!.thread as unknown as OrchestrationV2ThreadShell),
            getThreadRecords: (id) =>
              Effect.succeed(records.get(id)! as unknown as OrchestrationV2ThreadProjection),
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                if (!("threadId" in command)) throw new Error("Unexpected project command");
                const record = records.get(command.threadId)!;
                if (command.type === "run.interrupt")
                  record.runs.forEach((run) => {
                    run.status = "interrupted";
                  });
                if (command.type === "queued-run.cancel")
                  record.runs.forEach((run) => {
                    run.status = "cancelled";
                  });
                if (command.type === "thread.settle") record.thread.settledOverride = "settled";
                return { sequence: commands.length, storedEvents: [] } as never;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );
      yield* service.updateChatTabs({
        action: "compare",
        comparison: { id: "compare", title: "Build a tool", threadIds: ids },
      });
      yield* service.updateChatTabs({
        action: "continue-comparison",
        comparisonId: "compare",
        threadId: ids[0]!,
      });
      expect(records.get(ids[0]!)?.thread.settledOverride).toBeNull();
      expect(records.get(ids[1]!)?.thread.settledOverride).toBe("settled");
      expect(records.get(ids[2]!)?.thread.settledOverride).toBe("settled");
      expect(commands.map((command) => command.type)).toEqual([
        "run.interrupt",
        "thread.settle",
        "queued-run.cancel",
        "thread.settle",
      ]);
      expect(records.size).toBe(3);
      for (const record of records.values())
        expect(record.messages).toEqual([{ text: "Keep this history" }]);
      expect(chatTabs.comparison(ids[0]!)).toBeNull();
    }),
);

it.effect(
  "groups compared chats before they exist, and continues without one that never came",
  () =>
    Effect.gen(function* () {
      const chatTabs = ChatTabs.make().store;
      const [chosen, never, other] = ["early-a", "early-b", "early-c"].map((id) =>
        ThreadId.make(id),
      );
      const now = DateTime.makeUnsafe("2026-10-26T12:00:00.000Z");
      const exists = new Set<string>();
      const commands: string[] = [];
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.succeed(ChatTabs.ChatTabs, chatTabs)),
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadShell: (id) =>
              Effect.succeed(
                exists.has(id)
                  ? ({ id, deletedAt: null, archivedAt: null, settledAt: null } as never)
                  : null,
              ),
            getThreadRecords: (id) =>
              exists.has(id)
                ? Effect.succeed({
                    thread: { id, deletedAt: null, archivedAt: null, updatedAt: now },
                    runs: [],
                    runtimeRequests: [],
                  } as never)
                : Effect.fail(
                    new Orchestrator.OrchestratorProjectionError({
                      threadId: id,
                      cause: "missing",
                    }),
                  ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(`${command.type}:${"threadId" in command ? command.threadId : ""}`);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );
      const group = { id: "early", title: "Tool", threadIds: [chosen!, never!, other!] };
      yield* service.updateChatTabs({ action: "compare", comparison: group });
      expect(chatTabs.comparison(chosen!)).toEqual(group);

      exists.add(chosen!).add(other!);
      // Some of a comparison's chats missing is still refused.
      const partly = { ...group, id: "partly" };
      expect(
        yield* Effect.flip(service.updateChatTabs({ action: "compare", comparison: partly })),
      ).toMatchObject({ message: "A comparison chat is unavailable. Try again in a moment." });

      yield* service.updateChatTabs({
        action: "continue-comparison",
        comparisonId: group.id,
        threadId: chosen!,
      });
      expect(commands).toEqual([`thread.settle:${other}`]);
      expect(chatTabs.comparison(chosen!)).toBeNull();
    }),
);

it.effect("keeps a failed continuation grouped for retry and reopens a settled choice", () =>
  Effect.gen(function* () {
    const chatTabs = ChatTabs.make().store;

    const chosen = ThreadId.make("compare-retry-a");
    const peer = ThreadId.make("compare-retry-b");
    const now = DateTime.makeUnsafe("2026-10-26T12:00:00.000Z");
    const group = { id: "compare-retry", title: "Tool", threadIds: [chosen, peer] };
    yield* chatTabs.command(
      { action: "compare", comparison: group },
      { titleOf: () => "Tool", now: 1 },
    );
    let failSettle = true;
    const commands: string[] = [];
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.succeed(ChatTabs.ChatTabs, chatTabs)),
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadShell: (id) =>
            Effect.succeed({
              id,
              deletedAt: null,
              archivedAt: null,
              settledAt: id === chosen ? now : null,
              updatedAt: now,
            } as unknown as OrchestrationV2ThreadShell),
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: peer, deletedAt: null, archivedAt: null, updatedAt: now },
              runs: [],
              runtimeRequests: [],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: (command) =>
            Effect.suspend(() => {
              commands.push(command.type);
              return failSettle
                ? Effect.fail(
                    new Orchestrator.OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: "still stopping",
                    }),
                  )
                : Effect.succeed({ sequence: 1, storedEvents: [] } as never);
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const input = {
      action: "continue-comparison" as const,
      comparisonId: group.id,
      threadId: chosen,
    };
    expect((yield* Effect.result(service.updateChatTabs(input)))._tag).toBe("Failure");
    expect(chatTabs.comparison(chosen)).toEqual(group);
    failSettle = false;
    yield* service.updateChatTabs(input);
    expect(commands).toEqual(["thread.settle", "thread.settle", "thread.unsettle"]);
    expect(chatTabs.comparison(chosen)).toBeNull();
  }),
);

it.effect("distinguishes accepted launch claims from rejected command receipts", () =>
  Effect.gen(function* () {
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const threadId = ThreadId.make("thread:receipt-status");
    for (const status of ["accepted", "rejected"] as const) {
      const commandId = CommandId.make(`receipt-status:${status}`);
      yield* receipts.insertIfAbsent({
        commandId,
        threadId,
        commandType: "thread.metadata.update",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status,
        error: status === "rejected" ? "Thread is no longer empty" : null,
      });
      expect(yield* threads.hasReceipt(commandId)).toBe(true);
      expect(yield* threads.hasReceipt(commandId, { acceptedOnly: true })).toBe(
        status === "accepted",
      );
    }
  }).pipe(
    Effect.provide(
      layerThreadManagementTest(ServerSettings.layerTest()).pipe(
        Layer.provideMerge(layerReceiptsTest),
      ),
    ),
  ),
);

it.effect("leaves remote delegated stops to their owner without opening a local child", () =>
  Effect.gen(function* () {
    const parentThreadId = ThreadId.make("thread:remote-stop-parent");
    const lookedUp: ThreadId[] = [];
    const layer = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(Layer.mock(Orchestrator.OrchestratorV2)({})),
      Layer.provideMerge(
        Layer.effectDiscard(
          LocalSubagentResources.register({
            query: (threadId) =>
              Effect.sync(() => {
                lookedUp.push(threadId!);
                return [];
              }),
            liveWork: () => Effect.succeed(new Set()),
            stopThread: () => Effect.die("Remote children must not be stopped locally"),
          }),
        ).pipe(Layer.provideMerge(ExecutionResources.layer)),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      yield* service.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:remote-stop"),
      });
    }).pipe(Effect.provide(layer));
    expect(lookedUp).toEqual([parentThreadId]);
  }),
);

it.effect(
  "stops local descendants after their parent was deleted and replays stable stop ids",
  () =>
    Effect.gen(function* () {
      const root = ThreadId.make("thread:deleted-owner");
      const child = ThreadId.make("thread:child-owner");
      const grandchild = ThreadId.make("thread:grandchild-owner");
      const commands: Extract<
        import("@t3tools/contracts").OrchestrationV2ServerCommand,
        { type: "thread.stop" }
      >[] = [];
      const records = new Map([
        [
          root,
          {
            thread: { id: root, deletedAt: "2026-01-01" },
            subagents: [{ origin: "app_owned", childThreadId: child }],
          },
        ],
        [
          child,
          {
            thread: { id: child },
            subagents: [{ origin: "app_owned", childThreadId: grandchild }],
          },
        ],
        [grandchild, { thread: { id: grandchild }, subagents: [] }],
      ]);
      const layer = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadRecords: (threadId) =>
              Effect.succeed(records.get(threadId) as unknown as OrchestrationV2ThreadProjection),
            dispatch: (command) =>
              Effect.sync(() => {
                if (command.type === "thread.stop") commands.push(command);
                return { storedEvents: [], sequence: 0 };
              }),
          }),
        ),
        Layer.provideMerge(
          Layer.effectDiscard(
            LocalSubagentResources.register({
              query: (threadId) =>
                Effect.succeed(
                  (records.get(threadId!)?.subagents ?? []).map(
                    (task): ExecutionResources.ExecutionResource => ({
                      id: task.childThreadId,
                      owner: { threadId: threadId!, taskId: task.childThreadId },
                      workspace: { type: "local", cwd: null },
                      state: "running",
                      cleanupPin: true,
                      stop: { type: "subagent", threadId: task.childThreadId },
                    }),
                  ),
                ),
              liveWork: () => Effect.succeed(new Set()),
              stopThread: (command) =>
                Effect.sync(() => {
                  commands.push(command);
                }),
            }),
          ).pipe(Layer.provideMerge(ExecutionResources.layer)),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      yield* Effect.gen(function* () {
        const service = yield* ThreadManagementService.ThreadManagementService;
        const stop = {
          threadId: root,
          commandId: CommandId.make("delete-owner"),
          reason: "Parent thread deleted.",
        };
        yield* service.stopDelegatedTasks(stop);
        yield* service.stopDelegatedTasks(stop);
      }).pipe(Effect.provide(layer));
      expect(commands.map((command) => command.threadId)).toEqual([
        child,
        grandchild,
        child,
        grandchild,
      ]);
      expect(commands.slice(2)).toEqual(commands.slice(0, 2));
      expect(
        commands.every(
          (command) => command.type === "thread.stop" && command.stopDelegatedTasks === false,
        ),
      ).toBe(true);
      expect(records.size).toBe(3);
    }),
);

it.effect.each(["before", "after"] as const)(
  "waitForThreadStartup calls a chat whose first try failed %s the wait still starting while a retry is due",
  (when) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:startup-retry");
      const runId = RunId.make("run:startup-retry");
      let shellReads = 0;
      const layer = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadShell: () =>
              Effect.sync(
                () =>
                  (when === "after" && ++shellReads === 1
                    ? { id: threadId, latestRunId: runId, status: "starting" }
                    : {
                        id: threadId,
                        latestRunId: runId,
                        status: "failed",
                        lastError: "Overloaded",
                        providerRetryAt: "2026-12-24T12:00:00.000Z",
                      }) as OrchestrationV2ThreadShell,
              ),
            streamStoredEventsFrom: (
              input: Parameters<
                Orchestrator.OrchestratorV2["Service"]["streamStoredEventsFrom"]
              >[0],
            ) =>
              input?.eventType === "run.updated"
                ? Stream.make({
                    event: {
                      type: "run.updated",
                      threadId,
                      payload: { id: runId, status: "failed" },
                    },
                  } as OrchestrationV2StoredEvent)
                : Stream.never,
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layer),
      );
      expect(yield* service.waitForThreadStartup({ threadId, runId, afterSequence: 0 })).toEqual({
        startup: "still starting",
      });
    }),
);

it.effect.each([
  ["cancelled", null, { startup: "failed", error: "Stopped before it began." }],
  ["interrupted", null, { startup: "failed", error: "Stopped before it began." }],
  ["interrupted", "2026-12-24T12:00:00.000Z", { startup: "started" }],
] as const)(
  "waitForThreadStartup tells a chat stopped before it began (%s, started %s) from one that ran",
  ([status, startedAt, expected]) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:startup-stopped");
      const runId = RunId.make("run:startup-stopped");
      const layer = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadShell: () =>
              Effect.succeed({
                id: threadId,
                latestRunId: runId,
                status: "idle",
              } as OrchestrationV2ThreadShell),
            streamStoredEventsFrom: (input) =>
              input?.eventType === "run.updated"
                ? Stream.make({
                    event: {
                      type: "run.updated",
                      threadId,
                      payload: { id: runId, status, startedAt },
                    },
                  } as unknown as OrchestrationV2StoredEvent)
                : Stream.never,
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layer),
      );
      expect(yield* service.waitForThreadStartup({ threadId, runId, afterSequence: 0 })).toEqual(
        expected,
      );
    }),
);

it.effect.each(["failed", "started", "still starting"] as const)(
  "waitForThreadStartup returns %s after provider activity or its bounded wait",
  (expected) =>
    Effect.gen(function* () {
      const subscribed = yield* Deferred.make<void>();
      const updates = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const threadId = ThreadId.make("thread:startup");
      const runId = RunId.make("run:startup");
      const shell = {
        id: threadId,
        latestRunId: runId,
        status: expected === "failed" ? "failed" : "running",
        lastError: "Budget exhausted. Add credits or raise the spending limit.",
      } as OrchestrationV2ThreadShell;
      let shellReads = 0;
      const layer = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadShell: () =>
              Effect.sync(() => ({
                ...shell,
                status: ++shellReads === 1 ? ("starting" as const) : shell.status,
              })),
            streamStoredEventsFrom: (
              input: Parameters<
                Orchestrator.OrchestratorV2["Service"]["streamStoredEventsFrom"]
              >[0],
            ) =>
              input?.eventType === "run.updated"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(updates)),
                  )
                : Stream.never,
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layer),
      );
      const startAt = yield* Clock.currentTimeMillis;
      const fiber = yield* service.waitForThreadStartup({ threadId, runId, afterSequence: 0 }).pipe(
        Effect.flatMap((result) =>
          Effect.gen(function* () {
            return { result, finishedAt: yield* Clock.currentTimeMillis };
          }),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      yield* Queue.offer(updates, {
        event: {
          type: "turn-item.updated",
          threadId,
          payload: { type: "command_execution", runId, providerTurnId: null, nativeItemRef: null },
        },
      } as OrchestrationV2StoredEvent);
      // The live incident failed twelve seconds after creation, with no provider output.
      yield* TestClock.adjust(expected === "still starting" ? "20 seconds" : "12 seconds");
      if (expected !== "still starting")
        yield* Queue.offer(updates, {
          event:
            expected === "started"
              ? {
                  type: "turn-item.updated",
                  threadId,
                  payload: { type: "assistant_message", runId, text: "Starting the simulation" },
                }
              : { type: "run.updated", threadId, payload: { id: runId, status: "failed" } },
        } as OrchestrationV2StoredEvent);
      const { result, finishedAt } = yield* Fiber.join(fiber);
      expect(finishedAt - startAt).toBeGreaterThanOrEqual(
        expected === "still starting" ? 20_000 : 12_000,
      );
      expect(result.startup).toBe(expected);
      if (expected === "failed") expect(result.error).toContain("Budget exhausted");
    }),
);
