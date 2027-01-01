import {
  EnvironmentId,
  IsoDateTime,
  OrchestrationV2AppThread,
  isHelperThreadId,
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
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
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
import * as Queue from "effect/Queue";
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
import { logFailureStreak } from "../failureStreak.ts";
import { CURSOR_FILE, parseCursor } from "./EventLogCompaction.ts";
import * as EventSink from "./EventSink.ts";
import { hiddenChatMessage } from "./hiddenMessages.ts";
import { openSearchIndex, type SaidSearch } from "./ThreadSearchIndex.ts";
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
  context: Schema.String,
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
const decodeThreadRows = Schema.decodeUnknownEffect(Schema.Array(ThreadRow));
const decodeThreadContext = Schema.decodeUnknownOption(SearchThreadContext);
/** A chat whose branch or pull requests this build cannot read is still found by its words. */
const unreadContext: typeof SearchThreadContext.Type = {
  branch: null,
  worktreePath: null,
  movedTo: null,
};
const decodeThreads = (rows: unknown) =>
  Effect.map(decodeThreadRows(rows), (threads) =>
    threads.map((thread) => ({
      ...thread,
      context: Option.getOrElse(decodeThreadContext(thread.context), () => unreadContext),
    })),
  );
type SearchThreadRow = Effect.Success<ReturnType<typeof decodeThreads>>[number];
const decodeMovedChats = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ threadId: ThreadId, movedTo: Schema.fromJsonString(MovedToChat) })),
);
const decodeAuthors = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: MessageId, author: Schema.Literals(["agent", "system"]) })),
);
const decodeMessageRow = Schema.decodeUnknownResult(MessageRow);
/** The messages that can be read. One that can't, after a power cut say, is left out alone. */
const decodeMessages = (rows: ReadonlyArray<unknown>) => {
  const [messages, failures] = Arr.partition(rows, (row) => decodeMessageRow(row));
  return { messages, failures };
};
/** Null where the saved message is no JSON any more, which would otherwise fail the whole read. */
const messageText = (sql: SqlClient.SqlClient) =>
  sql`CASE WHEN json_valid(m.payload_json) THEN json_extract(m.payload_json, '$.text') END`;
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
    /** With a project or allowed thread set, only chats within that scope are searched. */
    readonly search: (
      input: OrchestrationSearchThreadsInput,
      projectId?: ProjectId,
      allowedThreadIds?: ReadonlySet<ThreadId>,
    ) => Effect.Effect<OrchestrationSearchThreadsResult, ThreadSearchError>;
    /**
     * The newest message with the phrase or words in each chat, and who wrote it: `source`, or what wrote
     * in a user's role. Never asks the meaning index, and answers with what it has
     * (`complete: false`) after half a second.
     */
    readonly said: (input: SaidSearch) => Effect.Effect<
      Omit<OrchestrationSearchThreadsResult, "matches"> & {
        readonly matches: ReadonlyArray<
          OrchestrationThreadSearchMatch & {
            readonly by: "user" | "assistant" | "agent" | "system";
          }
        >;
      },
      ThreadSearchError
    >;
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

/** Probe only the thread index here. Paging through the matches applies the visibility filters. */
export const readThreadsWithMessages = (
  sql: SqlClient.SqlClient,
  ids: ReadonlyArray<string>,
  throughRowId?: number,
) =>
  sql<{ readonly thread_id: string }>`
    SELECT t.thread_id FROM orchestration_v2_projection_threads t
    WHERE t.thread_id IN ${sql.in(ids)}
      AND EXISTS (SELECT 1 FROM orchestration_v2_projection_messages m
        WHERE m.thread_id = t.thread_id
          ${throughRowId === undefined ? sql`` : sql`AND m.rowid <= ${throughRowId}`})
  `;

/** One rowid window of searchable messages, before embedding or index writes. */
export const readSearchBackfillBatch = (sql: SqlClient.SqlClient, cursor: number) => sql<{
  readonly rowId: number;
}>`
  SELECT m.rowid AS "rowId", m.message_id AS "messageId", m.thread_id AS "threadId",
    m.role AS source, ${messageText(sql)} AS text,
    m.created_at AS "createdAt", m.updated_at AS "updatedAt", ${hiddenChatMessage(sql)} AS hidden
  FROM orchestration_v2_projection_messages m
  WHERE m.rowid > ${cursor} AND m.streaming = 0 AND m.role IN ('user', 'assistant')
    AND m.message_id NOT GLOB ${boardNotePattern}
    -- Check visibility by key. Joining here can build a Bloom filter from
    -- every chat's JSON for each hundred-message batch.
    AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_threads t
      CROSS JOIN projection_projects p ON p.project_id = t.project_id
      WHERE t.thread_id = m.thread_id
        AND t.deleted_at IS NULL AND p.deleted_at IS NULL AND ${visibleSearchThread(sql)}
    )
  ORDER BY m.rowid LIMIT ${BACKFILL_ROWS}
`;

const SAID_BUDGET_MS = 500;
const FULL_REFRESH_INTERVAL_MS = 30 * 60_000;
/** Repairs that look again at a message that could not be read, 30 seconds apart. */
const UNREAD_MESSAGE_TRIES = 10;
const IDLE_CHECK_INTERVAL = "30 seconds";

/** Messages read per pass, and the most text pieces sent to the model at once. */
const BACKFILL_ROWS = 100;
const MAX_EMBED_PIECES = 16;
/** A batch this long would keep a search waiting, or the computer busy, so the next is smaller. */
const SLOW_BATCH_MS = 1_500;
const QUICK_BATCH_MS = 500;
/** The words are on screen by then; a model that slept needs a moment to load. */
const MEANING_WAIT = "5 seconds";
/** After a search the model stays free this long, for the next letter typed. */
const SEARCH_QUIET_MS = 3_000;

/**
 * How far the index has read, kept in the index file so a restart goes on from there instead of
 * reading every message again. Raise `rules` when other messages belong in the index than before.
 */
const SearchProgress = Schema.fromJsonString(
  Schema.Struct({
    rules: Schema.Literal(1),
    /** Rows of the messages table up to here are in the index. */
    cursor: Schema.Number,
    complete: Schema.Boolean,
    /** Events up to here are reflected in the index. */
    sequence: Schema.Number,
  }),
);
const decodeProgress = Schema.decodeUnknownOption(SearchProgress);
const encodeProgress = Schema.encodeSync(SearchProgress);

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
  const opened = yield* openSearchIndex(filename).pipe(Effect.orDie);
  /** Told when the index may have something new to embed, or starts over. */
  const work = yield* Queue.sliding<void>(1);
  /** Told when chats have to be read again, or somebody is back to have it done for. */
  const fill = yield* Queue.sliding<void>(1);
  const thenWork = <E>(change: Effect.Effect<void, E>) =>
    Effect.tap(change, () => Queue.offer(work, undefined));
  const index: typeof opened = {
    ...opened,
    upsert: (documents) => thenWork(opened.upsert(documents)),
    syncThreads: (threads) => thenWork(opened.syncThreads(threads)),
    patchThreads: (patch) => thenWork(opened.patchThreads(patch)),
  };
  const configureIndex = index.configure(
    `${embeddingConfig.url}|${embeddingConfig.model}|search-result-v1`,
  );
  const mutex = yield* Semaphore.make(1);
  let cursor = 0;
  let backfillComplete = false;
  let repairSequence: number | undefined;
  let fullRefreshSequence: number | undefined;
  let lastFullRefreshAt: number | undefined;
  // Without an index the server runs all the same. `checkIndex` finds it once it can be opened.
  let indexGeneration = yield* configureIndex.pipe(
    Effect.andThen(index.generation),
    Effect.catch((cause) =>
      Effect.logWarning("The chat search index could not be opened", { cause }).pipe(Effect.as(0)),
    ),
  );
  let knownThreads = new Set<string>();
  /**
   * Chats a look-up left out, most of them subagents'. Every message of theirs would look again,
   * so they stay here until their chat changes. Only saves work, so it may be forgotten.
   */
  const hiddenThreads = new Set<string>();
  const threadProjectIds = new Map<string, string>();
  const restoredThreads = new Set<string>();
  /** Changed messages that could not be read, with how often. The next repairs look again. */
  const unreadMessages = new Map<string, number>();
  let modelStatus: ThreadSearchStatus["modelStatus"] = "checking";
  let retryEmbeddingsAt = 0;
  let embedPieces = MAX_EMBED_PIECES;
  let lastSearchAt = Number.NEGATIVE_INFINITY;
  /** Stops the batch the model is working on. */
  let stopEmbedding: Deferred.Deferred<void> | undefined;
  let savedProgress = "";
  const streamingMessages = new Set<string>();
  const queryVectors = new Map<string, ReadonlyArray<number>>();
  /** Searches the model has not answered yet, one of them with the model. */
  const questions = new Map<
    string,
    { waiting: number; readonly answer: Deferred.Deferred<ReadonlyArray<number> | null> }
  >();
  const asking = yield* Semaphore.make(1);
  const scope = yield* Effect.scope;
  /** With a window in front, or on a computer that has time for it. */
  const mayFill = Effect.flatMap(policy.shouldRunOpportunisticWork, (allowed) =>
    allowed ? Effect.succeed(true) : policy.shouldRunUnattendedWork,
  );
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
  // A repository lookup can finish during startup's full read. Its notification
  // needn't reopen every chat if the index already has that identity (including
  // no repository). A partial update with a different identity invalidates the root.
  type IndexedRepositories = Map<
    string,
    ProjectEnrichmentService.ProjectEnrichment["repositoryIdentity"]
  >;
  let indexedRepositories: IndexedRepositories = new Map();
  const buildSearchThreads = (rows: ReadonlyArray<SearchThreadRow>, full?: IndexedRepositories) =>
    Effect.gen(function* () {
      const visible = rows.filter((t) => !isExcludedSearchThreadId(t.threadId));
      const repositoryByRoot = new Map<string, string[]>();
      if (Option.isSome(enrichment)) {
        for (const root of new Set(visible.map((row) => row.workspaceRoot))) {
          const { repositoryIdentity } = yield* enrichment.value.getAvailable(root);
          full?.set(root, repositoryIdentity);
          if (indexedRepositories.get(root) !== repositoryIdentity)
            indexedRepositories.delete(root);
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
        ].filter((term): term is string => !!term),
        pullRequestTerms: threadPullRequestSearchTerms(t.context).filter(Boolean),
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
  ) => {
    const query = sql`SELECT t.thread_id AS "threadId", t.project_id AS "projectId", t.title,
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
        ${scope.kind === "all" ? sql`ORDER BY activityAt DESC` : sql``}`;
    // A plain statement gives up its reader slot as soon as it is sent. Reserve
    // the worker during a full refresh so startup recovery can use another one.
    return read(scope.kind === "all" ? sql.withTransaction(query) : query).pipe(
      Effect.flatMap(decodeThreads),
    );
  };
  const applyThreadPatch = (
    visible: ReadonlyArray<SearchThreadRow>,
    searchThreads: Parameters<typeof index.syncThreads>[0],
    removedIds: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      if (searchThreads.length === 0 && removedIds.length === 0) return;
      yield* index.patchThreads({ upsert: searchThreads, remove: removedIds });
      let visibilityChanged = removedIds.length > 0;
      for (const id of removedIds) {
        knownThreads.delete(id);
        threadProjectIds.delete(id);
        movedChats.delete(id);
        restoredThreads.delete(id);
      }
      for (const row of visible) {
        const id = String(row.threadId);
        if (!knownThreads.has(id)) {
          visibilityChanged = true;
          if (repairSequence !== undefined) restoredThreads.add(id);
        }
        knownThreads.add(id);
        hiddenThreads.delete(id);
        threadProjectIds.set(id, String(row.projectId));
        if (row.archived && row.context.movedTo !== null) movedChats.set(id, row.context.movedTo);
        else movedChats.delete(id);
      }
      if (visibilityChanged) yield* invalidateCount;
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
      if (hiddenThreads.size + removed.length > 4_096) hiddenThreads.clear();
      for (const id of removed) hiddenThreads.add(id);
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
  const refreshWorkspaceRoots = (
    changes: ReadonlyArray<ProjectEnrichmentService.ProjectEnrichmentChange>,
  ) =>
    Effect.gen(function* () {
      const roots = new Set<string>();
      for (const { workspaceRoot, enrichment } of changes) {
        if (indexedRepositories.get(workspaceRoot) !== enrichment.repositoryIdentity) {
          roots.add(workspaceRoot);
        }
      }
      const targets = [...roots];
      if (targets.length === 0) return;
      const rows = yield* selectThreadRows({ kind: "workspaceRoots", workspaceRoots: targets });
      const { visible, searchThreads } = yield* buildSearchThreads(rows);
      yield* applyThreadPatch(visible, searchThreads, []);
    });
  const refreshThreads = Effect.gen(function* () {
    const sequence = yield* latestSequence;
    const rows = yield* selectThreadRows({ kind: "all" });
    const repositories: IndexedRepositories = new Map();
    const { visible, searchThreads } = yield* buildSearchThreads(rows, repositories);
    yield* index.syncThreads(searchThreads);
    indexedRepositories = repositories;
    const nextThreads = new Set(visible.map((t) => String(t.threadId)));
    if (repairSequence !== undefined)
      for (const id of nextThreads) if (!knownThreads.has(id)) restoredThreads.add(id);
    knownThreads = nextThreads;
    hiddenThreads.clear();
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
      sql<{ threadId: string; count: number }>`
        SELECT t.thread_id AS "threadId", count(*) AS count FROM orchestration_v2_projection_messages m
        JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
        JOIN projection_projects p ON p.project_id = t.project_id
        WHERE t.deleted_at IS NULL AND p.deleted_at IS NULL AND ${visibleThread}
          AND m.streaming = 0 AND m.role IN ('user', 'assistant')
          AND m.message_id NOT GLOB ${boardNotePattern} AND NOT ${hiddenMessage}
        GROUP BY t.thread_id`,
    ).pipe(
      Effect.map((rows) =>
        rows.reduce(
          (sum, { threadId, count }) => (isExcludedSearchThreadId(threadId) ? sum : sum + count),
          0,
        ),
      ),
    ),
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
    yield* configureIndex;
    indexGeneration = generation;
    cursor = 0;
    backfillComplete = false;
    repairSequence = undefined;
    fullRefreshSequence = undefined;
    lastFullRefreshAt = undefined;
    savedProgress = "";
    knownThreads.clear();
    indexedRepositories.clear();
    hiddenThreads.clear();
    threadProjectIds.clear();
    movedChats = new Map();
    streamingMessages.clear();
    restoredThreads.clear();
    unreadMessages.clear();
    yield* Queue.offer(fill, undefined);
  });
  /**
   * Below this sequence events may already be deleted, so an index that stopped earlier has to be
   * read through again. Compaction raises it in the file before it deletes anything.
   */
  const retainedFrom = fs.readFileString(path.join(config.stateDir, CURSOR_FILE)).pipe(
    Effect.map((text) => parseCursor(text).retainedFrom),
    Effect.orElseSucceed(() => 0),
  );
  const scanAgain = () => {
    cursor = 0;
    backfillComplete = false;
    repairSequence = undefined;
    // Looked at again too: `begin` starts from this sequence, and events after it may be gone.
    fullRefreshSequence = undefined;
  };
  const saveProgress = Effect.suspend(() => {
    if (repairSequence === undefined) return Effect.void;
    const progress = encodeProgress({
      rules: 1,
      cursor,
      complete: backfillComplete,
      sequence: repairSequence,
    });
    if (progress === savedProgress) return Effect.void;
    return index
      .saveProgress(progress)
      .pipe(Effect.andThen(Effect.sync(() => (savedProgress = progress))));
  });
  const repairNow = Effect.gen(function* () {
    if (repairSequence === undefined) return;
    const through = yield* latestSequence;
    if (through !== repairSequence && repairSequence + 1 < (yield* retainedFrom)) {
      scanAgain();
      return;
    }
    const now = yield* Clock.currentTimeMillis;
    const dueForFullRefresh =
      lastFullRefreshAt === undefined || now - lastFullRefreshAt >= FULL_REFRESH_INTERVAL_MS;
    if (
      through === repairSequence &&
      restoredThreads.size === 0 &&
      unreadMessages.size === 0 &&
      !dueForFullRefresh
    )
      return;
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
            readonly run_id: string | null;
          }>`
                SELECT aggregate_kind, stream_id, event_type,
                  CASE WHEN event_type = 'message.updated'
                    THEN json_extract(payload_json, '$.id') END AS message_id,
                  CASE WHEN event_type = 'run.updated'
                    THEN json_extract(payload_json, '$.id') END AS run_id
                FROM orchestration_events INDEXED BY idx_orchestration_events_application_high_water
                WHERE (aggregate_kind = 'project'
                    OR (application_event_version = 2 AND aggregate_kind = 'thread'))
                  AND sequence > ${repairSequence} AND sequence <= ${through}
              `);
    const changedProjectIds = new Set<string>();
    const changedThreadIds = new Set<string>();
    const changedMessageIds = new Set<string>();
    const changedRunIds = new Set<string>();
    for (const event of events) {
      if (event.aggregate_kind === "project") {
        changedProjectIds.add(event.stream_id);
      } else if (event.aggregate_kind === "thread") {
        if (event.event_type === "message.updated" && event.message_id !== null)
          changedMessageIds.add(event.message_id);
        if (event.run_id !== null) changedRunIds.add(event.run_id);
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
    // On a restart halfway through indexing, thousands of short chats can have
    // titles but no indexed messages. Read them in pages together. Finish the last
    // chat on a full page separately so even a very long chat keeps its index seek.
    type Position = {
      readonly threadId: string;
      readonly createdAt: string;
      readonly messageId: string;
    };
    for (const ids of Arr.chunksOf(
      restored.filter((id) => knownThreads.has(id)),
      256,
    )) {
      let throughThread = "";
      let tail: Position | undefined;
      while (true) {
        const rows: ReadonlyArray<Position> = yield* read(sql<Position>`
          SELECT m.rowid AS "rowId", m.message_id AS "messageId", m.thread_id AS "threadId",
            m.role AS source, ${messageText(sql)} AS text,
            m.created_at AS "createdAt", m.updated_at AS "updatedAt"
          FROM orchestration_v2_projection_messages m
          WHERE ${
            tail === undefined
              ? sql`m.thread_id IN ${sql.in(ids)} AND m.thread_id > ${throughThread}`
              : sql`m.thread_id = ${tail.threadId}`
          }
            AND (m.created_at, m.message_id) > (${tail?.createdAt ?? ""}, ${tail?.messageId ?? ""})
            AND m.streaming = 0 AND m.role IN ('user','assistant') AND NOT ${hiddenMessage}
            AND m.message_id NOT GLOB ${boardNotePattern}
          ORDER BY m.thread_id, m.created_at, m.message_id LIMIT ${BACKFILL_ROWS}
        `);
        const { messages } = decodeMessages(rows);
        if (messages.length > 0)
          yield* index.upsert(messages.filter((message) => knownThreads.has(message.threadId)));
        if (rows.length === BACKFILL_ROWS) {
          tail = rows.at(-1)!;
          throughThread = tail.threadId;
        } else if (tail !== undefined) {
          tail = undefined;
        } else break;
      }
    }
    const changes = [...new Set([...changedMessageIds, ...unreadMessages.keys()])];
    const unread: string[] = [];
    let unreadable: Schema.SchemaError | undefined;
    for (let start = 0; start < changes.length; start += 100) {
      const ids = changes.slice(start, start + 100);
      const rows = yield* read(sql<{ readonly messageId: string }>`
        SELECT m.rowid AS "rowId", m.message_id AS "messageId", m.thread_id AS "threadId",
          m.role AS source, ${messageText(sql)} AS text,
          m.created_at AS "createdAt", m.updated_at AS "updatedAt"
        FROM orchestration_v2_projection_messages m
        JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
        JOIN projection_projects p ON p.project_id = t.project_id
        WHERE m.message_id IN ${sql.in(ids)} AND m.streaming = 0
          AND m.role IN ('user','assistant') AND t.deleted_at IS NULL
          AND m.message_id NOT GLOB ${boardNotePattern}
          AND p.deleted_at IS NULL AND ${visibleThread} AND NOT ${hiddenMessage}
      `);
      const { failures, messages } = decodeMessages(rows);
      const known = messages.filter((row) => knownThreads.has(row.threadId));
      const present = new Set<string>(known.map((row) => row.messageId));
      const gone = ids.filter((id) => !present.has(id));
      if (gone.length > 0) yield* index.removeMessages(gone);
      yield* index.upsert(known);
      if (failures.length > 0) {
        unreadable ??= failures[0];
        const decoded = new Set<string>(messages.map((row) => row.messageId));
        for (const row of rows) if (!decoded.has(row.messageId)) unread.push(row.messageId);
      }
    }
    const runs = [...changedRunIds];
    for (let start = 0; start < runs.length; start += 100) {
      const hidden = yield* read(sql<{ messageId: string }>`
            SELECT m.message_id AS "messageId"
            FROM orchestration_v2_projection_messages m
            WHERE m.run_id IN ${sql.in(runs.slice(start, start + 100))} AND ${hiddenMessage}
          `);
      for (const row of hidden) yield* index.removeMessage(row.messageId);
    }
    yield* invalidateCount;
    repairSequence = through;
    for (const id of restored) restoredThreads.delete(id);
    const tried = new Map(unreadMessages);
    unreadMessages.clear();
    for (const id of unread) {
      // One that stays broken is left alone until something changes it again.
      const tries = changedMessageIds.has(id) ? 1 : (tried.get(id) ?? 0) + 1;
      if (tries < UNREAD_MESSAGE_TRIES) unreadMessages.set(id, tries);
    }
    yield* saveProgress;
    if (unreadable !== undefined) return yield* unreadable;
  });
  const repair = mutex
    .withPermits(1)(Effect.andThen(checkIndex, repairNow))
    .pipe(Effect.mapError(mapError));
  /** Goes on where the last run stopped, or starts reading from the first message. */
  const begin = Effect.gen(function* () {
    yield* checkIndex;
    if (repairSequence !== undefined) return;
    const latest = yield* latestSequence;
    const stored = Option.getOrUndefined(decodeProgress(yield* index.progress));
    if (fullRefreshSequence === undefined) yield* refreshThreads;
    yield* invalidateCount;
    const last = yield* read(
      sql<{ rowId: number }>`SELECT COALESCE(MAX(rowid), 0) AS "rowId"
        FROM orchestration_v2_projection_messages`,
    );
    // A restored database is behind what the index knows, and compacting storage renumbers rows.
    if (
      stored !== undefined &&
      stored.sequence <= latest &&
      stored.sequence + 1 >= (yield* retainedFrom) &&
      stored.cursor <= (last[0]?.rowId ?? 0)
    ) {
      // A chat restored while the server was off can have messages older than the cursor.
      // During an unfinished scan a title alone can also mean we haven't reached
      // its first message yet. Let the normal scan handle those chats once.
      const through = stored.complete ? undefined : stored.cursor;
      for (const ids of Arr.chunksOf(yield* index.emptyThreads, 256)) {
        const rows = yield* read(readThreadsWithMessages(sql, ids, through));
        for (const row of rows) restoredThreads.add(row.thread_id);
      }
      cursor = stored.cursor;
      backfillComplete = stored.complete;
      repairSequence = stored.sequence;
      yield* repairNow.pipe(Effect.ignore);
      return;
    }
    // Before the scan, so edits to rows already passed by the cursor are still reconciled.
    repairSequence = Math.min(latest, fullRefreshSequence ?? latest);
    cursor = 0;
    backfillComplete = false;
  });
  const backfillBatch = mutex
    .withPermits(1)(
      Effect.gen(function* () {
        if (!(yield* mayFill)) return false;
        yield* begin;
        const rows = yield* read(readSearchBackfillBatch(sql, cursor));
        const { failures, messages } = decodeMessages(rows);
        if (failures.length > 0)
          yield* Effect.logWarning("chat search leaves out messages that can't be read", {
            messages: failures.length,
          });
        const missingThreadIds = [
          ...new Set(
            messages
              .filter((row) => !knownThreads.has(row.threadId))
              .map((row) => String(row.threadId)),
          ),
        ];
        if (missingThreadIds.length > 0) yield* refreshThreadIds(missingThreadIds);
        // Also clears hidden messages an index built before this rule still holds.
        for (const row of messages) if (row.hidden) yield* index.removeMessage(row.messageId);
        yield* index.upsert(
          messages.filter((row) => !row.hidden && knownThreads.has(row.threadId)),
        );
        cursor = rows.at(-1)?.rowId ?? cursor;
        const completed = rows.length < BACKFILL_ROWS;
        if (completed && !backfillComplete) yield* invalidateCount;
        backfillComplete = completed;
        yield* saveProgress;
        return !backfillComplete;
      }),
    )
    .pipe(Effect.mapError(mapError));
  const modelIsUnavailable = Effect.gen(function* () {
    modelStatus = "unavailable";
    retryEmbeddingsAt = (yield* Clock.currentTimeMillis) + 60_000;
    return false as const;
  });
  const embedBatch = Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    if (startedAt < retryEmbeddingsAt) return false;
    if (!(yield* mayFill)) return false;
    const pending = yield* index.pending(embedPieces);
    if (!pending.length) return false;
    const stop = yield* Deferred.make<void>();
    stopEmbedding = stop;
    const result = yield* embed(
      embeddingConfig,
      pending.map((p) => `title: ${p.title || "none"} | text: ${p.text}`),
    ).pipe(
      // One piece alone is the least a slow computer can be asked for.
      Effect.timeoutOrElse({
        duration: pending.length === 1 ? "60 seconds" : "10 seconds",
        orElse: () => Effect.succeed("slow" as const),
      }),
      Effect.catch(() => Effect.succeed("failed" as const)),
      Effect.raceFirst(Deferred.await(stop).pipe(Effect.as("stopped" as const))),
      Effect.ensuring(Effect.sync(() => (stopEmbedding = undefined))),
    );
    if (result === "stopped") return true;
    if (result === "slow") {
      if (pending.length === 1) return yield* modelIsUnavailable;
      embedPieces = Math.ceil(pending.length / 4);
      return true;
    }
    if (result === "failed") {
      // A model that still answers refused one of these pieces: find it, and leave only that out.
      const answers = yield* embed(embeddingConfig, ["chat"]).pipe(
        Effect.timeout("10 seconds"),
        Effect.isSuccess,
      );
      if (!answers) return yield* modelIsUnavailable;
      if (pending.length === 1) yield* index.skipVector(pending[0]!);
      else embedPieces = Math.ceil(pending.length / 4);
      return true;
    }
    modelStatus = "ready";
    yield* index.storeVectors(pending.map((p, i) => ({ ...p, vector: result[i]! })));
    const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
    if (elapsed > SLOW_BATCH_MS) embedPieces = Math.max(1, Math.floor(pending.length / 2));
    else if (elapsed < QUICK_BATCH_MS) embedPieces = Math.min(MAX_EMBED_PIECES, embedPieces * 2);
    return true;
  }).pipe(Effect.mapError(mapError));
  const status = Effect.gen(function* () {
    const indexedMessages = yield* index.count;
    const stats = yield* index.stats;
    const unfinished = !backfillComplete || stats.embeddedChunks < stats.totalChunks;
    return {
      indexedMessages,
      totalMessages: yield* totalMessages,
      ...stats,
      model: embeddingConfig.model,
      modelStatus,
      paused: unfinished && !(yield* mayFill),
    };
  }).pipe(Effect.mapError(mapError));
  const readKeyword = (
    input: OrchestrationSearchThreadsInput,
    projectId?: ProjectId,
    allowedThreadIds?: ReadonlyArray<ThreadId>,
  ) =>
    index.keyword(input.query, input.limit, input.cursor, projectId, allowedThreadIds).pipe(
      Effect.map((result) => ({
        ...result,
        matches: result.matches.filter((match) => !isExcludedSearchThreadId(match.threadId)),
      })),
    );
  /**
   * The words of a search as the model sees them, or null without an answer from the model. The
   * question goes on when its search stops waiting: a model that first has to load would otherwise
   * start over with every letter typed, and never be ready.
   */
  const askModel = (query: string) =>
    Effect.gen(function* () {
      const known = queryVectors.get(query);
      if (known) return known;
      lastSearchAt = yield* Clock.currentTimeMillis;
      if (stopEmbedding) yield* Deferred.succeed(stopEmbedding, undefined);
      if (lastSearchAt < retryEmbeddingsAt) return null;
      const asked = questions.get(query);
      const question = asked ?? {
        waiting: 0,
        answer: Deferred.makeUnsafe<ReadonlyArray<number> | null>(),
      };
      question.waiting++;
      if (asked === undefined) {
        questions.set(query, question);
        yield* Effect.gen(function* () {
          // Typed past before the model got to it.
          if (question.waiting === 0) return null;
          const result = yield* embed(embeddingConfig, [
            `task: search result | query: ${query}`,
          ]).pipe(
            Effect.timeoutOrElse({ duration: "60 seconds", orElse: () => modelIsUnavailable }),
            Effect.catch(() => Effect.succeed(false as const)),
          );
          const vector = result === false ? undefined : result[0];
          modelStatus = vector ? "ready" : "unavailable";
          if (!vector) return null;
          if (queryVectors.size >= 64) queryVectors.delete(queryVectors.keys().next().value!);
          queryVectors.set(query, vector);
          return vector;
        }).pipe(
          asking.withPermits(1),
          Effect.onExit((exit) => {
            questions.delete(query);
            return Deferred.succeed(question.answer, Exit.isSuccess(exit) ? exit.value : null);
          }),
          Effect.forkIn(scope),
        );
      }
      return yield* Deferred.await(question.answer).pipe(
        Effect.ensuring(Effect.sync(() => question.waiting--)),
      );
    });
  const searchWithBudget = (
    input: OrchestrationSearchThreadsInput,
    budget: "120 millis" | "5 seconds",
    keywordResult?: OrchestrationSearchThreadsResult,
    projectId?: ProjectId,
    allowedThreadIds?: ReadonlyArray<ThreadId>,
  ) =>
    Effect.gen(function* () {
      if (allowedThreadIds !== undefined && allowedThreadIds.length === 0) return { matches: [] };
      const keyword = keywordResult ?? (yield* readKeyword(input, projectId, allowedThreadIds));
      const limit = input.limit ?? 50;
      // Chats that only share some words don't take the place of one with the same meaning.
      let semanticSlots =
        limit - keyword.matches.filter(({ matchStrength }) => matchStrength !== 0).length;
      if (input.mode === "keyword" || input.cursor || semanticSlots <= 0) return keyword;
      const vector = yield* askModel(input.query).pipe(
        Effect.timeoutOrElse({ duration: budget, orElse: () => Effect.succeed(null) }),
      );
      const semantic = vector
        ? yield* index.semantic(vector, 50, projectId, allowedThreadIds)
        : { matches: [] };
      const keywordById = new Map(keyword.matches.map((match) => [match.threadId, match]));
      // The worker returns the closest chats first.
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
              closeness: Math.max(match.closeness ?? 0, keywordMatch.closeness ?? 0),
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
  const search: ThreadSearch["Service"]["search"] = (input, projectId, allowedThreadIds) =>
    searchWithBudget(
      input,
      input.mode === "hybrid" ? MEANING_WAIT : "120 millis",
      undefined,
      projectId,
      allowedThreadIds === undefined ? undefined : [...allowedThreadIds],
    ).pipe(Effect.map(withMoves));
  const said: ThreadSearch["Service"]["said"] = (input) =>
    Effect.gen(function* () {
      const found = yield* index.said({ ...input, budgetMs: SAID_BUDGET_MS });
      const matches = found.matches.filter((match) => !isExcludedSearchThreadId(match.threadId));
      const inUserRole = matches.flatMap(({ source, messageId }) =>
        source === "user" && messageId ? [messageId] : [],
      );
      const rows =
        inUserRole.length === 0
          ? []
          : yield* read(sql`SELECT message_id AS id,
                json_extract(payload_json, '$.createdBy') AS author
              FROM orchestration_v2_projection_messages
              WHERE ${sql.in("message_id", inUserRole)}
                AND json_extract(payload_json, '$.createdBy') IN ('agent', 'system')`).pipe(
              Effect.flatMap(decodeAuthors),
            );
      const authors = new Map(rows.map(({ id, author }) => [id, author]));
      return {
        ...found,
        matches: matches.map((match) => ({
          ...match,
          by: (match.messageId ? authors.get(match.messageId) : undefined) ?? match.source,
        })),
      };
    }).pipe(Effect.mapError(mapError));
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
                    searchWithBudget(input, MEANING_WAIT, keyword).pipe(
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
                if (!hiddenThreads.has(m.threadId)) {
                  yield* index.removeMessage(m.id);
                  yield* invalidateCount;
                }
                // Only saves work, so a reply that never ended may be forgotten.
                if (streamingMessages.size >= 4_096) streamingMessages.clear();
                streamingMessages.add(m.id);
              }
              if (m.role === "user" && knownThreads.has(m.threadId))
                yield* refreshActivity(m.threadId);
              return;
            }
            streamingMessages.delete(m.id);
            if (hiddenThreads.has(m.threadId)) return;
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
            yield* invalidateCount;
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
            if (hidden.length > 0) yield* invalidateCount;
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
        yield* invalidateCount;
        cursor = 0;
        backfillComplete = false;
        repairSequence = undefined;
        fullRefreshSequence = undefined;
        lastFullRefreshAt = 0;
        knownThreads.clear();
        indexedRepositories.clear();
        hiddenThreads.clear();
        threadProjectIds.clear();
        movedChats = new Map();
        streamingMessages.clear();
        restoredThreads.clear();
        unreadMessages.clear();
        queryVectors.clear();
        retryEmbeddingsAt = 0;
        savedProgress = "";
        modelStatus = "checking";
        yield* Queue.offer(fill, undefined);
        yield* Queue.offer(work, undefined);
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
          Stream.runForEach((batch) =>
            mutex.withPermits(1)(refreshWorkspaceRoots(batch)).pipe(Effect.ignore),
          ),
          Effect.forkScoped,
        );
      }
      yield* mutex.withPermits(1)(begin).pipe(Effect.ignore, Effect.forkScoped);
      yield* policy.streamChanges.pipe(
        Stream.map((snapshot) => snapshot.shouldRunOpportunisticWork),
        Stream.changes,
        Stream.runForEach((mayWork) =>
          mayWork
            ? Effect.andThen(Queue.offer(fill, undefined), Queue.offer(work, undefined))
            : Effect.void,
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
      // Without more to do, both loops wait for work or for somebody to be back, and look now and
      // then: nothing tells when the processor has time again, or what a failed batch left behind.
      const rest = (signal: Queue.Dequeue<void>) =>
        Queue.take(signal).pipe(Effect.timeoutOption(IDLE_CHECK_INTERVAL));
      const fillLogged = logFailureStreak("chat search could not read stored messages");
      const embedLogged = logFailureStreak("chat search could not index by meaning");
      const repairLogged = logFailureStreak("chat search could not catch up with changes");
      yield* Effect.forever(
        backfillBatch.pipe(
          fillLogged,
          Effect.orElseSucceed(() => false),
          Effect.flatMap((more) => (more ? Effect.sleep("250 millis") : rest(fill))),
        ),
      ).pipe(Effect.forkScoped);
      // Rests as long as each batch took, so the model never has more than half of its computer.
      yield* Effect.forever(
        Effect.gen(function* () {
          if ((yield* Clock.currentTimeMillis) - lastSearchAt >= SEARCH_QUIET_MS) {
            const [took, more] = yield* embedBatch.pipe(
              embedLogged,
              Effect.orElseSucceed(() => false),
              Effect.timed,
            );
            if (more)
              return yield* Effect.sleep(
                Duration.clamp(took, {
                  minimum: Duration.millis(250),
                  maximum: Duration.seconds(5),
                }),
              );
            yield* rest(work);
          }
          yield* Effect.sleep("1 second");
        }),
      ).pipe(Effect.forkScoped);
      // Startup scans repair persisted caches; subsequent passes visit only
      // messages changed since that scan and refresh project/thread visibility.
      yield* Effect.forever(
        Effect.sleep("30 seconds").pipe(Effect.andThen(repair.pipe(repairLogged)), Effect.ignore),
      ).pipe(Effect.forkScoped);
    });
  return ThreadSearch.of({
    search,
    said,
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
