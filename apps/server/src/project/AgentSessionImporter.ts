import {
  ASSISTANT_TURN_FRAMING_NOTICE_PREFIX,
  DEFAULT_MODEL,
  CommandId,
  NativeSessionError,
  type NativeSessionDiscoverInput,
  type NativeSessionOpenInput,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  DEFAULT_SERVER_SETTINGS,
  AgentSessionImportProjectChangedError,
  AgentSessionImportProjectNotFoundError,
  AgentSessionImportSource,
  AgentSessionScanError,
  AgentSessionSource,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  REMEMBER_CHAT_RUNTIME_MODE,
  ThreadId,
  TurnItemId,
  type AgentSessionImportInput,
  type AgentSessionImportResult,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { importedSessionThreadId } from "../orchestration-v2/importedSession.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as ProjectService from "./ProjectService.ts";

const isNativeSessionError = Schema.is(NativeSessionError);
const IMPORT_EVENT_PREFIX = "agent-session-import:v2";

const CLAUDE_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const decodeImportedTranscriptPayload = Schema.decodeUnknownOption(
  Schema.Struct({
    cwd: Schema.optional(Schema.String),
    importedTranscripts: Schema.optional(Schema.Array(AgentSessionImportSource)),
  }),
);

class AgentSessionUnresumableSessionError extends Schema.TaggedError<AgentSessionUnresumableSessionError>()(
  "AgentSessionUnresumableSessionError",
  {
    source: AgentSessionSource,
    providerSessionId: Schema.String,
  },
) {
  override get message(): string {
    return `Session '${this.providerSessionId}' from '${this.source}' cannot be resumed.`;
  }
}

class AgentSessionThreadProjectConflictError extends Schema.TaggedError<AgentSessionThreadProjectConflictError>()(
  "AgentSessionThreadProjectConflictError",
  {
    threadId: ThreadId,
    expectedProjectId: ProjectId,
    actualProjectId: ProjectId,
  },
) {
  override get message(): string {
    return `Imported thread '${this.threadId}' belongs to project '${this.actualProjectId}', not '${this.expectedProjectId}'.`;
  }
}

class AgentSessionThreadModifiedError extends Schema.TaggedError<AgentSessionThreadModifiedError>()(
  "AgentSessionThreadModifiedError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Imported thread '${this.threadId}' already contains non-imported activity.`;
  }
}

// ACP imports read the history while holding the session-mutation lock, and an agent can
// leave session/resume or initialize unanswered. Longer than session/load's own deadline.
const NATIVE_HISTORY_READ_TIMEOUT = "2 minutes";

/**
 * Whether a thread bound to a native session still lacks its native history.
 * Once a turn has run, the native session also holds that turn's messages, so
 * its history can no longer be imported as run-less items.
 */
export function isNativeHistoryPending(input: {
  readonly historyOrigin: OrchestrationV2AppThread["historyOrigin"];
  readonly hasRun: boolean;
}): boolean {
  return input.historyOrigin !== "v1_import" && !input.hasRun;
}

function dateTime(value: string): DateTime.Utc {
  return DateTime.makeUnsafe(value);
}

type HistoryMessage = Omit<AgentSessionScanner.AgentSessionThreadMessage, "role"> & {
  readonly role: AgentSessionScanner.AgentSessionThreadMessage["role"] | "reasoning";
  readonly framingCut?: { readonly cutText: string; readonly notice: string };
};

function messageEvents(input: {
  readonly threadId: ThreadId;
  readonly index: number;
  readonly ordinal?: number;
  readonly message: HistoryMessage;
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const ordinal = input.ordinal ?? input.index + 1;
  const suffix = String(input.index).padStart(6, "0");
  const messageId = MessageId.make(`${input.threadId}:${suffix}`);
  const turnItemId = TurnItemId.make(
    `${IMPORT_EVENT_PREFIX}:turn-item:${input.threadId}:${suffix}`,
  );
  const at = dateTime(input.message.createdAt);
  const common = {
    id: turnItemId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };
  const turnItemEvent = (payload: OrchestrationV2TurnItem): OrchestrationV2DomainEvent => ({
    id: EventId.make(payload.id),
    type: "turn-item.updated",
    threadId: input.threadId,
    occurredAt: at,
    payload,
  });
  if (input.message.role === "reasoning") {
    return [
      turnItemEvent({ ...common, type: "reasoning", text: input.message.text, streaming: false }),
    ];
  }
  const message: OrchestrationV2ConversationMessage = {
    createdBy: input.message.role === "user" ? "user" : "agent",
    creationSource: "server",
    id: messageId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    role: input.message.role,
    text: input.message.text,
    attachments: [],
    streaming: false,
    createdAt: at,
    updatedAt: at,
  };
  const turnItem: OrchestrationV2TurnItem =
    input.message.role === "user"
      ? {
          ...common,
          createdBy: "user",
          creationSource: "server",
          type: "user_message",
          messageId,
          inputIntent: "turn_start",
          text: input.message.text,
          attachments: [],
        }
      : {
          ...common,
          type: "assistant_message",
          messageId,
          text: input.message.text,
          streaming: false,
          ...(input.message.framingCut === undefined
            ? {}
            : { cutText: input.message.framingCut.cutText }),
        };
  return [
    {
      id: EventId.make(`${IMPORT_EVENT_PREFIX}:message:${input.threadId}:${suffix}`),
      type: "message.updated",
      threadId: input.threadId,
      occurredAt: at,
      payload: message,
    },
    turnItemEvent(turnItem),
    ...(input.message.framingCut === undefined
      ? []
      : [
          turnItemEvent({
            ...common,
            id: TurnItemId.make(ASSISTANT_TURN_FRAMING_NOTICE_PREFIX + turnItemId),
            ordinal: ordinal + 1,
            type: "system_notice",
            message: input.message.framingCut.notice,
          }),
        ]),
  ];
}

const make = Effect.gen(function* () {
  const scanner = yield* AgentSessionScanner.AgentSessionScanner;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
  const nativeOpenLock = yield* Semaphore.make(1);
  const findImported = Effect.fn("AgentSessionImporter.findImported")(function* (
    providerInstanceId: string,
    nativeId: string,
    nativeBindings?: ReadonlyArray<{
      readonly providerInstanceId: string;
      readonly nativeId: string;
      readonly threadId: ThreadId;
    }>,
  ) {
    const bindings =
      nativeBindings ??
      (yield* projections.findNativeSessionThreads([{ providerInstanceId, nativeId }]));
    const binding = bindings.find(
      (candidate) =>
        candidate.providerInstanceId === providerInstanceId && candidate.nativeId === nativeId,
    );
    if (binding) return binding.threadId;
    const threadId = importedSessionThreadId(providerInstanceId, nativeId);
    const records = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
    return Option.isSome(records) && records.value.thread.deletedAt === null ? threadId : null;
  });
  const nativeError = (cause: unknown) =>
    isNativeSessionError(cause) ? cause : new NativeSessionError({ reason: "import-failed" });
  const discoverNative = Effect.fn("AgentSessionImporter.discoverNative")(function* (
    input: NativeSessionDiscoverInput,
  ) {
    const page = yield* scanner.discoverNative(input);
    const bindings = yield* projections
      .findNativeSessionThreads(page.sessions)
      .pipe(Effect.mapError(nativeError));
    const sessions = yield* Effect.forEach(page.sessions, (session) =>
      Effect.gen(function* () {
        const importedThreadId = yield* findImported(
          session.providerInstanceId,
          session.nativeId,
          bindings,
        ).pipe(Effect.mapError(nativeError));
        return { ...session, importedThreadId };
      }),
    );
    return { ...page, sessions };
  });
  const previewNative = Effect.fn("AgentSessionImporter.previewNative")(function* (input: {
    readonly sessionKey: string;
  }) {
    const preview = yield* scanner.previewNative(input);
    const importedThreadId = yield* findImported(
      preview.session.providerInstanceId,
      preview.session.nativeId,
    ).pipe(Effect.mapError(nativeError));
    return { ...preview, session: { ...preview.session, importedThreadId } };
  });
  /**
   * Adds what a terminal wrote since the import. Only to a chat in which nothing ran: any other
   * has messages of its own.
   */
  const addLaterMessages = (
    threadId: ThreadId,
    messages: ReadonlyArray<AgentSessionScanner.AgentSessionThreadMessage>,
  ) =>
    threadCommands.withLock(
      threadId,
      Effect.gen(function* () {
        const stored = yield* orchestrator.getThreadRecords(threadId, ["messages", "runs"]);
        if (stored.runs.length > 0 || stored.messages.length > messages.length) return;
        const changed = messages.flatMap((message, index) => {
          const known = stored.messages[index];
          return known?.role === message.role && known.text === message.text
            ? []
            : messageEvents({ threadId, index, message });
        });
        if (changed.length === 0) return;
        // The import's event ids name each message once. A later version needs its own.
        const events = yield* Effect.forEach(changed, (event) =>
          Effect.map(idAllocator.allocate.event({ threadId }), (id) => ({ ...event, id })),
        );
        yield* eventSink.write({ events });
      }),
    );
  /**
   * A deleted chat keeps its id, so its session then opens in a chat with the next free one.
   * `keepsDeletedIn` is a project whose deleted chats stay deleted: only one that went away with
   * another project makes room.
   */
  const openThreadId = Effect.fn("AgentSessionImporter.openThreadId")(function* (
    source: AgentSessionImportSource,
    keepsDeletedIn?: ProjectId,
  ) {
    const first = importedSessionThreadId(source.providerInstanceId, source.providerSessionId);
    for (let chat = 1; ; chat++) {
      const threadId = chat === 1 ? first : ThreadId.make(`${first}:${chat}`);
      const records = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
      if (
        Option.isNone(records) ||
        records.value.thread.deletedAt == null ||
        records.value.thread.projectId === keepsDeletedIn
      )
        return threadId;
    }
  });
  const importAgentThread = Effect.fn("importAgentThreadV2")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
    outcome: Extract<AgentSessionScanner.AgentSessionRecentThread, { readonly _tag: "Importable" }>,
    threadId: ThreadId,
  ) {
    const source = outcome.source;
    const thread = outcome.thread;
    if (
      thread.source === "claudeAgent" &&
      !CLAUDE_SESSION_ID_PATTERN.test(thread.providerSessionId)
    ) {
      return yield* new AgentSessionUnresumableSessionError({
        source: thread.source,
        providerSessionId: thread.providerSessionId,
      });
    }
    const existing = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
    if (Option.isSome(existing)) {
      if (existing.value.thread.projectId !== projectId) {
        return yield* new AgentSessionThreadProjectConflictError({
          threadId,
          expectedProjectId: projectId,
          actualProjectId: existing.value.thread.projectId,
        });
      }
      if (existing.value.thread.historyOrigin !== "v1_import") {
        return yield* new AgentSessionThreadModifiedError({ threadId });
      }
      yield* addLaterMessages(threadId, thread.messages);
      yield* runtimes.recordImportedTranscript({ threadId, source });
      return true;
    }

    const driver = ProviderDriverKind.make(thread.source);
    const model = thread.model ?? DEFAULT_MODEL_BY_PROVIDER[driver] ?? DEFAULT_MODEL;
    const providerThreadId = idAllocator.derive.providerThread({
      driver,
      nativeThreadId: thread.providerSessionId,
    });
    const createdAt = dateTime(thread.createdAt);
    const updatedAt = dateTime(thread.updatedAt);
    const runtimeMode =
      REMEMBER_CHAT_RUNTIME_MODE && Option.isSome(serverSettings)
        ? resolveProjectSettings(
            yield* serverSettings.value.getSettings.pipe(
              Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS),
            ),
            projectId,
          ).settings.defaultRuntimeMode
        : DEFAULT_RUNTIME_MODE;
    const appThread: OrchestrationV2AppThread = {
      createdBy: "system",
      creationSource: "server",
      id: threadId,
      projectId: projectId,
      title: thread.title.trim() === "" ? "Untitled thread" : thread.title,
      providerInstanceId: thread.providerInstanceId,
      modelSelection: { instanceId: thread.providerInstanceId, model },
      runtimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      branch: null,
      worktreePath: null,
      linkedPullRequest: null,
      branchPullRequest: null,
      activeProviderThreadId: providerThreadId,
      historyOrigin: "v1_import",
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdAt,
      updatedAt,
      archivedAt: null,
      settledOverride: "settled",
      settledAt: updatedAt,
      unsettledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    const providerThread: OrchestrationV2ProviderThread = {
      id: providerThreadId,
      driver,
      providerInstanceId: thread.providerInstanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: {
        driver,
        nativeId: thread.providerSessionId,
        strength: "strong",
      },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      createdAt,
      updatedAt,
    };

    yield* runtimes.upsert(
      {
        threadId,
        providerName: driver,
        providerInstanceId: thread.providerInstanceId,
        adapterKey: driver,
        runtimeMode,
        status: "stopped",
        lastSeenAt: thread.updatedAt,
        resumeCursor:
          thread.source === "codex"
            ? { threadId: thread.providerSessionId }
            : { threadId, resume: thread.providerSessionId },
        runtimePayload: { cwd: workspaceRoot },
      },
      { onConflict: "ignore" },
    );
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${threadId}:created`),
          type: "thread.created",
          threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: createdAt,
          payload: appThread,
        },
        ...thread.messages.flatMap((message, index) => messageEvents({ threadId, index, message })),
        {
          id: EventId.make(`${IMPORT_EVENT_PREFIX}:provider-thread:${threadId}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: updatedAt,
          payload: providerThread,
        },
      ],
    });
    yield* runtimes.recordImportedTranscript({ threadId, source });
    return true;
  });

  const importRecentAgentThreads = Effect.fn("importRecentAgentThreadsV2")(function* (
    input: AgentSessionImportInput,
  ) {
    const project = yield* projects.getById(input.projectId).pipe(
      Effect.mapError((cause) => new AgentSessionScanError({ operation: "read-projects", cause })),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(new AgentSessionImportProjectNotFoundError({ projectId: input.projectId })),
          onSome: Effect.succeed,
        }),
      ),
    );
    if (
      input.expectedWorkspaceRoot !== undefined &&
      normalizeProjectPathForComparison(project.workspaceRoot) !==
        normalizeProjectPathForComparison(input.expectedWorkspaceRoot)
    ) {
      return yield* new AgentSessionImportProjectChangedError({ projectId: input.projectId });
    }
    const runtimeRows = yield* runtimes
      .list()
      .pipe(
        Effect.mapError(
          (cause) => new AgentSessionScanError({ operation: "read-projects", cause }),
        ),
      );
    const completedSources = (yield* Effect.forEach(runtimeRows, (runtime) =>
      Effect.gen(function* () {
        const payload = decodeImportedTranscriptPayload(runtime.runtimePayload);
        if (
          Option.isNone(payload) ||
          !payload.value.importedTranscripts?.length ||
          payload.value.cwd === undefined ||
          normalizeProjectPathForComparison(payload.value.cwd) !==
            normalizeProjectPathForComparison(project.workspaceRoot)
        ) {
          return [];
        }
        // The project was removed with its chats and added again: they are no longer here.
        const chat = yield* Effect.option(orchestrator.getThreadRecords(runtime.threadId, []));
        const wentWithItsProject = Option.exists(
          chat,
          ({ thread }) => thread.deletedAt != null && thread.projectId !== input.projectId,
        );
        return wentWithItsProject ? [] : payload.value.importedTranscripts;
      }),
    )).flat();
    const outcomes = scanner.recentThreads(project.workspaceRoot, completedSources);
    const importedThreadIds = new Set<ThreadId>();
    let importedCount = 0;
    let skippedCount = 0;

    yield* Stream.runForEach(outcomes, (outcome) =>
      Effect.gen(function* () {
        if (outcome._tag === "Skipped") {
          skippedCount += 1;
          return;
        }
        const source = outcome.source;
        const threadId = yield* openThreadId(source, input.projectId);
        if (outcome._tag === "AlreadyImported") {
          importedThreadIds.add(threadId);
          importedCount += 1;
          return;
        }
        if (outcome._tag === "Duplicate") {
          if (importedThreadIds.has(threadId)) {
            yield* runtimes.recordImportedTranscript({ threadId, source }).pipe(Effect.ignore);
          }
          return;
        }

        const imported = yield* importAgentThread(
          input.projectId,
          project.workspaceRoot,
          outcome,
          threadId,
        ).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not import an agent session", {
              provider: outcome.thread.source,
              sessionId: outcome.thread.providerSessionId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
        if (imported) {
          importedThreadIds.add(threadId);
          importedCount += 1;
        } else {
          skippedCount += 1;
        }
      }),
    );

    return { importedCount, skippedCount } satisfies AgentSessionImportResult;
  });

  /** Brings an imported chat up to its session file, when a terminal has gone on with it. */
  const readAgain = Effect.fn("AgentSessionImporter.readAgain")(function* (
    threadId: ThreadId,
    selected: Effect.Success<ReturnType<typeof scanner.selectNative>>,
  ) {
    const { session, file } = selected;
    if (!threadId.startsWith(importedSessionThreadId(session.providerInstanceId, session.nativeId)))
      return;
    const { thread, runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
    if (thread.historyOrigin !== "v1_import" || runs.length > 0) return;
    const imported = Option.flatMap(yield* runtimes.getByThreadId({ threadId }), (runtime) =>
      decodeImportedTranscriptPayload(runtime.runtimePayload),
    );
    const isRead = Option.exists(imported, ({ importedTranscripts = [] }) =>
      importedTranscripts.some(
        (source) =>
          source.filePath === file.filePath && source.mtimeMs === Date.parse(session.lastActiveAt),
      ),
    );
    if (isRead) return;
    const { cwd, outcome } = yield* scanner.readNative(session.sessionKey);
    yield* importAgentThread(thread.projectId, cwd, outcome, threadId);
  });

  const openNative = Effect.fn("AgentSessionImporter.openNative")(function* (
    input: NativeSessionOpenInput,
  ) {
    const selected = yield* scanner.selectNative(input.sessionKey);
    if (selected.session.mayBeActive && input.confirmActive !== true)
      return yield* new NativeSessionError({ reason: "active" });
    const existing = yield* findImported(
      selected.session.providerInstanceId,
      selected.session.nativeId,
    ).pipe(Effect.mapError(nativeError));
    if (existing !== null) {
      // The chat opens as it is when the file cannot be read now.
      yield* readAgain(existing, selected).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not add the later messages of a terminal session", {
            threadId: existing,
            cause,
          }),
        ),
      );
      return { threadId: existing, reused: true };
    }
    const { cwd, outcome } = yield* scanner.readNative(input.sessionKey);
    const refreshed = yield* scanner.selectNative(input.sessionKey);
    if (refreshed.session.mayBeActive && input.confirmActive !== true)
      return yield* new NativeSessionError({ reason: "active" });
    // What a session in use gains meanwhile comes in when it is opened again.
    if (
      input.confirmActive !== true &&
      Date.parse(refreshed.session.lastActiveAt) !== outcome.source.mtimeMs
    )
      return yield* new NativeSessionError({ reason: "changed" });
    // Ids of its own each time: with those of a removed project, its receipt would answer.
    const projectId = yield* idAllocator.allocate
      .project({ fixtureName: "terminal-session" })
      .pipe(Effect.mapError(nativeError));
    const { project } = yield* projects
      .bootstrap({
        commandId: CommandId.make(`native-session:workspace:${projectId}`),
        projectId,
        title:
          cwd
            .replace(/[\\/]+$/, "")
            .split(/[\\/]/)
            .at(-1) || cwd,
        workspaceRoot: cwd,
      })
      .pipe(Effect.mapError(nativeError));
    const threadId = yield* openThreadId(outcome.source);
    yield* importAgentThread(project.id, cwd, outcome, threadId).pipe(Effect.mapError(nativeError));
    return { threadId, reused: false };
  });
  /**
   * Loading a native session replays its history only into the adapter's own
   * snapshot, so copy that snapshot into the thread as run-less history. The
   * `v1_import` origin keeps it in forks and marks the import done, so a call
   * after a failed read repairs the thread and any later call does nothing.
   */
  const importNativeHistory = Effect.fn("importNativeHistoryV2")(function* (input: {
    readonly threadId: ThreadId;
    readonly workspaceRoot: string;
  }) {
    const pendingThread = Effect.map(
      orchestrator.getThreadRecords(input.threadId, ["providerThreads", "runs"]),
      (records) =>
        isNativeHistoryPending({
          historyOrigin: records.thread.historyOrigin,
          hasRun: records.runs.length > 0,
        })
          ? records
          : null,
    );
    // Thread commands write whole thread rows, so hold their lock from the
    // re-read through the write to keep both this marker and their changes.
    const commit = (messages: ReadonlyArray<HistoryMessage>) =>
      threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          const current = yield* pendingThread;
          if (current === null) return 0;
          let ordinal = 1;
          yield* eventSink.write({
            events: [
              ...messages.flatMap((message, index) => {
                const events = messageEvents({ threadId: input.threadId, index, ordinal, message });
                ordinal += message.framingCut === undefined ? 1 : 2;
                return events;
              }),
              {
                id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${input.threadId}:native-history`),
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: current.thread.providerInstanceId,
                occurredAt: yield* DateTime.now,
                payload: { ...current.thread, historyOrigin: "v1_import" },
              },
            ],
          });
          return messages.length;
        }),
      );
    const records = yield* pendingThread;
    if (records === null) return 0;
    const { thread, providerThreads } = records;
    const providerThread = providerThreads.find(
      (candidate) => candidate.appThreadId === input.threadId && candidate.nativeThreadRef !== null,
    );
    const nativeThreadId = providerThread?.nativeThreadRef?.nativeId;
    if (providerThread === undefined || nativeThreadId == null) return 0;
    const providerSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId: providerThread.providerInstanceId,
      threadId: input.threadId,
    });
    // The registry admits this open against sign-in changes, like any other open.
    const adapter = yield* registry.get(thread.modelSelection.instanceId);
    const snapshot = yield* adapter
      .openSession({
        threadId: input.threadId,
        providerSessionId,
        modelSelection: thread.modelSelection,
        runtimePolicy: {
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          cwd: thread.worktreePath ?? input.workspaceRoot,
        },
        initialNativeThreadId: nativeThreadId,
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      })
      .pipe(
        Effect.flatMap((session) =>
          // An agent that only resumes tells no messages. That is not an empty conversation.
          session.providerSession.capabilities.threads.canReadThreadSnapshot
            ? session.readThreadSnapshot({ providerThread })
            : Effect.succeed(null),
        ),
        Effect.timeout(NATIVE_HISTORY_READ_TIMEOUT),
        Effect.scoped,
      );
    if (snapshot === null) return 0;
    const reasoningIds = new Set(snapshot.reasoningMessageIds);
    const messages = snapshot.messages.flatMap((message) => {
      const framingCut = snapshot.assistantFramingCuts?.get(message.id);
      return (message.role === "user" || message.role === "assistant") &&
        (message.text.trim() !== "" || framingCut !== undefined)
        ? [
            {
              role: reasoningIds.has(message.id) ? ("reasoning" as const) : message.role,
              text: message.text,
              createdAt: DateTime.formatIso(message.createdAt),
              ...(framingCut === undefined ? {} : { framingCut }),
            },
          ]
        : [];
    });
    // Loading the session can take a while, and the thread is usable meanwhile.
    return yield* commit(messages);
  });

  return {
    importNativeHistory,
    importRecentAgentThreads,
    discoverNative,
    previewNative,
    openNative: (input: NativeSessionOpenInput) =>
      openNative(input).pipe(nativeOpenLock.withPermits(1)),
  };
});

type AgentSessionImporterShape = Effect.Success<typeof make>;

export class AgentSessionImporter extends Context.Service<
  AgentSessionImporter,
  AgentSessionImporterShape
>()("t3/project/AgentSessionImporter") {}

export const layer = Layer.effect(AgentSessionImporter, make);
