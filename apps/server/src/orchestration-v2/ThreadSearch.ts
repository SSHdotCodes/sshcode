import {
  EnvironmentId,
  IsoDateTime,
  OrchestrationV2AppThread,
  isHelperThreadId,
  MODEL_MANAGER_THREAD_ID_PREFIX,
  OVERVIEW_THREAD_ID_PREFIX,
  MessageId,
  ProjectId,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  ThreadId,
  defaultInstanceIdForDriver,
  OrchestrationThreadSearchSource,
  type OrchestrationSearchThreadsInput,
  type OrchestrationSearchThreadsResult,
  type OrchestrationThreadSearchMatch,
  type OrchestrationV2DomainEvent,
  type ThreadSearchStatus,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { isKnownBotThread } from "@t3tools/provider-core/server/orchestrationInstructions";
import { compareThreadSearchOrder, threadSearchFolderName } from "@t3tools/shared/threadSearch";
import { isTeamBoardNoteMessageId, TEAM_BOARD_NOTE_PREFIX } from "@t3tools/shared/teamBoardNote";
import { threadPullRequestSearchTerms } from "@t3tools/shared/threadPullRequests";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ServerConfig from "../config.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as EventSink from "./EventSink.ts";
import { hiddenChatMessage } from "./hiddenMessages.ts";
import { openSearchIndex } from "./ThreadSearchIndex.ts";
import {
  DEFAULT_EMBEDDING_CONFIG,
  EmbeddingConfig,
  embed,
  fuseSearchResults,
} from "./ThreadSearchEmbeddings.ts";

/** Carries no query text: search input is user content. */
export class ThreadSearchError extends Schema.TaggedError<ThreadSearchError>()(
  "ThreadSearchError",
  {
    operation: Schema.Literals(["query", "decode"]),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Thread search ${this.operation} failed.`;
  }
}
const SearchActivityRow = Schema.Struct({
  threadId: ThreadId,
  activityAt: IsoDateTime,
  firstUserMessageId: Schema.NullOr(MessageId),
});
const MovedToChat = Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId });
const SearchThreadContext = Schema.fromJsonString(
  Schema.Struct({
    branch: OrchestrationV2AppThread.fields.branch,
    worktreePath: OrchestrationV2AppThread.fields.worktreePath,
    pullRequests: OrchestrationV2AppThread.fields.pullRequests,
    linkedPullRequest: OrchestrationV2AppThread.fields.linkedPullRequest,
    branchPullRequest: OrchestrationV2AppThread.fields.branchPullRequest,
    movedTo: Schema.NullOr(MovedToChat),
  }),
);
const ThreadRow = Schema.Struct({
  ...SearchActivityRow.fields,
  projectId: ProjectId,
  title: Schema.String,
  archived: Schema.Number,
  projectTitle: Schema.String,
  workspaceRoot: Schema.String,
  context: SearchThreadContext,
  model: Schema.NullOr(Schema.String),
  providerInstanceId: Schema.NullOr(Schema.String),
});
const MessageRow = Schema.Struct({
  rowId: Schema.Number,
  messageId: MessageId,
  threadId: ThreadId,
  source: OrchestrationThreadSearchSource,
  text: Schema.String,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /** Set by the backfill scan: 1 when the chat no longer shows the message. */
  hidden: Schema.optionalKey(Schema.Number),
});
const decodeThreads = Schema.decodeUnknownEffect(Schema.Array(ThreadRow));
const decodeMovedChats = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ threadId: ThreadId, movedTo: Schema.fromJsonString(MovedToChat) })),
);
const decodeMessages = Schema.decodeUnknownEffect(Schema.Array(MessageRow));
const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(EmbeddingConfig));
const encodeConfig = Schema.encodeSync(Schema.fromJsonString(EmbeddingConfig));
const defaultHarnessLabels = new Map<string, string>(
  Object.entries(PROVIDER_DISPLAY_NAMES).flatMap(([driver, label]) =>
    label ? [[defaultInstanceIdForDriver(ProviderDriverKind.make(driver)), label] as const] : [],
  ),
);
const searchEvents = new Set<OrchestrationV2DomainEvent["type"]>([
  "message.updated",
  "run.created",
  "run.updated",
  "thread.created",
  "thread.deleted",
  "thread.archived",
  "thread.unarchived",
  "thread.unsettled",
  "thread.pull-request-link-updated",
  "thread.pull-request-synced",
  "thread.metadata-updated",
  "thread.model-selection-updated",
  "thread.provider-switched",
]);

export function tracksSearchEvent(type: OrchestrationV2DomainEvent["type"]) {
  return searchEvents.has(type);
}

export class ThreadSearch extends Context.Service<
  ThreadSearch,
  {
    readonly search: (
      input: OrchestrationSearchThreadsInput,
    ) => Effect.Effect<OrchestrationSearchThreadsResult, ThreadSearchError>;
    readonly searchStream: (
      input: OrchestrationSearchThreadsInput,
    ) => Stream.Stream<OrchestrationSearchThreadsResult, ThreadSearchError>;
    readonly status: Effect.Effect<ThreadSearchStatus, ThreadSearchError>;
    readonly rebuild: Effect.Effect<void, ThreadSearchError>;
    readonly backfillBatch: Effect.Effect<boolean, ThreadSearchError>;
    readonly repair: Effect.Effect<void, ThreadSearchError>;
    readonly embedBatch: Effect.Effect<boolean, ThreadSearchError>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void, ThreadSearchError>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope | EventSink.EventSinkV2>;
  }
>()("t3/orchestration-v2/ThreadSearch") {}

export const BOT_THREAD_ID_PREFIX = "thread:bot:";
export const isExcludedSearchThreadId = (threadId: string) =>
  isHelperThreadId(threadId) ||
  threadId.startsWith(BOT_THREAD_ID_PREFIX) ||
  isKnownBotThread(threadId);

// Search finds the chats a person works in. A subagent chat repeats its lead's words (the
// brief, the report) and is opened from the lead's card, so its hits were noise; leaving
// subagents out also covers the agents inside a dedicated workflow lineage.
// Provenance already lives in projection JSON, so old indexes repair on sync.
export const visibleSearchThread = (
  sql: SqlClient.SqlClient,
) => sql`json_extract(t.payload_json,'$.creationSource') IS NOT 'workflows'
  AND json_extract(t.payload_json,'$.lineage.relationshipToParent') IS NOT 'subagent'`;
const boardNotePattern = `${TEAM_BOARD_NOTE_PREFIX}*`;

// The same activity fields as the chat list. Held queue entries do not replace
// the displayed run, and pinning or renaming does not replace actual activity.
const searchActivityColumns = (sql: SqlClient.SqlClient) => sql`
  COALESCE(NULLIF(max(
    COALESCE(json_extract(t.payload_json, '$.unsettledAt'), ''),
    COALESCE((SELECT m.updated_at FROM orchestration_v2_projection_messages m
      WHERE m.thread_id = t.thread_id AND m.role = 'user'
        AND m.message_id NOT GLOB ${boardNotePattern}
      ORDER BY m.updated_at DESC, m.message_id DESC LIMIT 1), ''),
    COALESCE(r.requested_at, ''), COALESCE(json_extract(r.payload_json, '$.startedAt'), ''),
    COALESCE(r.completed_at, '')
  ), ''), t.updated_at, t.created_at) AS activityAt,
  -- Unhinted, SQLite sorts every user message of the chat: 77 ms in one with 8,000.
  (SELECT m.message_id FROM orchestration_v2_projection_messages m
      INDEXED BY orchestration_v2_projection_messages_thread_created_idx
    WHERE m.thread_id = t.thread_id AND m.role = 'user' AND m.streaming = 0
      AND m.message_id NOT GLOB ${boardNotePattern}
      AND COALESCE(json_extract(m.payload_json, '$.createdBy'), 'user') = 'user' AND NOT ${hiddenChatMessage(sql)}
    ORDER BY m.created_at, m.message_id LIMIT 1) AS firstUserMessageId`;
const joinSearchActivityRun = (sql: SqlClient.SqlClient) => sql`
  LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = (
    SELECT candidate.run_id FROM orchestration_v2_projection_runs candidate
    WHERE candidate.thread_id = t.thread_id
      AND NOT (candidate.status = 'queued' AND json_extract(candidate.payload_json, '$.queueHeld') IS 1)
    ORDER BY candidate.ordinal DESC, candidate.run_id DESC LIMIT 1
  )`;

/** One rowid window of searchable messages, before embedding or index writes. */
export const readSearchBackfillBatch = (sql: SqlClient.SqlClient, cursor: number) => sql`
  SELECT m.rowid AS "rowId", m.message_id AS "messageId", m.thread_id AS "threadId",
    m.role AS source, json_extract(m.payload_json, '$.text') AS text,
    m.created_at AS "createdAt", m.updated_at AS "updatedAt", ${hiddenChatMessage(sql)} AS hidden
  FROM orchestration_v2_projection_messages m
  CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
  CROSS JOIN projection_projects p ON p.project_id = t.project_id
  WHERE m.rowid > ${cursor} AND m.streaming = 0 AND m.role IN ('user', 'assistant')
    AND m.message_id NOT GLOB ${boardNotePattern}
    AND t.deleted_at IS NULL AND p.deleted_at IS NULL AND ${visibleSearchThread(sql)}
  ORDER BY m.rowid LIMIT 100
`;

const FULL_REFRESH_INTERVAL_MS = 30 * 60_000;

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const policy = yield* BackgroundPolicy.BackgroundPolicy;
  const enrichment = yield* Effect.serviceOption(ProjectEnrichmentService.ProjectEnrichmentService);
  const filename = path.join(config.stateDir, "search-index-v1.sqlite");
  const configPath = path.join(config.stateDir, "search-index-config.json");
  yield* fs.makeDirectory(config.stateDir, { recursive: true }).pipe(Effect.orDie);
  const embeddingConfig = yield* fs.readFileString(configPath).pipe(
    Effect.flatMap(decodeConfig),
    Effect.orElseSucceed(() => DEFAULT_EMBEDDING_CONFIG),
  );
  if (!(yield* fs.exists(configPath)))
    yield* fs
      .writeFileString(configPath, encodeConfig(embeddingConfig), { mode: 0o600 })
      .pipe(Effect.ignore);
  const index = yield* openSearchIndex(filename).pipe(Effect.orDie);
  yield* index
    .configure(`${embeddingConfig.url}|${embeddingConfig.model}|search-result-v1`)
    .pipe(Effect.orDie);
  const mutex = yield* Semaphore.make(1);
  let cursor = 0;
  let backfillComplete = false;
  let repairSequence: number | undefined;
  let fullRefreshSequence: number | undefined;
  let lastFullRefreshAt: number | undefined;
  let indexGeneration = yield* index.generation.pipe(Effect.orDie);
  let knownThreads = new Set<string>();
  const threadProjectIds = new Map<string, string>();
  const restoredThreads = new Set<string>();
  let modelStatus: ThreadSearchStatus["modelStatus"] = "checking";
  let retryEmbeddingsAt = 0;
  const streamingMessages = new Set<string>();
  const queryVectors = new Map<string, ReadonlyArray<number>>();
  const mapError = (cause: unknown) =>
    new ThreadSearchError({ operation: Schema.isSchemaError(cause) ? "decode" : "query", cause });
  const read = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(NodeSqliteClient.readOnly);
  /**
   * What each archived original of a moved chat became, for the app to put the live chat above it.
   * Read once at the start (10 ms for 10,000 chats): a kept index answers before the first refresh.
   */
  let movedChats: Map<string, OrchestrationThreadSearchMatch["movedTo"]> = yield* read(
    sql`SELECT thread_id AS "threadId", json_extract(payload_json, '$.movedTo') AS "movedTo"
      FROM orchestration_v2_projection_threads
      WHERE archived_at IS NOT NULL AND deleted_at IS NULL
        AND json_extract(payload_json, '$.movedTo') IS NOT NULL`,
  ).pipe(
    Effect.flatMap(decodeMovedChats),
    Effect.map((rows) => new Map(rows.map(({ threadId, movedTo }) => [threadId, movedTo]))),
    Effect.orElseSucceed(() => new Map()),
  );
  const visibleThread = visibleSearchThread(sql);
  const hiddenMessage = hiddenChatMessage(sql);
  const refreshActivity = (threadId: ThreadId) =>
    read(sql`SELECT t.thread_id AS threadId, ${searchActivityColumns(sql)}
      FROM orchestration_v2_projection_threads t ${joinSearchActivityRun(sql)}
      WHERE t.thread_id = ${threadId}`).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(SearchActivityRow))),
      Effect.flatMap(([row]) => (row ? index.updateActivity(row) : Effect.void)),
    );
  const buildSearchThreads = (rows: ReadonlyArray<typeof ThreadRow.Type>) =>
    Effect.gen(function* () {
      const visible = rows.filter((t) => !isExcludedSearchThreadId(t.threadId));
      const repositoryByRoot = new Map<string, string[]>();
      if (Option.isSome(enrichment)) {
        for (const root of new Set(visible.map((row) => row.workspaceRoot))) {
          const { repositoryIdentity } = yield* enrichment.value.getAvailable(root);
          if (repositoryIdentity) {
            repositoryByRoot.set(
              root,
              [
                repositoryIdentity.canonicalKey,
                repositoryIdentity.origin?.canonicalKey,
                repositoryIdentity.displayName,
              ].filter((term): term is string => !!term),
            );
          }
        }
      }
      const searchThreads = visible.map((t) => ({
        threadId: t.threadId,
        projectId: t.projectId,
        title: t.title,
        activityAt: t.activityAt,
        firstUserMessageId: t.firstUserMessageId,
        archived: !!t.archived,
        // Project names count only for a real repository (see threadSearchContextTerms).
        context: [
          ...(repositoryByRoot.has(t.workspaceRoot)
            ? [t.projectTitle, path.basename(t.workspaceRoot)]
            : []),
          ...(repositoryByRoot.get(t.workspaceRoot) ?? []),
          t.context.worktreePath
            ? threadSearchFolderName(path.basename(t.context.worktreePath))
            : null,
          t.context.branch,
          ...threadPullRequestSearchTerms(t.context),
        ].filter((term): term is string => !!term),
        model: t.model,
        harness: t.providerInstanceId
          ? (defaultHarnessLabels.get(t.providerInstanceId) ??
            t.providerInstanceId.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " "))
          : null,
      }));
      return { visible, searchThreads };
    });
  const selectThreadRows = (
    scope:
      | { readonly kind: "all" }
      | { readonly kind: "threads"; readonly threadIds: ReadonlyArray<string> }
      | { readonly kind: "projects"; readonly projectIds: ReadonlyArray<string> }
      | { readonly kind: "workspaceRoots"; readonly workspaceRoots: ReadonlyArray<string> },
  ) =>
    read(
      sql`SELECT t.thread_id AS "threadId", t.project_id AS "projectId", t.title,
        t.archived_at IS NOT NULL AS archived, ${searchActivityColumns(sql)},
        p.title AS projectTitle, p.workspace_root AS workspaceRoot,
        json_object(
          'branch', json_extract(t.payload_json, '$.branch'),
          'worktreePath', json_extract(t.payload_json, '$.worktreePath'),
          'pullRequests', COALESCE(t.payload_json -> '$.pullRequests', '[]' -> '$'),
          'linkedPullRequest', json_extract(t.payload_json, '$.linkedPullRequest'),
          'branchPullRequest', json_extract(t.payload_json, '$.branchPullRequest'),
          'movedTo', json_extract(t.payload_json, '$.movedTo')
        ) AS context,
        json_extract(t.payload_json, '$.modelSelection.model') AS model,
        COALESCE(t.provider_instance_id, t.default_provider) AS "providerInstanceId"
        FROM orchestration_v2_projection_threads t
        JOIN projection_projects p ON p.project_id = t.project_id
        ${joinSearchActivityRun(sql)}
        WHERE t.deleted_at IS NULL AND p.deleted_at IS NULL AND ${visibleThread}
        ${
          scope.kind === "threads"
            ? sql`AND t.thread_id IN ${sql.in(scope.threadIds)}`
            : scope.kind === "projects"
              ? sql`AND t.project_id IN ${sql.in(scope.projectIds)}`
              : scope.kind === "workspaceRoots"
                ? sql`AND p.workspace_root IN ${sql.in(scope.workspaceRoots)}`
                : sql``
        }
        ${scope.kind === "all" ? sql`ORDER BY activityAt DESC` : sql``}`,
    ).pipe(Effect.flatMap(decodeThreads));
  const applyThreadPatch = (
    visible: ReadonlyArray<typeof ThreadRow.Type>,
    searchThreads: Parameters<typeof index.syncThreads>[0],
    removedIds: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      if (searchThreads.length === 0 && removedIds.length === 0) return;
      yield* index.patchThreads({ upsert: searchThreads, remove: removedIds });
      for (const id of removedIds) {
        knownThreads.delete(id);
        threadProjectIds.delete(id);
        movedChats.delete(id);
        restoredThreads.delete(id);
      }
      for (const row of visible) {
        const id = String(row.threadId);
        if (repairSequence !== undefined && !knownThreads.has(id)) restoredThreads.add(id);
        knownThreads.add(id);
        threadProjectIds.set(id, String(row.projectId));
        if (row.archived && row.context.movedTo !== null) movedChats.set(id, row.context.movedTo);
        else movedChats.delete(id);
      }
    });
  const refreshThreadIds = (threadIds: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const targetIds = [...new Set(threadIds)].filter((id) => !isExcludedSearchThreadId(id));
      if (targetIds.length === 0) return;
      const rows = yield* selectThreadRows({ kind: "threads", threadIds: targetIds });
      const { visible, searchThreads } = yield* buildSearchThreads(rows);
      const present = new Set(visible.map((row) => String(row.threadId)));
      const removed = targetIds.filter((id) => !present.has(id));
      yield* applyThreadPatch(visible, searchThreads, removed);
    });
  const refreshProjectIds = (projectIds: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const targets = [...new Set(projectIds)];
      if (targets.length === 0) return;
      const targetSet = new Set(targets);
      const rows = yield* selectThreadRows({ kind: "projects", projectIds: targets });
      const { visible, searchThreads } = yield* buildSearchThreads(rows);
      const present = new Set(visible.map((row) => String(row.threadId)));
      const removed: string[] = [];
      for (const [threadId, projectId] of threadProjectIds) {
        if (targetSet.has(projectId) && !present.has(threadId)) removed.push(threadId);
      }
      yield* applyThreadPatch(visible, searchThreads, removed);
    });
  const refreshWorkspaceRoots = (workspaceRoots: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const targets = [...new Set(workspaceRoots)];
      if (targets.length === 0) return;
      const rows = yield* selectThreadRows({ kind: "workspaceRoots", workspaceRoots: targets });
      const { visible, searchThreads } = yield* buildSearchThreads(rows);
      yield* applyThreadPatch(visible, searchThreads, []);
    });
  const refreshThreads = Effect.gen(function* () {
    const sequence = yield* latestSequence;
    const rows = yield* selectThreadRows({ kind: "all" });
    const { visible, searchThreads } = yield* buildSearchThreads(rows);
    yield* index.syncThreads(searchThreads);
    const nextThreads = new Set(visible.map((t) => String(t.threadId)));
    if (repairSequence !== undefined)
      for (const id of nextThreads) if (!knownThreads.has(id)) restoredThreads.add(id);
    knownThreads = nextThreads;
    threadProjectIds.clear();
    for (const row of visible) threadProjectIds.set(String(row.threadId), String(row.projectId));
    movedChats = new Map(
      visible.flatMap(({ threadId, archived, context: { movedTo } }) =>
        !archived || movedTo === null ? [] : [[String(threadId), movedTo]],
      ),
    );
    fullRefreshSequence = sequence;
    lastFullRefreshAt = yield* Clock.currentTimeMillis;
  });
  // Only the search settings screen needs the projection count.
  const [totalMessages, invalidateCount] = yield* Effect.cachedInvalidateWithTTL(
    read(
      sql<{
        count: number;
      }>`SELECT count(*) AS count FROM orchestration_v2_projection_messages m JOIN orchestration_v2_projection_threads t ON t.thread_id=m.thread_id JOIN projection_projects p ON p.project_id=t.project_id WHERE t.deleted_at IS NULL AND p.deleted_at IS NULL AND t.thread_id NOT GLOB ${`${MODEL_MANAGER_THREAD_ID_PREFIX}*`} AND t.thread_id NOT GLOB ${`${OVERVIEW_THREAD_ID_PREFIX}*`} AND t.thread_id NOT GLOB ${`${BOT_THREAD_ID_PREFIX}*`} AND m.streaming=0 AND m.role IN ('user','assistant') AND m.message_id NOT GLOB ${boardNotePattern} AND ${visibleThread}`,
    ).pipe(Effect.map((rows) => rows[0]?.count ?? 0)),
    Exit.match({ onSuccess: () => Duration.infinity, onFailure: () => Duration.zero }),
  );
  // Runs every 30 seconds on the one reader. Without the partial index the OR
  // planner scans every event (seconds, nearly a minute under load) and every
  // other read waits behind it; with it this is a single index seek.
  const latestSequence = read(sql<{ sequence: number }>`
    SELECT COALESCE(MAX(sequence), 0) AS sequence
    FROM orchestration_events INDEXED BY idx_orchestration_events_application_high_water
    WHERE aggregate_kind = 'project'
      OR (application_event_version = 2 AND aggregate_kind = 'thread')
  `).pipe(Effect.map((rows) => rows[0]?.sequence ?? 0));
  const checkIndex = Effect.gen(function* () {
    const generation = yield* index.generation;
    if (generation === indexGeneration) return;
    yield* index.configure(`${embeddingConfig.url}|${embeddingConfig.model}|search-result-v1`);
    indexGeneration = generation;
    cursor = 0;
    backfillComplete = false;
    repairSequence = undefined;
    fullRefreshSequence = undefined;
    lastFullRefreshAt = undefined;
    knownThreads.clear();
    threadProjectIds.clear();
    movedChats = new Map();
    streamingMessages.clear();
    restoredThreads.clear();
  });
  const backfillBatch = mutex
    .withPermits(1)(
      Effect.gen(function* () {
        if (!(yield* policy.shouldRunOpportunisticWork)) return false;
        yield* checkIndex;
        if (repairSequence === undefined) {
          // Start before the scan so edits to rows already passed by the cursor
          // are still reconciled once startup repair finishes.
          if (fullRefreshSequence === undefined) {
            const sequence = yield* latestSequence;
            yield* refreshThreads;
            yield* invalidateCount;
            repairSequence = sequence;
          } else {
            yield* invalidateCount;
            repairSequence = fullRefreshSequence;
          }
        }
        const rows = yield* read(readSearchBackfillBatch(sql, cursor)).pipe(
          Effect.flatMap(decodeMessages),
        );
        const missingThreadIds = [
          ...new Set(
            rows
              .filter((row) => !knownThreads.has(row.threadId))
              .map((row) => String(row.threadId)),
          ),
        ];
        if (missingThreadIds.length > 0) yield* refreshThreadIds(missingThreadIds);
        // Also clears hidden messages an index built before this rule still holds.
        for (const row of rows) if (row.hidden) yield* index.removeMessage(row.messageId);
        yield* index.upsert(rows.filter((row) => !row.hidden && knownThreads.has(row.threadId)));
        cursor = rows.at(-1)?.rowId ?? cursor;
        const completed = rows.length < 100;
        if (completed && !backfillComplete) yield* invalidateCount;
        backfillComplete = completed;
        return !backfillComplete;
      }),
    )
    .pipe(Effect.mapError(mapError));
  const repair = mutex
    .withPermits(1)(
      Effect.gen(function* () {
        yield* checkIndex;
        if (!backfillComplete || repairSequence === undefined) return;
        const through = yield* latestSequence;
        const now = yield* Clock.currentTimeMillis;
        const dueForFullRefresh =
          lastFullRefreshAt === undefined || now - lastFullRefreshAt >= FULL_REFRESH_INTERVAL_MS;
        if (through === repairSequence && restoredThreads.size === 0 && !dueForFullRefresh) return;
        // Only identities are read from the log. Large unchanged projection bodies
        // are never revisited, and timestamps need not be monotonic.
        const events =
          through === repairSequence
            ? []
            : yield* read(sql<{
                readonly aggregate_kind: string;
                readonly stream_id: string;
                readonly event_type: string;
                readonly message_id: string | null;
              }>`
                SELECT aggregate_kind, stream_id, event_type,
                  CASE WHEN event_type = 'message.updated'
                    THEN json_extract(payload_json, '$.id') END AS message_id
                FROM orchestration_events INDEXED BY idx_orchestration_events_application_high_water
                WHERE (aggregate_kind = 'project'
                    OR (application_event_version = 2 AND aggregate_kind = 'thread'))
                  AND sequence > ${repairSequence} AND sequence <= ${through}
              `);
        const changedProjectIds = new Set<string>();
        const changedThreadIds = new Set<string>();
        const changedMessageIds = new Set<string>();
        for (const event of events) {
          if (event.aggregate_kind === "project") {
            changedProjectIds.add(event.stream_id);
          } else if (event.aggregate_kind === "thread") {
            if (event.event_type === "message.updated" && event.message_id !== null)
              changedMessageIds.add(event.message_id);
            if (tracksSearchEvent(event.event_type as OrchestrationV2DomainEvent["type"]))
              changedThreadIds.add(event.stream_id);
          }
        }
        if (dueForFullRefresh) {
          yield* refreshThreads;
        } else {
          if (changedProjectIds.size > 0) yield* refreshProjectIds([...changedProjectIds]);
          if (changedThreadIds.size > 0) yield* refreshThreadIds([...changedThreadIds]);
        }
        const restored = [...restoredThreads];
        for (const threadId of restored) {
          if (!knownThreads.has(threadId)) continue;
          let createdAt = "",
            messageId = "";
          while (true) {
            const rows = yield* read(sql`
          SELECT m.rowid AS "rowId", m.message_id AS "messageId", m.thread_id AS "threadId",
            m.role AS source, json_extract(m.payload_json, '$.text') AS text,
            m.created_at AS "createdAt", m.updated_at AS "updatedAt"
          FROM orchestration_v2_projection_messages m
          WHERE m.thread_id = ${threadId} AND (m.created_at, m.message_id) > (${createdAt}, ${messageId})
            AND m.streaming = 0 AND m.role IN ('user','assistant') AND NOT ${hiddenMessage}
            AND m.message_id NOT GLOB ${boardNotePattern}
          ORDER BY m.created_at, m.message_id LIMIT 100
        `).pipe(Effect.flatMap(decodeMessages));
            if (knownThreads.has(threadId)) yield* index.upsert(rows);
            if (rows.length < 100) break;
            createdAt = rows.at(-1)!.createdAt;
            messageId = rows.at(-1)!.messageId;
          }
        }
        const changes = [...changedMessageIds];
        for (let start = 0; start < changes.length; start += 100) {
          const ids = changes.slice(start, start + 100);
          const rows = yield* read(sql`
        SELECT m.rowid AS "rowId", m.message_id AS "messageId", m.thread_id AS "threadId",
          m.role AS source, json_extract(m.payload_json, '$.text') AS text,
          m.created_at AS "createdAt", m.updated_at AS "updatedAt"
        FROM orchestration_v2_projection_messages m
        JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
        JOIN projection_projects p ON p.project_id = t.project_id
        WHERE m.message_id IN ${sql.in(ids)} AND m.streaming = 0
          AND m.role IN ('user','assistant') AND t.deleted_at IS NULL
          AND m.message_id NOT GLOB ${boardNotePattern}
          AND p.deleted_at IS NULL AND ${visibleThread} AND NOT ${hiddenMessage}
      `).pipe(Effect.flatMap(decodeMessages));
          const present = new Set(
            rows.filter((row) => knownThreads.has(row.threadId)).map((row) => row.messageId),
          );
          for (const id of ids)
            if (!present.has(MessageId.make(id))) yield* index.removeMessage(id);
          yield* index.upsert(rows.filter((row) => knownThreads.has(row.threadId)));
        }
        yield* invalidateCount;
        repairSequence = through;
        for (const id of restored) restoredThreads.delete(id);
      }),
    )
    .pipe(Effect.mapError(mapError));
  const embedBatch = Effect.gen(function* () {
    if (
      !(yield* policy.shouldRunOpportunisticWork) ||
      (yield* Clock.currentTimeMillis) < retryEmbeddingsAt
    )
      return false;
    const pending = yield* index.pending(16);
    if (!pending.length) return false;
    const vectors = yield* embed(
      embeddingConfig,
      pending.map((p) => `title: ${p.title || "none"} | text: ${p.text}`),
    ).pipe(
      Effect.timeout("10 seconds"),
      Effect.catch(() => Effect.succeed(null)),
    );
    if (vectors === null) {
      modelStatus = "unavailable";
      retryEmbeddingsAt = (yield* Clock.currentTimeMillis) + 60_000;
      return false;
    }
    modelStatus = "ready";
    yield* index.storeVectors(pending.map((p, i) => ({ ...p, vector: vectors[i]! })));
    return true;
  }).pipe(Effect.mapError(mapError));
  const status = Effect.gen(function* () {
    const indexedMessages = yield* index.count;
    const stats = yield* index.stats;
    return {
      indexedMessages,
      totalMessages: yield* totalMessages,
      ...stats,
      model: embeddingConfig.model,
      modelStatus,
      paused: !(yield* policy.shouldRunOpportunisticWork),
    };
  }).pipe(Effect.mapError(mapError));
  const readKeyword = (input: OrchestrationSearchThreadsInput) =>
    index.keyword(input.query, input.limit, input.cursor).pipe(
      Effect.map((result) => ({
        ...result,
        matches: result.matches.filter((match) => !isExcludedSearchThreadId(match.threadId)),
      })),
    );
  const searchWithBudget = (
    input: OrchestrationSearchThreadsInput,
    budget: "120 millis" | "1500 millis",
    keywordResult?: OrchestrationSearchThreadsResult,
  ) =>
    Effect.gen(function* () {
      const keyword = keywordResult ?? (yield* readKeyword(input));
      const limit = input.limit ?? 50;
      if (input.mode === "keyword" || input.cursor || keyword.matches.length >= limit)
        return keyword;
      let vector = queryVectors.get(input.query);
      if (!vector && (yield* Clock.currentTimeMillis) >= retryEmbeddingsAt) {
        const result = yield* embed(embeddingConfig, [
          `task: search result | query: ${input.query}`,
        ]).pipe(
          Effect.timeout(budget),
          Effect.catch(() => Effect.succeed(null)),
        );
        if (result) {
          vector = result[0];
          modelStatus = "ready";
          if (vector) {
            if (queryVectors.size >= 64) queryVectors.delete(queryVectors.keys().next().value!);
            queryVectors.set(input.query, vector);
          }
        } else {
          modelStatus = "unavailable";
        }
      }
      const semantic = vector ? yield* index.semantic(vector, 50) : { matches: [] };
      const keywordById = new Map(keyword.matches.map((match) => [match.threadId, match]));
      let semanticSlots = limit - keyword.matches.length;
      // The worker returns the eligible semantic chats in activity order.
      const semanticMatches = semantic.matches.filter((match) => {
        const keywordMatch = keywordById.get(match.threadId);
        return (
          !keywordMatch?.literal &&
          !isExcludedSearchThreadId(match.threadId) &&
          (keywordMatch !== undefined || semanticSlots-- > 0)
        );
      });
      const matches = fuseSearchResults(
        input.query,
        keyword.matches,
        semanticMatches,
        keyword.matches.length + semanticMatches.length,
      ).map((match) => {
        // Ranking belongs to the chat even when fusion selects a different excerpt.
        const keywordMatch = keywordById.get(match.threadId);
        return keywordMatch && keywordMatch !== match
          ? {
              ...match,
              about: keywordMatch.about ?? false,
              literal: keywordMatch.literal ?? false,
              matchStrength: keywordMatch.matchStrength ?? 1,
            }
          : match;
      });
      return {
        ...keyword,
        matches: matches.sort(
          (left, right) =>
            compareThreadSearchOrder(left, right) || left.threadId.localeCompare(right.threadId),
        ),
      };
    }).pipe(Effect.mapError(mapError));
  const withMoves = (result: OrchestrationSearchThreadsResult) => ({
    ...result,
    matches: result.matches.map((match) => {
      const movedTo = movedChats.get(match.threadId);
      return movedTo === undefined ? match : { ...match, movedTo };
    }),
  });
  const search: ThreadSearch["Service"]["search"] = (input) =>
    searchWithBudget(input, input.mode === "hybrid" ? "1500 millis" : "120 millis").pipe(
      Effect.map(withMoves),
    );
  const searchStream: ThreadSearch["Service"]["searchStream"] = (input) =>
    Stream.concat(
      input.cursor
        ? Stream.empty
        : Stream.fromEffect(index.names(input.query, input.limit)).pipe(
            Stream.mapError(mapError),
            Stream.map((result) => ({
              matches: result.matches.filter((match) => !isExcludedSearchThreadId(match.threadId)),
              complete: false,
            })),
            Stream.filter((result) => result.matches.length > 0),
          ),
      Stream.unwrap(
        readKeyword(input).pipe(
          Effect.mapError(mapError),
          Effect.map((keyword) =>
            Stream.concat(
              Stream.make({
                ...keyword,
                complete: input.mode === "keyword" || input.cursor !== undefined,
              }),
              input.mode === "keyword" || input.cursor
                ? Stream.empty
                : Stream.fromEffect(
                    searchWithBudget(input, "1500 millis", keyword).pipe(
                      Effect.map((result) => ({ ...result, complete: true })),
                    ),
                  ),
            ),
          ),
        ),
      ),
    ).pipe(Stream.map(withMoves));
  const handle: ThreadSearch["Service"]["handle"] = (event) =>
    mutex
      .withPermits(1)(
        Effect.gen(function* () {
          if (event.type === "message.updated") {
            const m = event.payload;
            if (isExcludedSearchThreadId(m.threadId)) return;
            if (isTeamBoardNoteMessageId(m.id)) {
              yield* index.removeMessage(m.id);
              return;
            }
            if (m.streaming || (m.role !== "user" && m.role !== "assistant")) {
              if (!streamingMessages.has(m.id)) {
                yield* index.removeMessage(m.id);
                // Only saves work, so a reply that never ended may be forgotten.
                if (streamingMessages.size >= 4_096) streamingMessages.clear();
                streamingMessages.add(m.id);
              }
              if (m.role === "user" && knownThreads.has(m.threadId))
                yield* refreshActivity(m.threadId);
              return;
            }
            streamingMessages.delete(m.id);
            if (!knownThreads.has(m.threadId)) yield* refreshThreadIds([m.threadId]);
            if (!knownThreads.has(m.threadId)) return;
            yield* index.upsert([
              {
                messageId: m.id,
                threadId: m.threadId,
                text: m.text,
                source: m.role,
                createdAt: DateTime.formatIso(m.createdAt),
                updatedAt: DateTime.formatIso(m.updatedAt),
              },
            ]);
            if (m.role === "user") yield* refreshActivity(m.threadId);
          } else if (event.type === "run.updated" || event.type === "run.created") {
            if (knownThreads.has(event.threadId)) yield* refreshActivity(event.threadId);
            if (event.payload.status !== "rolled_back" && event.payload.status !== "cancelled")
              return;
            const hidden = yield* read(sql<{ messageId: string }>`
              SELECT m.message_id AS "messageId" FROM orchestration_v2_projection_messages m
              WHERE m.run_id = ${event.payload.id} AND ${hiddenMessage}
            `);
            for (const row of hidden) yield* index.removeMessage(row.messageId);
          } else if (event.type === "thread.unsettled") {
            if (knownThreads.has(event.threadId)) yield* refreshActivity(event.threadId);
            else yield* refreshThreadIds([event.threadId]);
          } else if (event.type.startsWith("thread.")) yield* refreshThreadIds([event.threadId]);
        }),
      )
      .pipe(Effect.mapError(mapError));
  const rebuild = mutex
    .withPermits(1)(
      Effect.gen(function* () {
        yield* index.rebuild;
        cursor = 0;
        backfillComplete = false;
        repairSequence = undefined;
        fullRefreshSequence = undefined;
        lastFullRefreshAt = 0;
        knownThreads.clear();
        threadProjectIds.clear();
        movedChats = new Map();
        streamingMessages.clear();
        restoredThreads.clear();
        queryVectors.clear();
        retryEmbeddingsAt = 0;
        modelStatus = "checking";
      }),
    )
    .pipe(Effect.mapError(mapError));
  const start: ThreadSearch["Service"]["start"] = () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sequence = yield* sink.latestSequence().pipe(Effect.orElseSucceed(() => 0));
      yield* sink
        .stream({
          afterSequence: sequence,
          eventTypes: [...searchEvents],
        })
        .pipe(
          // One event after the other: `handle` changes what the next one is checked against.
          Stream.runForEach(({ event }) =>
            !tracksSearchEvent(event.type) ||
            (event.type === "message.updated" &&
              event.payload.streaming &&
              event.payload.role === "assistant" &&
              streamingMessages.has(event.payload.id))
              ? Effect.void
              : handle(event).pipe(Effect.ignore),
          ),
          Effect.forkScoped,
        );
      if (Option.isSome(enrichment)) {
        const changes = yield* enrichment.value.subscribeChanges;
        yield* Stream.fromSubscription(changes).pipe(
          Stream.filter((change) => change.repositoryIdentityResolved),
          Stream.groupedWithin(256, Duration.millis(250)),
          Stream.runForEach((batch) => {
            const roots = [...new Set(batch.map((change) => change.workspaceRoot))];
            return roots.length === 0
              ? Effect.void
              : mutex.withPermits(1)(refreshWorkspaceRoots(roots)).pipe(Effect.ignore);
          }),
          Effect.forkScoped,
        );
      }
      if (fullRefreshSequence === undefined) {
        yield* mutex.withPermits(1)(refreshThreads).pipe(Effect.ignore, Effect.forkScoped);
      }
      yield* Effect.forever(
        Effect.gen(function* () {
          yield* backfillBatch.pipe(Effect.ignore);
          yield* embedBatch.pipe(Effect.ignore);
          yield* Effect.sleep("1 second");
        }),
      ).pipe(Effect.forkScoped);
      // Startup scans repair persisted caches; subsequent passes visit only
      // messages changed since that scan and refresh project/thread visibility.
      yield* Effect.forever(
        Effect.sleep("30 seconds").pipe(Effect.andThen(repair), Effect.ignore),
      ).pipe(Effect.forkScoped);
    });
  return ThreadSearch.of({
    search,
    searchStream,
    status,
    rebuild,
    backfillBatch,
    repair,
    embedBatch,
    handle,
    start,
  });
});
export const layer = Layer.effect(ThreadSearch, make);
