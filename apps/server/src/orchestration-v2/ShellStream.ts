import { delegatedTaskHandle } from "@t3tools/shared/delegatedTaskHandle";
import type {
  ApplicationStoredEvent,
  OrchestrationProjectShell,
  OrchestrationV2ArchivedShellStreamItem,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2StoredEvent,
  ThreadId,
} from "@t3tools/contracts";
import {
  isLiveSubagentShell,
  isProviderNativeSubagentThread,
  OrchestrationProjectShell as ProjectShellSchema,
  OrchestrationV2ThreadShell as ThreadShellSchema,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous SHA-256 digest of resolved project identities.
import * as NodeCrypto from "node:crypto";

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
        parents.has(thread.id) ||
        namedInWait(thread),
    );
  }

  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const kept = new Set<ThreadId>();
  for (const thread of threads) {
    // User-model history, unread markers, Discord attention and PR links are read
    // across families. Keep the rows that can affect those surfaces at connect.
    if (
      thread.lineage.relationshipToParent === "subagent" &&
      !isLiveSubagentShell(thread) &&
      !namedInWait(thread) &&
      thread.createdBy !== "user" &&
      thread.lastVisitedAt == null &&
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
    const read = yield* input.sql
      .withTransaction(
        Effect.all({
          decodeThreads: input.readThreads,
          projects: input.listProjects,
          snapshotSequence: input.latestSequence,
        }),
      )
      .pipe(NodeSqliteClient.readOnly);
    return {
      projects: read.projects,
      threads: yield* read.decodeThreads,
      snapshotSequence: read.snapshotSequence,
    };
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

/** Keep only the newest shell-relevant event per project/thread aggregate. */
export function coalesceShellApplicationEvents<A extends ShellApplicationEvent>(
  events: ReadonlyArray<A>,
): ReadonlyArray<A> {
  const latestByAggregate = new Map<string, A>();
  for (const stored of events) {
    const key =
      "aggregateKind" in stored
        ? `project:${stored.aggregateId}`
        : `thread:${stored.event.threadId}`;
    latestByAggregate.set(key, stored);
  }
  return Array.from(latestByAggregate.values()).sort(
    (left, right) => left.sequence - right.sequence,
  );
}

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
  return Stream.concat(input.initial, Stream.merge(input.tail, input.enrichment));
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

const sameThreadShell = Schema.toEquivalence(ThreadShellSchema);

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
): Stream.Stream<A, E, R> {
  return Stream.suspend(() => {
    const lastSent = new Map<
      OrchestrationV2ThreadShell["id"],
      { readonly thread: OrchestrationV2ThreadShell; readonly sentAt: number }
    >();
    return stream.pipe(
      Stream.filterEffect((item) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          if (item.kind === "thread.removed") {
            lastSent.delete(item.threadId);
            return true;
          }
          if (item.kind !== "thread.updated") return true;
          const previous = lastSent.get(item.thread.id);
          if (
            previous !== undefined &&
            now - previous.sentAt < UNCHANGED_THREAD_SHELL_RESEND_MS &&
            sameThreadShell(
              { ...item.thread, updatedAt: previous.thread.updatedAt },
              previous.thread,
            )
          ) {
            return false;
          }
          lastSent.set(item.thread.id, { thread: item.thread, sentAt: now });
          return true;
        }),
      ),
    );
  });
}

/** Keep only the newest stored event per thread within a coalescing window. */
export function coalesceStoredThreadEvents(
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
): ReadonlyArray<OrchestrationV2StoredEvent> {
  const latestByThreadId = new Map<string, OrchestrationV2StoredEvent>();
  for (const stored of events) {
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
}): Exclude<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }> {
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
  };
}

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
