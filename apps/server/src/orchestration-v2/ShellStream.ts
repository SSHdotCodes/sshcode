import { delegatedTaskHandle } from "@t3tools/shared/delegatedTaskHandle";
import type {
  ApplicationStoredEvent,
  OrchestrationProjectShell,
  OrchestrationV2ArchivedShellSnapshot,
  OrchestrationV2ArchivedShellStreamItem,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2StoredEvent,
  OrchestrationV2SubagentRun,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import {
  isLiveSubagentShell,
  isProviderNativeSubagentThread,
  OrchestrationProjectShell as ProjectShellSchema,
  OrchestrationV2ThreadShell as ThreadShellSchema,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Pull from "effect/Pull";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous SHA-256 digest of resolved project identities.
import * as NodeCrypto from "node:crypto";

import { LIVE_STREAM_MAX_ITEMS, LiveStreamBufferError } from "./LiveStreamBudget.ts";
import { shouldYieldSnapshot } from "./mapSnapshotRows.ts";

/** Build the regular navigation shell without duplicating the archive dataset. */
export function buildActiveShellSnapshot(input: {
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly threads: OrchestrationV2ThreadShellSnapshot;
  readonly snapshotSequence: number;
}): OrchestrationV2ShellSnapshot {
  return {
    schemaVersion: input.threads.schemaVersion,
    snapshotSequence: input.snapshotSequence,
    projects: input.projects,
    threads: input.threads.threads,
    archivedThreads: [],
  };
}

export type IdleSubagentOmission = "provider" | "all";

type SubagentSnapshotRow = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "lineage"
  | "forkedFrom"
  | "overviewWaitTargets"
  | "createdBy"
  | "creationSource"
  | "status"
  | "activeProviderThreadId"
  | "activityRunStatus"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
  | "lastVisitedAt"
  | "pinnedMessages"
  | "hasActionableProposedPlan"
  | "linkedPullRequest"
  | "branchPullRequest"
  | "pullRequests"
>;

/** Leave idle children to family reads while preserving global readers and live ancestry. */
export function omitIdleSubagentShells<T extends SubagentSnapshotRow>(
  threads: ReadonlyArray<T>,
  omission: IdleSubagentOmission = "provider",
): ReadonlyArray<T> {
  const parentIdOf = (thread: T): ThreadId | null =>
    thread.lineage.parentEnvironmentId === undefined ? thread.lineage.parentThreadId : null;

  const waitReferences = new Set(
    threads.flatMap(
      (thread) => thread.overviewWaitTargets?.map((target) => target.reference) ?? [],
    ),
  );
  const namedInWait = (thread: T) =>
    waitReferences.size > 0 &&
    thread.lineage.relationshipToParent === "subagent" &&
    (waitReferences.has(thread.id) ||
      (thread.forkedFrom?.type === "node" &&
        (waitReferences.has(thread.forkedFrom.nodeId) ||
          waitReferences.has(delegatedTaskHandle(thread.forkedFrom.nodeId)))));

  if (omission === "provider") {
    // Preserve the original opt-in's selection for older clients and their cached shells.
    const parents = new Set(
      threads
        .filter((thread) => thread.lineage.relationshipToParent === "subagent")
        .map(parentIdOf),
    );
    return threads.filter(
      (thread) =>
        !isProviderNativeSubagentThread(thread) ||
        isLiveSubagentShell(thread) ||
        (thread.pinnedMessages?.length ?? 0) > 0 ||
        parents.has(thread.id) ||
        namedInWait(thread),
    );
  }

  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const kept = new Set<ThreadId>();
  for (const thread of threads) {
    // User-model history, pinned replies, unread markers, Discord attention and PR links are read
    // across families. Keep the rows that can affect those surfaces at connect.
    if (
      thread.lineage.relationshipToParent === "subagent" &&
      !isLiveSubagentShell(thread) &&
      !namedInWait(thread) &&
      thread.createdBy !== "user" &&
      thread.lastVisitedAt == null &&
      !thread.pinnedMessages?.length &&
      thread.status !== "failed" &&
      !(
        thread.status === "idle" &&
        thread.activeProviderThreadId != null &&
        !isProviderNativeSubagentThread(thread)
      ) &&
      !thread.hasActionableProposedPlan &&
      thread.linkedPullRequest == null &&
      thread.branchPullRequest == null &&
      !thread.pullRequests?.length
    )
      continue;
    // Follow local ancestry for kept chats, including forks from a child.
    let ancestor: T | undefined = thread;
    while (ancestor !== undefined && !kept.has(ancestor.id)) {
      kept.add(ancestor.id);
      const parentId = parentIdOf(ancestor);
      ancestor = parentId === null ? undefined : byId.get(parentId);
    }
  }
  return threads.filter((thread) => kept.has(thread.id));
}

/** A list of finished subagents shows about nine rows at once. */
const NEWEST_FINISHED_SUBAGENTS = 12;

type FamilyRow = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "lineage"
  | "latestRunCompletedAt"
  | "activityRunStatus"
  | "status"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
>;

/**
 * What a view of one chat needs from its family at first: itself and the parents above it, its
 * working subagents and the newest finished ones. A lead can own thousands of finished ones, so
 * the others go by id, which is enough to count them.
 */
export function newestOfThreadFamily<T extends FamilyRow>(
  family: ReadonlyArray<T>,
  threadId: ThreadId,
): { readonly threads: ReadonlyArray<T>; readonly olderFinishedIds: ReadonlyArray<ThreadId> } {
  const byId = new Map(family.map((thread) => [thread.id, thread]));
  const kept = new Set<ThreadId>();
  for (
    let next = byId.get(threadId);
    next !== undefined && !kept.has(next.id);
    next =
      next.lineage.parentThreadId === null || next.lineage.parentEnvironmentId !== undefined
        ? undefined
        : byId.get(next.lineage.parentThreadId)
  ) {
    kept.add(next.id);
  }
  const finished: T[] = [];
  for (const thread of family) {
    if (thread.lineage.parentThreadId !== threadId) continue;
    if (isLiveSubagentShell(thread)) kept.add(thread.id);
    else finished.push(thread);
  }
  const endedAt = (thread: T) =>
    thread.latestRunCompletedAt ? DateTime.toEpochMillis(thread.latestRunCompletedAt) : 0;
  finished.sort((left, right) => endedAt(right) - endedAt(left));
  for (const thread of finished.slice(0, NEWEST_FINISHED_SUBAGENTS)) kept.add(thread.id);
  return {
    threads: family.filter((thread) => kept.has(thread.id)),
    olderFinishedIds: finished.slice(NEWEST_FINISHED_SUBAGENTS).map((thread) => thread.id),
  };
}

/** When each of these subagents last ran, for those that did since then. */
export function subagentRunsSince(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  since: DateTime.Utc,
): ReadonlyArray<OrchestrationV2SubagentRun> {
  const from = DateTime.toEpochMillis(since);
  return threads.flatMap((thread) => {
    const startedAt = thread.latestRunStartedAt ?? thread.latestRunRequestedAt ?? null;
    if (startedAt === null) return [];
    const completedAt = thread.latestRunCompletedAt ?? null;
    return DateTime.toEpochMillis(completedAt ?? startedAt) < from
      ? []
      : [{ id: thread.id, providerInstanceId: thread.providerInstanceId, startedAt, completedAt }];
  });
}

/**
 * The rows that can be a project's last work: the newest by each way the chat list sorts, and the
 * newest in two worktrees, since a new chat can already be in the first.
 */
export function newestOfProjects(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  const kept = new Set<ThreadId>();
  const newestFirst = (at: (thread: OrchestrationV2ThreadShell) => DateTime.Utc) =>
    threads.toSorted(
      (left, right) => DateTime.toEpochMillis(at(right)) - DateTime.toEpochMillis(at(left)),
    );
  const byUpdate = newestFirst((thread) => thread.updatedAt);
  for (const order of [
    byUpdate,
    newestFirst((thread) => thread.latestUserMessageAt ?? thread.updatedAt),
    newestFirst((thread) => thread.createdAt),
  ]) {
    const seen = new Set<ProjectId>();
    for (const thread of order) {
      if (seen.has(thread.projectId)) continue;
      seen.add(thread.projectId);
      kept.add(thread.id);
    }
  }
  const worktrees = new Map<ProjectId, Set<string>>();
  for (const thread of byUpdate) {
    if (thread.worktreePath === null) continue;
    const paths = worktrees.get(thread.projectId) ?? new Set();
    if (paths.size >= 2 || paths.has(thread.worktreePath)) continue;
    worktrees.set(thread.projectId, paths.add(thread.worktreePath));
    kept.add(thread.id);
  }
  return threads.filter((thread) => kept.has(thread.id));
}

export function idleSubagentOmissionMarkers(omission: IdleSubagentOmission | undefined) {
  if (omission === undefined) return {};
  return {
    idleSubagentsOmitted: true as const,
    ...(omission === "all" ? { idleAppOwnedSubagentsOmitted: true as const } : {}),
  };
}

/**
 * One transaction covers the reads so they agree; the threads are decoded after it commits,
 * because the server shares one SQLite connection and decoding a large shell takes longer than
 * reading it.
 */
export const loadShellSnapshotParts = <E1, E2, E3, E4>(input: {
  readonly sql: SqlClient.SqlClient;
  readonly readThreads: Effect.Effect<Effect.Effect<OrchestrationV2ThreadShellSnapshot, E2>, E1>;
  readonly listProjects: Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, E3>;
  readonly latestSequence: Effect.Effect<number, E4>;
}) =>
  Effect.gen(function* () {
    // Read on the reader worker, off the event loop and the writer.
    const [decodeThreads, projects, snapshotSequence] = yield* input.sql
      .withTransaction(
        NodeSqliteClient.readTogether([
          input.readThreads,
          input.listProjects,
          input.latestSequence,
        ]),
      )
      .pipe(NodeSqliteClient.readOnly);
    return { projects, threads: yield* decodeThreads, snapshotSequence };
  });

export type ShellApplicationEvent =
  | Pick<
      Extract<ApplicationStoredEvent, { readonly aggregateKind: "project" }>,
      "aggregateKind" | "aggregateId" | "type" | "sequence"
    >
  | {
      readonly sequence: number;
      readonly event: Pick<OrchestrationV2StoredEvent["event"], "threadId">;
    };

/** Shell updates refetch an aggregate; drop transcript bodies before retaining an event. */
export function toShellApplicationEvent(stored: ApplicationStoredEvent): ShellApplicationEvent {
  return "aggregateKind" in stored
    ? {
        aggregateKind: stored.aggregateKind,
        aggregateId: stored.aggregateId,
        type: stored.type,
        sequence: stored.sequence,
      }
    : { sequence: stored.sequence, event: { threadId: stored.event.threadId } };
}

/** One project or chat: the newest event of each is all its row needs. */
export const shellEventKey = (stored: ShellApplicationEvent) =>
  "aggregateKind" in stored ? `project:${stored.aggregateId}` : `thread:${stored.event.threadId}`;

/** Keep only the newest shell-relevant event per project/thread aggregate. */
export function coalesceShellApplicationEvents<A extends ShellApplicationEvent>(
  events: Iterable<A>,
): ReadonlyArray<A> {
  const latestByAggregate = new Map<string, A>();
  for (const stored of events) latestByAggregate.set(shellEventKey(stored), stored);
  return Array.from(latestByAggregate.values()).sort(
    (left, right) => left.sequence - right.sequence,
  );
}

/**
 * Both streams as one, taking nothing from the tail before the client asks for it. Stream.merge
 * keeps up to 16 chunks ready, so a slow client got the list as it had been, chunk by chunk,
 * before the rows as they are now. One enrichment item waits, so a client that stopped reading
 * does not keep the server making more of them.
 */
const mergeWithoutReadAhead = <A, E, R, A2, E2, R2>(
  tail: Stream.Stream<A, E, R>,
  enrichment: Stream.Stream<A2, E2, R2>,
): Stream.Stream<A | A2, E | E2, R | R2> =>
  Stream.fromPull(
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const pullTail = (yield* Stream.toPull(tail)).pipe(
        Effect.asSome,
        Pull.catchDone(() => Effect.succeedNone),
      );
      const extras = yield* Stream.toQueue(enrichment, { capacity: 1 });
      const extrasReady = Effect.exit(Queue.peek(extras));
      let tailOpen = true;
      let extrasOpen = true;
      // Kept across pulls: an extra can arrive first, and must not cancel the tail's own read.
      let nextFromTail: Fiber.Fiber<Option.Option<Arr.NonEmptyReadonlyArray<A>>, E> | undefined;
      const pull: Pull.Pull<Arr.NonEmptyReadonlyArray<A | A2>, E | E2, void, R> = Effect.gen(
        function* () {
          while (tailOpen || extrasOpen) {
            if (tailOpen) nextFromTail ??= yield* Effect.forkIn(pullTail, scope);
            if (nextFromTail === undefined) yield* extrasReady;
            else if (!extrasOpen) yield* Fiber.await(nextFromTail);
            else yield* Effect.raceFirst(Fiber.await(nextFromTail), extrasReady);
            // Look at what is there rather than at who won: both can be ready at once.
            const fromTail = nextFromTail?.pollUnsafe();
            if (fromTail !== undefined) {
              nextFromTail = undefined;
              const items = yield* fromTail;
              if (Option.isSome(items)) return items.value;
              tailOpen = false;
              continue;
            }
            const items = yield* Queue.clear(extras);
            if (Arr.isReadonlyArrayNonEmpty(items)) return items;
            extrasOpen = false;
          }
          return yield* Cause.done();
        },
      );
      return pull;
    }),
  ).pipe(Stream.scoped);

/**
 * Emit the initial shell prefix strictly first, then merge the post-prefix
 * tail with enrichment refreshes. Prevents a newer marked enrichment from
 * landing before the unmarked authoritative initial snapshot.
 */
export function composeShellStreamWithEnrichment<A, E, R, A2, E2, R2, A3, E3, R3>(input: {
  readonly initial: Stream.Stream<A, E, R>;
  readonly tail: Stream.Stream<A2, E2, R2>;
  readonly enrichment: Stream.Stream<A3, E3, R3>;
}): Stream.Stream<A | A2 | A3, E | E2 | E3, R | R2 | R3> {
  return Stream.concat(input.initial, mergeWithoutReadAhead(input.tail, input.enrichment));
}

const sameProjects = Schema.toEquivalence(Schema.Array(ProjectShellSchema));

/** Drop repeated metadata refreshes within one subscription, preserving resolution progress. */
export function dedupeShellEnrichment<E, R>(
  stream: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>,
): Stream.Stream<OrchestrationV2ShellStreamItem, E, R> {
  return Stream.suspend(() => {
    let previous:
      | {
          readonly projects: ReadonlyArray<OrchestrationProjectShell>;
          readonly roots: ReadonlySet<string>;
        }
      | undefined;
    return stream.pipe(
      Stream.filter((item) => {
        if (item.kind !== "snapshot") {
          // A project delta may change which projects/identities a later refresh repairs.
          if (item.kind === "project.updated" || item.kind === "project.removed")
            previous = undefined;
          return true;
        }
        if (
          item.resolvedRepositoryIdentityRoots === undefined ||
          item.snapshot.threads.length > 0 ||
          item.snapshot.archivedThreads.length > 0
        ) {
          previous = undefined;
          return true;
        }
        const roots = new Set(item.resolvedRepositoryIdentityRoots);
        const prior = previous;
        if (
          prior !== undefined &&
          roots.size === prior.roots.size &&
          [...roots].every((root) => prior.roots.has(root)) &&
          sameProjects(prior.projects, item.snapshot.projects)
        )
          return false;
        previous = { projects: item.snapshot.projects, roots };
        return true;
      }),
    );
  });
}

/** Build a shell snapshot stream item for a batched enrichment completion. */
export function shellStreamItemFromEnrichmentRefresh(input: {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly changes: ReadonlyArray<{ readonly workspaceRoot: string }>;
}): Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }> {
  const resolvedRepositoryIdentityRoots = [
    ...new Set(input.changes.map((change) => change.workspaceRoot)),
  ];
  return {
    kind: "snapshot",
    snapshot: {
      ...input.snapshot,
      projects: input.snapshot.projects.filter((project) =>
        resolvedRepositoryIdentityRoots.includes(project.workspaceRoot),
      ),
      threads: [],
      archivedThreads: [],
    },
    resolvedRepositoryIdentityRoots,
  };
}

type ShellSnapshotItem = Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }>;

const encodeArchiveRow = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// Active chats constantly advance the shared sequence. Compare the ordered archive rows
// themselves, including decorations, and always send current projects and the new sequence.
export const archiveForClient = Effect.fnUntraced(function* (
  snapshot: OrchestrationV2ArchivedShellSnapshot,
  knownThreadsDigest: string | null | undefined,
) {
  if (knownThreadsDigest === undefined) return snapshot;
  const hash = NodeCrypto.createHash("sha256").update(String(snapshot.schemaVersion));
  let start = performance.now();
  for (const [index, row] of snapshot.threads.entries()) {
    hash.update(encodeArchiveRow(row));
    if (shouldYieldSnapshot(index + 1, start)) {
      yield* Effect.yieldNow;
      start = performance.now();
    }
  }
  const threadsDigest = hash.digest("hex");
  return {
    ...snapshot,
    threadsDigest,
    threads: threadsDigest === knownThreadsDigest ? [] : snapshot.threads,
  };
});

/**
 * Stable digest of resolved project repository identities so caught-up shell resumes can
 * omit the redundant project metadata snapshot frame when identities have not changed.
 */
export function projectIdentitiesDigest(
  projects: ReadonlyArray<
    Pick<OrchestrationProjectShell, "id" | "workspaceRoot" | "repositoryIdentity">
  >,
): string {
  const normalized = projects
    .map((project) => [project.id, project.workspaceRoot, project.repositoryIdentity ?? null])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify(normalized))
    .digest("hex")
    .slice(0, 16);
}

/**
 * Initial subscribe frames: always emit the unmarked authoritative snapshot,
 * then a same-sequence enrichment frame only when some roots already resolved.
 */
export function shellStreamItemsFromInitialSnapshot(input: {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
  readonly projectIdentities?: string;
}): readonly [ShellSnapshotItem, ...Array<ShellSnapshotItem>] {
  const identities =
    input.projectIdentities === undefined ? {} : { projectIdentities: input.projectIdentities };
  const authoritative = {
    kind: "snapshot" as const,
    snapshot: input.snapshot,
    ...identities,
  };
  if (input.resolvedRepositoryIdentityRoots.length === 0) {
    return [authoritative];
  }
  return [
    authoritative,
    {
      kind: "snapshot" as const,
      snapshot: {
        ...input.snapshot,
        projects: input.snapshot.projects.filter((project) =>
          input.resolvedRepositoryIdentityRoots.includes(project.workspaceRoot),
        ),
        threads: [],
        archivedThreads: [],
      },
      resolvedRepositoryIdentityRoots: [...new Set(input.resolvedRepositoryIdentityRoots)],
      ...identities,
    },
  ];
}

/** Resume after HTTP/cache hydration with metadata only, never another full shell body. */
export function shellStreamItemsFromResumeSnapshot(input: {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
  readonly projectIdentities?: string;
}): ReadonlyArray<Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }>> {
  return shellStreamItemsFromInitialSnapshot(input).filter(
    (item) => item.resolvedRepositoryIdentityRoots !== undefined,
  );
}

const equalThreadShells = Schema.toEquivalence(ThreadShellSchema);

// Every client gets the same two rows of a chat after each other, so they share one comparison.
// Weak both ways: a remembered answer keeps neither row alive.
const comparedShells = new WeakMap<
  OrchestrationV2ThreadShell,
  WeakMap<OrchestrationV2ThreadShell, boolean>
>();

/** True when two rows of a chat differ in nothing but `updatedAt`. */
function sameThreadShell(
  thread: OrchestrationV2ThreadShell,
  previous: OrchestrationV2ThreadShell,
): boolean {
  let answers = comparedShells.get(thread);
  if (answers === undefined) {
    answers = new WeakMap();
    comparedShells.set(thread, answers);
  }
  let same = answers.get(previous);
  if (same === undefined) {
    same = equalThreadShells({ ...thread, updatedAt: previous.updatedAt }, previous);
    answers.set(previous, same);
  }
  return same;
}

let shellReads = 0;
/**
 * When a row or a whole list was read, in steps counted up from server start. Two reads that
 * overlap say nothing about which of them saw the newer state.
 */
interface ReadSpan {
  readonly from: number;
  readonly to: number;
}
const shellReadSpans = new WeakMap<object, ReadSpan>();

/** Runs a read and remembers when it was, for `rereadOlderThreadRows`. */
const inReadOrder = <A, E, R>(
  read: Effect.Effect<A, E, R>,
  results: (value: A) => Iterable<object | null>,
) =>
  Effect.suspend(() => {
    const from = ++shellReads;
    return Effect.tap(read, (value) =>
      Effect.sync(() => {
        const span = { from, to: ++shellReads };
        for (const result of results(value)) if (result !== null) shellReadSpans.set(result, span);
      }),
    );
  });
export const readThreadRowInOrder = <E, R>(
  read: Effect.Effect<OrchestrationV2ThreadShell | null, E, R>,
) => inReadOrder(read, (row) => [row]);
/** The same for many rows from one read. */
export const readThreadRowsInOrder = <
  A extends { readonly threads: ReadonlyArray<OrchestrationV2ThreadShell> },
  E,
  R,
>(
  read: Effect.Effect<A, E, R>,
) => inReadOrder(read, (loaded) => loaded.threads);
export const readShellSnapshotInOrder = <
  A extends { readonly snapshot: OrchestrationV2ShellSnapshot },
  E,
  R,
>(
  read: Effect.Effect<A, E, R>,
) => inReadOrder(read, (loaded) => [loaded.snapshot]);

/** The thread rows one subscription has. Its stages must agree on them. */
export interface SentThreadRows {
  /** The last changed row of each thread, and the newest read that still found it that way. */
  readonly changed: Map<
    ThreadId,
    { readonly thread: OrchestrationV2ThreadShell; readonly sentAt: number; read?: ReadSpan }
  >;
  /** When each thread's row on the client was read. Oldest news first. */
  readonly shown: Map<ThreadId, number>;
  /** The same for threads not in `shown`. */
  shownBefore: number;
}
export const makeSentThreadRows = (): SentThreadRows => ({
  changed: new Map(),
  shown: new Map(),
  shownBefore: 0,
});
const SHOWN_ROWS_MAX = 4_096;
const noteShown = (rows: SentThreadRows, threadId: ThreadId, readAt: number) => {
  rows.shown.delete(threadId);
  rows.shown.set(threadId, readAt);
  if (rows.shown.size <= SHOWN_ROWS_MAX) return;
  const [oldest, at] = rows.shown.entries().next().value!;
  rows.shown.delete(oldest);
  rows.shownBefore = Math.max(rows.shownBefore, at);
};

/** How long an unchanged thread shell may go unsent on a live subscription. */
const UNCHANGED_THREAD_SHELL_RESEND_MS = 5_000;

/**
 * Drop live `thread.updated` deltas whose shell matches the last one this
 * subscription sent, apart from `updatedAt`. Every thread event bumps
 * `updatedAt`, so tool output and streaming text alone used to send the full,
 * otherwise unchanged shell once per batch.
 *
 * A skipped delta leaves the client cursor behind, and a resume replays the
 * events after that cursor. So an unchanged shell is still sent once its last
 * send is `UNCHANGED_THREAD_SHELL_RESEND_MS` old. That bounds both the replay
 * and how stale the client's `updatedAt` can get.
 */
export function skipUnchangedThreadShells<A extends OrchestrationV2ShellStreamItem, E, R>(
  stream: Stream.Stream<A, E, R>,
  rows?: SentThreadRows,
): Stream.Stream<A, E, R> {
  return Stream.suspend(() => {
    const sent = rows ?? makeSentThreadRows();
    const { changed, shown } = sent;
    // A new live tail follows a new snapshot, which can lack what an earlier tail sent.
    changed.clear();
    return stream.pipe(
      Stream.filterEffect((item) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          if (item.kind === "thread.removed") {
            changed.delete(item.threadId);
            return true;
          }
          if (item.kind !== "thread.updated") return true;
          const read = shellReadSpans.get(item.thread);
          const previous = changed.get(item.thread.id);
          if (
            previous !== undefined &&
            now - previous.sentAt < UNCHANGED_THREAD_SHELL_RESEND_MS &&
            sameThreadShell(item.thread, previous.thread)
          ) {
            // The row sent before is as good as this one.
            if (
              read !== undefined &&
              previous.read !== undefined &&
              read.from > previous.read.from
            ) {
              if (shown.get(item.thread.id) === previous.read.to) {
                noteShown(sent, item.thread.id, read.to);
              }
              previous.read = read;
            }
            return false;
          }
          // Newest last, so rows too old to compare with go from the front.
          changed.delete(item.thread.id);
          for (const [threadId, { sentAt }] of changed) {
            if (now - sentAt < UNCHANGED_THREAD_SHELL_RESEND_MS) break;
            changed.delete(threadId);
          }
          changed.set(item.thread.id, {
            thread: item.thread,
            sentAt: now,
            ...(read === undefined ? {} : { read }),
          });
          return true;
        }),
      ),
    );
  });
}

/**
 * Rows reach one subscriber from several places: the replay when it joins, the projector shared
 * by all clients, and refreshes of names and pictures. A row read earlier can arrive after one
 * read later and would put an old title or name back, or a removed chat. An update still carries
 * its event's sequence, so it is read again rather than dropped.
 */
export function rereadOlderThreadRows<E, R, E2, R2>(
  stream: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>,
  read: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null, E2, R2>,
  rows?: SentThreadRows,
): Stream.Stream<OrchestrationV2ShellStreamItem, E | E2, R | R2> {
  return Stream.suspend(() => {
    const sent = rows ?? makeSentThreadRows();
    const { changed, shown } = sent;
    /** Notes a row as shown. False when the client may have one that was read later. */
    const show = (row: OrchestrationV2ThreadShell) => {
      const last = changed.get(row.id);
      const span = last?.thread === row ? last.read : shellReadSpans.get(row);
      if (span === undefined) return true;
      if (span.from < (shown.get(row.id) ?? sent.shownBefore)) return false;
      noteShown(sent, row.id, span.to);
      return true;
    };
    /** The client no longer has the row `skipUnchangedThreadShells` compares with. */
    const showOther = (row: OrchestrationV2ThreadShell) => {
      const newest = show(row);
      if (newest) changed.delete(row.id);
      return newest;
    };
    /** Any row read before now may be from before the removal. */
    const showNone = (threadId: ThreadId) => {
      changed.delete(threadId);
      noteShown(sent, threadId, ++shellReads);
    };
    const readAgain = (threadId: ThreadId) =>
      Effect.map(readThreadRowInOrder(read(threadId)), (shell) => {
        if (shell === null) showNone(threadId);
        else showOther(shell);
        return shell;
      });
    /** The whole list, with the rows the client has a later read of read again. */
    const newestSnapshot = (
      item: Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }>,
    ) =>
      Effect.gen(function* () {
        const { snapshot } = item;
        const span = shellReadSpans.get(snapshot);
        changed.clear();
        for (const [threadId, readAt] of shown) {
          if (span === undefined || readAt <= span.from) shown.delete(threadId);
        }
        sent.shownBefore = span?.to ?? 0;
        if (shown.size === 0) return item;
        const threads: Array<OrchestrationV2ThreadShell> = [];
        for (const row of snapshot.threads) {
          const newest = shown.has(row.id) ? yield* readAgain(row.id) : row;
          if (newest !== null && newest.archivedAt === null) threads.push(newest);
        }
        return { ...item, snapshot: { ...snapshot, threads } };
      });
    const newestOnly = (
      item: OrchestrationV2ShellStreamItem,
    ): Effect.Effect<OrchestrationV2ShellStreamItem, E2, R2> => {
      switch (item.kind) {
        case "thread.removed":
          showNone(item.threadId);
          return Effect.succeed(item);
        case "snapshot": {
          if (item.resolvedRepositoryIdentityRoots === undefined) return newestSnapshot(item);
          const { snapshot } = item;
          if (snapshot.threads.length === 0) return Effect.succeed(item);
          // The read the client has can have overlapped this one, and miss what this one saw.
          return Effect.map(
            Effect.forEach(snapshot.threads, (row) =>
              showOther(row) ? Effect.succeed(row) : readAgain(row.id),
            ),
            (rows) => {
              const threads = rows.flatMap((row) => (row?.archivedAt === null ? [row] : []));
              return { ...item, snapshot: { ...snapshot, threads } };
            },
          );
        }
        case "thread.updated": {
          if (show(item.thread)) return Effect.succeed(item);
          const { sequence } = item;
          const threadId = item.thread.id;
          return Effect.map(readAgain(threadId), (shell) =>
            shellStreamItemFromThreadShell({ stored: { sequence, event: { threadId } }, shell }),
          );
        }
        default:
          return Effect.succeed(item);
      }
    };
    return stream.pipe(
      // Whole chunks: each one costs the client a round trip.
      Stream.mapArrayEffect((items) => Effect.forEach(items, newestOnly)),
    );
  });
}

export type LiveShellDelta = Exclude<
  OrchestrationV2ShellStreamItem,
  { readonly kind: "snapshot" | "synchronized" }
>;

const shellDeltaKey = (item: LiveShellDelta) => {
  switch (item.kind) {
    case "thread.updated":
      return `thread:${item.thread.id}`;
    case "thread.removed":
      return `thread:${item.threadId}`;
    case "project.updated":
      return `project:${item.project.id}`;
    case "project.removed":
      return `project:${item.projectId}`;
  }
};

export const liveShellOverflow = () =>
  new LiveStreamBufferError({
    message: "Too many chats changed while the client was busy. It needs a fresh list.",
  });

/**
 * What one client still has to get from the live list. Rows are whole, so while the client is
 * busy with the last chunk a chat's newer row takes the place of its older one, in sequence
 * order, as within one batch. A slow client therefore gets the current list in fewer, later
 * chunks, and never holds more than one row for each chat.
 *
 * Past `maxItems` chats a snapshot is the smaller answer: the pull fails with
 * `LiveStreamBufferError`, on which `resyncLiveTailOnOverflow` sends one.
 */
export function makeLiveShellBacklog<E>(options: {
  /** Runs when the client is ready for more and nothing is waiting for it. */
  readonly onWaiting: () => void;
  readonly maxItems?: number;
}) {
  const maxItems = options.maxItems ?? LIVE_STREAM_MAX_ITEMS;
  const pending = new Map<string, LiveShellDelta>();
  let ended: Effect.Effect<never, E | LiveStreamBufferError> | undefined;
  let resumePull: (() => void) | undefined;
  const wake = () => {
    const resume = resumePull;
    resumePull = undefined;
    resume?.();
  };
  const fail = (error: E | LiveStreamBufferError) => {
    if (ended !== undefined) return;
    ended = Effect.fail(error);
    pending.clear();
    wake();
  };
  const pull: Effect.Effect<
    Arr.NonEmptyReadonlyArray<LiveShellDelta>,
    E | LiveStreamBufferError
  > = Effect.suspend(() => {
    if (ended !== undefined) return ended;
    const items = [...pending.values()];
    pending.clear();
    if (Arr.isReadonlyArrayNonEmpty(items)) return Effect.succeed(items);
    return Effect.flatten(
      Effect.callback<typeof pull>((resume) => {
        const own = () => resume(Effect.succeed(pull));
        resumePull = own;
        options.onWaiting();
        return Effect.sync(() => {
          if (resumePull === own) resumePull = undefined;
        });
      }),
    );
  });
  return {
    /** Takes one batch, in sequence order. False once the client needs a fresh list instead. */
    offer: (items: ReadonlyArray<LiveShellDelta>): boolean => {
      for (const item of items) {
        if (ended !== undefined) break;
        const key = shellDeltaKey(item);
        pending.delete(key);
        pending.set(key, item);
        if (pending.size > maxItems) fail(liveShellOverflow());
      }
      if (pending.size > 0) wake();
      return ended === undefined;
    },
    fail,
    /** The client has everything offered so far and is ready for more. */
    isWaiting: () => resumePull !== undefined,
    stream: Stream.fromPull(Effect.succeed(pull)),
  };
}

export type LiveShellBacklog<E> = ReturnType<typeof makeLiveShellBacklog<E>>;

/** An unarchive or a delete, which alone say that a chat left the archive. */
const mayLeaveArchive = ({ event }: OrchestrationV2StoredEvent) =>
  event.type === "thread.unarchived" || event.type === "thread.deleted";

/**
 * Keep one stored event per thread within a coalescing window: the newest, or the newest that can
 * take the chat out of the archive. A message to an archived chat saves its run right after the
 * unarchive, and that run says nothing about the archive.
 */
export function coalesceStoredThreadEvents(
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
): ReadonlyArray<OrchestrationV2StoredEvent> {
  const latestByThreadId = new Map<string, OrchestrationV2StoredEvent>();
  for (const stored of events) {
    const kept = latestByThreadId.get(stored.event.threadId);
    if (kept !== undefined && mayLeaveArchive(kept) && !mayLeaveArchive(stored)) continue;
    latestByThreadId.set(stored.event.threadId, stored);
  }
  return Array.from(latestByThreadId.values()).sort(
    (left, right) => left.sequence - right.sequence,
  );
}

/**
 * Converts a committed event and the affected thread's current shell into one
 * delta. `shell` is null when the thread is deleted or unknown.
 */
export function shellStreamItemFromThreadShell(input: {
  readonly stored: Extract<ShellApplicationEvent, { readonly event: unknown }>;
  readonly shell: OrchestrationV2ThreadShell | null;
}): LiveShellDelta {
  if (input.shell !== null) {
    if (input.shell.archivedAt !== null) {
      return {
        kind: "thread.removed",
        sequence: input.stored.sequence,
        location: "active",
        threadId: input.shell.id,
      };
    }
    return {
      kind: "thread.updated",
      sequence: input.stored.sequence,
      location: "active",
      thread: input.shell,
    };
  }

  return {
    kind: "thread.removed",
    sequence: input.stored.sequence,
    location: "active",
    threadId: input.stored.event.threadId,
    deleted: true,
  };
}

/** Newest first: a client away for months hears of this many. */
const DELETED_WHILE_AWAY_MAX = 1_000;

/**
 * The chats deleted after a client's own list, for one that gets a whole new list instead of the
 * events in between. A chat missing from that list could as well be archived, so without these
 * the client keeps what it saved about the deleted ones for good. They go before the list: the
 * client passes over what its list already covers.
 */
export const readDeletedWhileAway = (input: {
  readonly sql: SqlClient.SqlClient;
  readonly afterSequence: number;
  readonly throughSequence: number;
}) =>
  input.sql<{ readonly thread_id: ThreadId; readonly sequence: number }>`
    SELECT thread_id, sequence FROM (
      SELECT thread.thread_id, (
        -- Retention keeps the newest event of every chat, a deleted one's too.
        SELECT event.sequence FROM orchestration_events AS event
          INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE event.application_event_version = 2
          AND event.aggregate_kind = 'thread'
          AND event.stream_id = thread.thread_id
        ORDER BY event.sequence DESC
        LIMIT 1
      ) AS sequence
      FROM orchestration_v2_projection_threads AS thread
      WHERE thread.deleted_at IS NOT NULL
    )
    WHERE sequence > ${input.afterSequence} AND sequence <= ${input.throughSequence}
    ORDER BY sequence DESC
    LIMIT ${DELETED_WHILE_AWAY_MAX}
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) =>
      rows.toReversed().map((row): LiveShellDelta => ({
        kind: "thread.removed",
        sequence: row.sequence,
        location: "active",
        threadId: row.thread_id,
        deleted: true,
      })),
    ),
    // The list matters more than what is left of deleted chats.
    Effect.catch((error) =>
      Effect.logWarning("Could not read which chats were deleted while a client was away.", {
        error,
      }).pipe(Effect.as<ReadonlyArray<LiveShellDelta>>([])),
    ),
  );

/** Converts a committed event into an archive-only delta when it changes archive membership. */
export function archivedShellStreamItemFromThreadShell(input: {
  readonly stored: OrchestrationV2StoredEvent;
  readonly shell: OrchestrationV2ThreadShell | null;
}): Exclude<OrchestrationV2ArchivedShellStreamItem, { readonly kind: "snapshot" }> | null {
  if (input.shell !== null && input.shell.archivedAt !== null) {
    return {
      kind: "thread.updated",
      sequence: input.stored.sequence,
      thread: input.shell,
    };
  }
  if (
    input.stored.event.type === "thread.unarchived" ||
    (input.stored.event.type === "thread.deleted" && input.stored.event.payload.archivedAt !== null)
  ) {
    return {
      kind: "thread.removed",
      sequence: input.stored.sequence,
      threadId: input.stored.event.threadId,
    };
  }
  return null;
}
