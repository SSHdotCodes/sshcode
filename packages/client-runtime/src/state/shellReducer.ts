import {
  OrchestrationV2LiveProgress,
  OrchestrationV2ThreadShell,
  ThreadPullRequestLink,
  type OrchestrationProjectShell,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

const sameThreadShell = Schema.toEquivalence(OrchestrationV2ThreadShell);
const sameLinks = Schema.toEquivalence(Schema.UndefinedOr(Schema.Array(ThreadPullRequestLink)));
const sameLiveProgress = Schema.toEquivalence(Schema.UndefinedOr(OrchestrationV2LiveProgress));

/** Whether two rows' pull request links are equal, including both absent. */
export function sameThreadPullRequests(
  left: OrchestrationV2ThreadShell["pullRequests"],
  right: OrchestrationV2ThreadShell["pullRequests"],
): boolean {
  return left === right || sameLinks(left, right);
}

/**
 * Keep the previous object for each row a full snapshot left unchanged, so the list only
 * re-renders rows that changed. Links are compared apart from the rest of the row because a
 * deferred snapshot arrives without them; such a row keeps its links until they fill in.
 */
export function reuseUnchangedThreadShells(
  previous: OrchestrationV2ShellSnapshot | null,
  next: OrchestrationV2ShellSnapshot,
): OrchestrationV2ShellSnapshot {
  if (previous === null || previous.threads.length === 0) return next;
  const previousById = new Map(previous.threads.map((thread) => [thread.id, thread] as const));
  let reused = 0;
  const threads = next.threads.map((thread) => {
    const prior = previousById.get(thread.id);
    if (prior === undefined) return thread;
    const candidate =
      thread.pullRequests === undefined && prior.pullRequests !== undefined
        ? { ...thread, pullRequests: prior.pullRequests }
        : thread;
    if (!sameThreadShell(prior, candidate)) return thread;
    reused += 1;
    return prior;
  });
  return reused === 0 ? next : { ...next, threads };
}

function upsertById<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  item: T,
): ReadonlyArray<T> {
  const index = items.findIndex((candidate) => candidate.id === item.id);
  if (index === -1) return [...items, item];
  return items.map((candidate, candidateIndex) => (candidateIndex === index ? item : candidate));
}

function retainRepositoryIdentity(
  previous: OrchestrationProjectShell | undefined,
  next: OrchestrationProjectShell,
): OrchestrationProjectShell {
  if (
    next.repositoryIdentity == null &&
    previous?.repositoryIdentity != null &&
    previous.workspaceRoot === next.workspaceRoot
  ) {
    return { ...next, repositoryIdentity: previous.repositoryIdentity };
  }
  return next;
}

export interface OmittedShellDecorationEntry {
  readonly thread: OrchestrationV2ThreadShell;
  readonly sequence: number;
}

export interface OmittedShellDecorations {
  readonly sequence: number;
  readonly entries: ReadonlyMap<ThreadId, OmittedShellDecorationEntry>;
}

const omittedShellDecorationsBySnapshot = new WeakMap<
  OrchestrationV2ShellSnapshot,
  OmittedShellDecorations
>();

/** Enrichment decorations received for threads omitted from a shell snapshot. */
export function omittedShellDecorations(
  snapshot: OrchestrationV2ShellSnapshot | null | undefined,
): OmittedShellDecorations | undefined {
  return snapshot == null ? undefined : omittedShellDecorationsBySnapshot.get(snapshot);
}

/** Monotonic sequence of omitted-thread decorations carried on a shell snapshot. */
export function omittedShellDecorationSequence(
  snapshot: OrchestrationV2ShellSnapshot | null | undefined,
): number {
  return omittedShellDecorations(snapshot)?.sequence ?? 0;
}

/** Preserve omitted-thread decorations across non-authoritative snapshot clones. */
export function carryOmittedShellDecorations(
  from: OrchestrationV2ShellSnapshot,
  to: OrchestrationV2ShellSnapshot,
): OrchestrationV2ShellSnapshot {
  if (from !== to) {
    const carried = omittedShellDecorationsBySnapshot.get(from);
    if (carried !== undefined) {
      omittedShellDecorationsBySnapshot.set(to, carried);
    }
  }
  return to;
}

/** Whether two thread shells carry identical enrichment decoration fields. */
export function sameThreadDecoration(
  left: OrchestrationV2ThreadShell,
  right: OrchestrationV2ThreadShell,
): boolean {
  return (
    left.boxName === right.boxName &&
    left.latestRequest === right.latestRequest &&
    left.boxFace === right.boxFace &&
    sameChatTab(left.chatTab, right.chatTab) &&
    sameComparison(left.comparison, right.comparison) &&
    sameChatControls(left, right) &&
    sameLiveProgress(left.liveProgress, right.liveProgress)
  );
}

/** Apply enrichment decoration fields from `named` onto `thread`, returning `thread` if unchanged. */
export function applyThreadDecoration(
  thread: OrchestrationV2ThreadShell,
  named: OrchestrationV2ThreadShell,
): OrchestrationV2ThreadShell {
  if (sameThreadDecoration(named, thread)) return thread;
  return {
    ...thread,
    boxName: named.boxName,
    latestRequest: named.latestRequest,
    boxFace: named.boxFace,
    chatTab: named.chatTab,
    comparison: named.comparison ?? null,
    // An omitted field is the default, so a later frame can clear a previous value.
    longRunningOverride: named.longRunningOverride ?? null,
    activityDayCount: named.activityDayCount ?? 0,
    activityLastAt: named.activityLastAt ?? null,
    nextScheduledRunAt: named.nextScheduledRunAt ?? null,
    // The app's own monitors start and end without a transcript event.
    ...(sameLongRunningWork(named.longRunningWork, thread.longRunningWork)
      ? {}
      : { longRunningWork: named.longRunningWork }),
    subagentsEnabled: named.subagentsEnabled !== false,
    firstSubagentAsk: named.firstSubagentAsk,
    // Progress reports (token use High) change no transcript; omitted clears it.
    liveProgress: named.liveProgress,
  };
}

function dropOmittedDecorationsForIds(
  previous: OrchestrationV2ShellSnapshot,
  next: OrchestrationV2ShellSnapshot,
  ids: ReadonlySet<ThreadId>,
): OrchestrationV2ShellSnapshot {
  const existing = omittedShellDecorationsBySnapshot.get(previous);
  if (existing === undefined) return next;
  let remaining: Map<ThreadId, OmittedShellDecorationEntry> | undefined;
  for (const id of ids) {
    if (existing.entries.has(id)) {
      remaining ??= new Map(existing.entries);
      remaining.delete(id);
    }
  }
  if (remaining === undefined) {
    omittedShellDecorationsBySnapshot.set(next, existing);
  } else {
    // Keep the monotonic sequence alive for the shell generation even when the last
    // tracked entry is removed, so later patches never restart at sequence 1.
    omittedShellDecorationsBySnapshot.set(next, {
      sequence: existing.sequence,
      entries: remaining,
    });
  }
  return next;
}

export interface MergeShellSnapshotOptions {
  /**
   * Metadata-only enrichment refresh: structure and sequence never change;
   * listed roots accept identity exactly (including null).
   * Omit this options object for authoritative HTTP/initial WebSocket snapshots.
   */
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
}

/**
 * Merge an incoming full shell snapshot into prior client state.
 *
 * Authoritative snapshots (no options) replace structure and sequence even when
 * lower than cache, while retaining a prior non-null identity when the candidate
 * is still unresolved/null for the same root.
 *
 * Enrichment snapshots (options present) only patch repository identity for
 * matching current projects and box fields (`boxName`, `latestRequest`, `boxFace`, `chatTab`,
 * long-running placement, activity, the subagents switch and live progress) for
 * matching current threads. They never replace projects, threads, archives,
 * or sequence, regardless of the incoming snapshot sequence.
 */
export function mergeShellSnapshotProjects(
  previous: OrchestrationV2ShellSnapshot | null | undefined,
  next: OrchestrationV2ShellSnapshot,
  options?: MergeShellSnapshotOptions,
): OrchestrationV2ShellSnapshot {
  if (previous === null || previous === undefined) {
    return next;
  }

  const isEnrichment = options !== undefined;
  const resolvedRootSet = isEnrichment ? new Set(options.resolvedRepositoryIdentityRoots) : null;

  if (isEnrichment) {
    const nextById = new Map(next.projects.map((project) => [project.id, project] as const));
    // Box names from the server's local model ride enrichment frames too: they patch
    // existing shell threads in place and record patches for omitted family threads so
    // mounted thread families update without a redundant RPC.
    const namedById = new Map(next.threads.map((thread) => [thread.id, thread] as const));
    const matchedIds = new Set<ThreadId>();
    const result: OrchestrationV2ShellSnapshot = {
      ...previous,
      threads:
        namedById.size === 0
          ? previous.threads
          : previous.threads.map((thread) => {
              const named = namedById.get(thread.id);
              if (named === undefined) return thread;
              matchedIds.add(thread.id);
              return applyThreadDecoration(thread, named);
            }),
      projects: previous.projects.map((project) => {
        const candidate = nextById.get(project.id);
        if (candidate === undefined || candidate.workspaceRoot !== project.workspaceRoot) {
          return project;
        }
        if (resolvedRootSet?.has(project.workspaceRoot) === true) {
          return { ...project, repositoryIdentity: candidate.repositoryIdentity };
        }
        if (project.repositoryIdentity == null && candidate.repositoryIdentity != null) {
          return { ...project, repositoryIdentity: candidate.repositoryIdentity };
        }
        return project;
      }),
    };
    const priorOmitted = omittedShellDecorationsBySnapshot.get(previous);
    let nextEntries: Map<ThreadId, OmittedShellDecorationEntry> | undefined;
    let nextSequence = priorOmitted?.sequence ?? 0;
    for (const [threadId, named] of namedById) {
      if (matchedIds.has(threadId)) continue;
      const existing = priorOmitted?.entries.get(threadId);
      if (existing !== undefined && sameThreadDecoration(existing.thread, named)) continue;
      nextEntries ??= new Map(priorOmitted?.entries);
      nextSequence += 1;
      nextEntries.set(threadId, { thread: named, sequence: nextSequence });
    }
    if (nextEntries !== undefined) {
      omittedShellDecorationsBySnapshot.set(result, {
        sequence: nextSequence,
        entries: nextEntries,
      });
    } else if (priorOmitted !== undefined) {
      omittedShellDecorationsBySnapshot.set(result, priorOmitted);
    }
    return result;
  }

  const previousById = new Map(previous.projects.map((project) => [project.id, project] as const));
  return {
    ...next,
    projects: next.projects.map((project) => {
      const prior = previousById.get(project.id);
      if (resolvedRootSet?.has(project.workspaceRoot) === true) {
        return project;
      }
      return retainRepositoryIdentity(prior, project);
    }),
  };
}

/** Applies one committed V2 shell delta while preserving active/archive exclusivity. */
export function applyShellStreamEvent(
  snapshot: OrchestrationV2ShellSnapshot,
  event: Exclude<
    OrchestrationV2ShellStreamItem,
    { readonly kind: "snapshot" } | { readonly kind: "synchronized" }
  >,
): OrchestrationV2ShellSnapshot {
  if (event.sequence <= snapshot.snapshotSequence) return snapshot;

  switch (event.kind) {
    case "project.updated": {
      // Enrichment is async. A project mutation can land with null
      // repositoryIdentity while an earlier snapshot already resolved it.
      // Keep the prior identity for the same workspace root so multi-env
      // grouping does not split until a full snapshot refresh arrives.
      const previous = snapshot.projects.find((project) => project.id === event.project.id);
      const project = retainRepositoryIdentity(previous, event.project);
      return carryOmittedShellDecorations(snapshot, {
        ...snapshot,
        projects: upsertById(snapshot.projects, project),
        snapshotSequence: event.sequence,
      });
    }
    case "project.removed":
      return carryOmittedShellDecorations(snapshot, {
        ...snapshot,
        projects: snapshot.projects.filter((project) => project.id !== event.projectId),
        snapshotSequence: event.sequence,
      });
    case "thread.updated": {
      // An unchanged shell keeps its object and the list, so subscribers that
      // compare by reference skip the update. Only the cursor moves.
      const existing =
        event.location === "active"
          ? snapshot.threads.find((thread) => thread.id === event.thread.id)
          : undefined;
      if (existing !== undefined && sameThreadShell(existing, event.thread)) {
        return carryOmittedShellDecorations(snapshot, {
          ...snapshot,
          snapshotSequence: event.sequence,
        });
      }
      const withoutThread = (threads: OrchestrationV2ShellSnapshot["threads"]) =>
        threads.filter((thread) => thread.id !== event.thread.id);
      return dropOmittedDecorationsForIds(
        snapshot,
        {
          ...snapshot,
          threads:
            event.location === "active"
              ? upsertById(snapshot.threads, event.thread)
              : withoutThread(snapshot.threads),
          // The archive has its own bounded query/subscription. Older servers may
          // still send archive-located deltas here; remove them from the normal
          // shell instead of growing its persisted cache again.
          archivedThreads: withoutThread(snapshot.archivedThreads),
          snapshotSequence: event.sequence,
        },
        new Set([event.thread.id]),
      );
    }
    case "thread.removed":
      return dropOmittedDecorationsForIds(
        snapshot,
        {
          ...snapshot,
          threads: snapshot.threads.filter((thread) => thread.id !== event.threadId),
          archivedThreads: snapshot.archivedThreads.filter(
            (thread) => thread.id !== event.threadId,
          ),
          snapshotSequence: event.sequence,
        },
        new Set([event.threadId]),
      );
    default:
      return snapshot;
  }
}

export type ShellStreamEvent = Exclude<
  OrchestrationV2ShellStreamItem,
  { readonly kind: "snapshot" } | { readonly kind: "synchronized" }
>;

/** Fold a replay chunk with one index and array materialization per collection. */
export function applyShellStreamEvents(
  snapshot: OrchestrationV2ShellSnapshot,
  events: ReadonlyArray<ShellStreamEvent>,
): OrchestrationV2ShellSnapshot {
  if (events.length === 1) return applyShellStreamEvent(snapshot, events[0]!);
  let sequence = snapshot.snapshotSequence;
  let projects: Map<OrchestrationProjectShell["id"], OrchestrationProjectShell> | undefined;
  let threads: Map<OrchestrationV2ThreadShell["id"], OrchestrationV2ThreadShell> | undefined;
  let archived: Map<OrchestrationV2ThreadShell["id"], OrchestrationV2ThreadShell> | undefined;
  const activeThreads = () =>
    (threads ??= new Map(snapshot.threads.map((thread) => [thread.id, thread])));
  const archivedThreads = () =>
    (archived ??= new Map(snapshot.archivedThreads.map((thread) => [thread.id, thread])));
  let threadsChanged = false;
  let archivedChanged = false;
  let touchedThreadIds: Set<ThreadId> | undefined;
  for (const event of events) {
    if (event.sequence <= sequence) continue;
    sequence = event.sequence;
    switch (event.kind) {
      case "project.updated": {
        projects ??= new Map(snapshot.projects.map((project) => [project.id, project]));
        projects.set(
          event.project.id,
          retainRepositoryIdentity(projects.get(event.project.id), event.project),
        );
        break;
      }
      case "project.removed":
        projects ??= new Map(snapshot.projects.map((project) => [project.id, project]));
        projects.delete(event.projectId);
        break;
      case "thread.updated": {
        const active = activeThreads();
        const existing = event.location === "active" ? active.get(event.thread.id) : undefined;
        if (existing !== undefined && sameThreadShell(existing, event.thread)) break;
        (touchedThreadIds ??= new Set()).add(event.thread.id);
        if (event.location === "active") {
          active.set(event.thread.id, event.thread);
          threadsChanged = true;
        } else {
          threadsChanged = active.delete(event.thread.id) || threadsChanged;
        }
        archivedChanged = archivedThreads().delete(event.thread.id) || archivedChanged;
        break;
      }
      case "thread.removed":
        (touchedThreadIds ??= new Set()).add(event.threadId);
        threadsChanged = activeThreads().delete(event.threadId) || threadsChanged;
        archivedChanged = archivedThreads().delete(event.threadId) || archivedChanged;
        break;
    }
  }
  if (sequence === snapshot.snapshotSequence) return snapshot;
  const next: OrchestrationV2ShellSnapshot = {
    ...snapshot,
    snapshotSequence: sequence,
    projects: projects === undefined ? snapshot.projects : [...projects.values()],
    threads: threadsChanged ? [...threads!.values()] : snapshot.threads,
    archivedThreads: archivedChanged ? [...archived!.values()] : snapshot.archivedThreads,
  };
  return touchedThreadIds === undefined
    ? carryOmittedShellDecorations(snapshot, next)
    : dropOmittedDecorationsForIds(snapshot, next, touchedThreadIds);
}

function sameInstant(
  left: DateTime.Utc | null | undefined,
  right: DateTime.Utc | null | undefined,
): boolean {
  if (left == null || right == null) return (left ?? null) === (right ?? null);
  return DateTime.formatIso(left) === DateTime.formatIso(right);
}

function sameLongRunningWork(
  left: OrchestrationV2ThreadShell["longRunningWork"],
  right: OrchestrationV2ThreadShell["longRunningWork"],
): boolean {
  return (
    (left?.monitorCount ?? 0) === (right?.monitorCount ?? 0) &&
    (left?.backgroundTaskCount ?? 0) === (right?.backgroundTaskCount ?? 0) &&
    (left?.runningSubagentCount ?? 0) === (right?.runningSubagentCount ?? 0)
  );
}

function sameChatControls(
  named: OrchestrationV2ThreadShell,
  thread: OrchestrationV2ThreadShell,
): boolean {
  return (
    (named.longRunningOverride ?? null) === (thread.longRunningOverride ?? null) &&
    (named.activityDayCount ?? 0) === (thread.activityDayCount ?? 0) &&
    sameInstant(named.activityLastAt, thread.activityLastAt) &&
    (named.nextScheduledRunAt ?? null) === (thread.nextScheduledRunAt ?? null) &&
    sameLongRunningWork(named.longRunningWork, thread.longRunningWork) &&
    (named.subagentsEnabled !== false) === (thread.subagentsEnabled !== false) &&
    named.firstSubagentAsk === thread.firstSubagentAsk
  );
}

function sameChatTab(
  left: OrchestrationV2ThreadShell["chatTab"],
  right: OrchestrationV2ThreadShell["chatTab"],
): boolean {
  return (
    left === right ||
    (left != null &&
      right != null &&
      left.name === right.name &&
      left.position === right.position &&
      left.manual === right.manual)
  );
}

function sameComparison(
  left: OrchestrationV2ThreadShell["comparison"],
  right: OrchestrationV2ThreadShell["comparison"],
): boolean {
  if (left == null || right == null) return left == null && right == null;
  return (
    left === right ||
    (left.id === right.id &&
      left.title === right.title &&
      left.threadIds.length === right.threadIds.length &&
      left.threadIds.every((id, index) => id === right.threadIds[index]))
  );
}
