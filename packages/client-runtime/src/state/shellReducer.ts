import type {
  OrchestrationProjectShell,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return Number.isNaN(left) && Number.isNaN(right);
  }
  if (DateTime.isDateTime(left)) {
    return (
      DateTime.isDateTime(right) && DateTime.toEpochMillis(left) === DateTime.toEpochMillis(right)
    );
  }
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) {
      if (!sameValue(left[index], right[index])) return false;
    }
    return true;
  }
  if (Array.isArray(right) || DateTime.isDateTime(right)) return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  let leftKeys = 0;
  for (const key in leftRecord) {
    const leftVal = leftRecord[key];
    if (leftVal === undefined) continue;
    leftKeys++;
    if (!sameValue(leftVal, rightRecord[key])) return false;
  }
  let rightKeys = 0;
  for (const key in rightRecord) {
    if (rightRecord[key] !== undefined) rightKeys++;
  }
  return leftKeys === rightKeys;
}

const sameThreadShell = (
  left: OrchestrationV2ThreadShell,
  right: OrchestrationV2ThreadShell,
): boolean => sameValue(left, right);

/**
 * The next row, with each list and object that did not change kept from the row before. The server
 * sends a working chat's whole row several times a second, and every part of it arrives as a new
 * object that would redraw what shows it.
 */
function keepUnchangedValues(
  previous: OrchestrationV2ThreadShell,
  next: OrchestrationV2ThreadShell,
): OrchestrationV2ThreadShell {
  const before = previous as unknown as Record<string, unknown>;
  let kept: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(next)) {
    if (typeof value !== "object" || value === null || before[key] === value) continue;
    if (sameValue(before[key], value)) (kept ??= {})[key] = before[key];
  }
  return kept === undefined ? next : { ...next, ...kept };
}

/** Whether two rows' pull request links are equal, including both absent. */
export function sameThreadPullRequests(
  left: OrchestrationV2ThreadShell["pullRequests"],
  right: OrchestrationV2ThreadShell["pullRequests"],
): boolean {
  return sameValue(left, right);
}

/** Opaque identity token per thread array, so delta metadata never retains prior arrays. */
const threadArrayTokens = new WeakMap<ReadonlyArray<OrchestrationV2ThreadShell>, object>();

export function threadArrayToken(threads: ReadonlyArray<OrchestrationV2ThreadShell>): object {
  let token = threadArrayTokens.get(threads);
  if (token === undefined) {
    token = {};
    threadArrayTokens.set(threads, token);
  }
  return token;
}

export interface ShellThreadReplacement {
  readonly index: number;
  readonly previous: OrchestrationV2ThreadShell;
  readonly next: OrchestrationV2ThreadShell;
}

/** In-place replacement delta between two same-length, same-ID-order thread arrays. */
export interface ShellThreadsDelta {
  readonly previousToken: object;
  readonly replacements: ReadonlyArray<ShellThreadReplacement>;
}

const shellThreadsDeltas = new WeakMap<
  ReadonlyArray<OrchestrationV2ThreadShell>,
  ShellThreadsDelta
>();

export function shellThreadsDelta(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): ShellThreadsDelta | undefined {
  return shellThreadsDeltas.get(threads);
}

export function attachShellThreadsDelta(
  previous: ReadonlyArray<OrchestrationV2ThreadShell>,
  next: ReadonlyArray<OrchestrationV2ThreadShell>,
  replacements: ReadonlyArray<ShellThreadReplacement>,
): void {
  if (replacements.length === 0) return;
  // Replacement keeps every id in place, including for local previews.
  const indexMap = threadArrayIndices.get(previous);
  if (indexMap !== undefined) threadArrayIndices.set(next, indexMap);
  shellThreadsDeltas.set(next, {
    previousToken: threadArrayToken(previous),
    replacements,
  });
}

const threadArrayIndices = new WeakMap<
  ReadonlyArray<OrchestrationV2ThreadShell>,
  ReadonlyMap<ThreadId, number>
>();

/** Cached id -> last-index map for a thread array; reused across in-place updates. */
export function threadArrayIndexMap(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyMap<ThreadId, number> {
  let map = threadArrayIndices.get(threads);
  if (map === undefined) {
    const built = new Map<ThreadId, number>();
    for (let index = 0; index < threads.length; index++) {
      built.set(threads[index]!.id, index);
    }
    threadArrayIndices.set(threads, (map = built));
  }
  return map;
}

/**
 * The shell's rows followed by family rows it does not have. When only shell rows changed since
 * `previous`, the new list says which, so lists derived from it change just those rows too.
 */
export function withFamilyThreads(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  extras: ReadonlyArray<OrchestrationV2ThreadShell>,
  previous: {
    readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly extras: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly merged: ReadonlyArray<OrchestrationV2ThreadShell>;
  } | null,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  if (previous !== null && previous.extras === extras && previous.threads === threads) {
    return previous.merged;
  }
  const merged = [...threads, ...extras];
  if (previous === null || previous.extras !== extras) return merged;
  const delta = shellThreadsDelta(threads);
  if (delta === undefined || delta.previousToken !== threadArrayToken(previous.threads)) {
    return merged;
  }
  attachShellThreadsDelta(previous.merged, merged, delta.replacements);
  return merged;
}

function replaceThreadAt(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  index: number,
  thread: OrchestrationV2ThreadShell,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  const previous = threads[index]!;
  const row = keepUnchangedValues(previous, thread);
  const next = threads.slice();
  next[index] = row;
  attachShellThreadsDelta(threads, next, [{ index, previous, next: row }]);
  return next;
}

function withoutThreadById(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  threadId: ThreadId,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  if (threads.length === 0) return threads;
  const indexMap = threadArrayIndices.get(threads);
  if (indexMap !== undefined && !indexMap.has(threadId)) return threads;
  let found = false;
  for (let index = 0; index < threads.length; index++) {
    if (threads[index]!.id === threadId) {
      found = true;
      break;
    }
  }
  if (!found) return threads;
  return threads.filter((thread) => thread.id !== threadId);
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
  const previousIndices = threadArrayIndexMap(previous.threads);
  let reused = 0;
  const threads = next.threads.map((thread) => {
    const priorIndex = previousIndices.get(thread.id);
    if (priorIndex === undefined) return thread;
    const prior = previous.threads[priorIndex]!;
    const candidate =
      thread.pullRequests === undefined && prior.pullRequests !== undefined
        ? { ...thread, pullRequests: prior.pullRequests }
        : thread;
    const same = sameThreadShell(prior, candidate);
    if (same || candidate !== thread) reused += 1;
    return same ? prior : candidate;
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
  return keepUnchangedProject(
    previous,
    next.repositoryIdentity == null &&
      previous?.repositoryIdentity != null &&
      previous.workspaceRoot === next.workspaceRoot
      ? { ...next, repositoryIdentity: previous.repositoryIdentity }
      : next,
  );
}

/** Every chat row holds its project, so an equal copy of one must not take its place. */
function keepUnchangedProject(
  previous: OrchestrationProjectShell | undefined,
  next: OrchestrationProjectShell,
): OrchestrationProjectShell {
  return previous !== undefined && sameValue(previous, next) ? previous : next;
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

const isAppMonitor = (task: OrchestrationV2PendingBackgroundTask) =>
  task.kind === "monitor" && task.taskId.startsWith("app-monitor:");

function sameAppMonitors(left: OrchestrationV2ThreadShell, right: OrchestrationV2ThreadShell) {
  const a = left.pendingBackgroundTasks;
  const b = right.pendingBackgroundTasks;
  return (
    a === b ||
    (!a?.length && !b?.length) ||
    sameValue(a?.filter(isAppMonitor) ?? [], b?.filter(isAppMonitor) ?? [])
  );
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
    sameAppMonitors(left, right) &&
    sameValue(left.liveProgress, right.liveProgress)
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
    // A manual stop sends no new message. Refresh the roster too, leaving provider
    // work to the ordered transcript events even if this frame is older.
    ...(sameAppMonitors(thread, named)
      ? {}
      : {
          pendingBackgroundTasks: [
            ...(thread.pendingBackgroundTasks ?? []).filter((task) => !isAppMonitor(task)),
            ...(named.pendingBackgroundTasks ?? []).filter(isAppMonitor),
          ],
        }),
    subagentsEnabled: named.subagentsEnabled !== false,
    firstSubagentAsk: named.firstSubagentAsk,
    // Progress reports (token use High) change no transcript; omitted clears it.
    liveProgress: named.liveProgress,
  };
}

function dropOmittedDecorationForId(
  previous: OrchestrationV2ShellSnapshot,
  next: OrchestrationV2ShellSnapshot,
  id: ThreadId,
): OrchestrationV2ShellSnapshot {
  const existing = omittedShellDecorationsBySnapshot.get(previous);
  if (existing === undefined) return next;
  if (!existing.entries.has(id)) {
    omittedShellDecorationsBySnapshot.set(next, existing);
    return next;
  }
  const remaining = new Map(existing.entries);
  remaining.delete(id);
  omittedShellDecorationsBySnapshot.set(next, {
    sequence: existing.sequence,
    entries: remaining,
  });
  return next;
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
    let threads: ReadonlyArray<OrchestrationV2ThreadShell> = previous.threads;
    if (namedById.size > 0) {
      let nextThreads: OrchestrationV2ThreadShell[] | undefined;
      let replacements: ShellThreadReplacement[] | undefined;
      for (let index = 0; index < previous.threads.length; index++) {
        const thread = previous.threads[index]!;
        const named = namedById.get(thread.id);
        if (named === undefined) continue;
        matchedIds.add(thread.id);
        const decorated = applyThreadDecoration(thread, named);
        if (decorated === thread) continue;
        nextThreads ??= previous.threads.slice();
        nextThreads[index] = decorated;
        (replacements ??= []).push({ index, previous: thread, next: decorated });
      }
      if (nextThreads !== undefined && replacements !== undefined) {
        attachShellThreadsDelta(previous.threads, nextThreads, replacements);
        threads = nextThreads;
      }
    }
    const projects = previous.projects.map((project) => {
      const candidate = nextById.get(project.id);
      if (candidate === undefined || candidate.workspaceRoot !== project.workspaceRoot) {
        return project;
      }
      if (resolvedRootSet?.has(project.workspaceRoot) === true) {
        return keepUnchangedProject(project, {
          ...project,
          repositoryIdentity: candidate.repositoryIdentity,
        });
      }
      if (project.repositoryIdentity == null && candidate.repositoryIdentity != null) {
        return { ...project, repositoryIdentity: candidate.repositoryIdentity };
      }
      return project;
    });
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
    // A repository check on reconnect often repeats what the phone already has.
    // A new projects array would rebuild every chat, even for a check with no changes.
    const sameProjects = projects.every((project, index) => project === previous.projects[index]);
    if (sameProjects && threads === previous.threads && nextEntries === undefined) return previous;
    const result = { ...previous, threads, projects: sameProjects ? previous.projects : projects };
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
      const indexMap = threadArrayIndexMap(snapshot.threads);
      const existingIndex = event.location === "active" ? indexMap.get(event.thread.id) : undefined;
      const existing = existingIndex === undefined ? undefined : snapshot.threads[existingIndex];
      if (existing !== undefined && sameThreadShell(existing, event.thread)) {
        return carryOmittedShellDecorations(snapshot, {
          ...snapshot,
          snapshotSequence: event.sequence,
        });
      }
      const nextThreads =
        event.location === "active"
          ? existingIndex !== undefined
            ? replaceThreadAt(snapshot.threads, existingIndex, event.thread)
            : [...snapshot.threads, event.thread]
          : withoutThreadById(snapshot.threads, event.thread.id);
      const nextArchived = withoutThreadById(snapshot.archivedThreads, event.thread.id);
      return dropOmittedDecorationForId(
        snapshot,
        {
          ...snapshot,
          threads: nextThreads,
          // The archive has its own bounded query/subscription. Older servers may
          // still send archive-located deltas here; remove them from the normal
          // shell instead of growing its persisted cache again.
          archivedThreads: nextArchived,
          snapshotSequence: event.sequence,
        },
        event.thread.id,
      );
    }
    case "thread.removed":
      return dropOmittedDecorationForId(
        snapshot,
        {
          ...snapshot,
          threads: withoutThreadById(snapshot.threads, event.threadId),
          archivedThreads: withoutThreadById(snapshot.archivedThreads, event.threadId),
          snapshotSequence: event.sequence,
        },
        event.threadId,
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
  if (events.length === 0) return snapshot;
  if (events.length === 1) return applyShellStreamEvent(snapshot, events[0]!);

  // Fast path for pure in-place updates (the common live batch when multiple chats work at once):
  // avoids building a full 1,800-entry Map and preserves delta metadata for O(K) downstream atoms.
  const indexMap = threadArrayIndexMap(snapshot.threads);
  let fastSequence = snapshot.snapshotSequence;
  let canFastPath = true;
  let hasProjectMutation = false;
  for (const event of events) {
    if (event.sequence <= fastSequence) continue;
    fastSequence = event.sequence;
    if (event.kind === "thread.updated") {
      if (event.location !== "active" || !indexMap.has(event.thread.id)) {
        canFastPath = false;
        break;
      }
    } else if (event.kind === "thread.removed") {
      canFastPath = false;
      break;
    } else {
      hasProjectMutation = true;
    }
  }
  if (fastSequence === snapshot.snapshotSequence) return snapshot;

  if (canFastPath && !hasProjectMutation) {
    let nextThreads: OrchestrationV2ThreadShell[] | undefined;
    let nextArchived = snapshot.archivedThreads;
    let touchedThreadIds: Set<ThreadId> | undefined;
    let replacedByIndex: Map<number, ShellThreadReplacement> | undefined;
    const hasOmitted = omittedShellDecorationsBySnapshot.has(snapshot);
    let seq = snapshot.snapshotSequence;
    for (const event of events) {
      if (event.sequence <= seq) continue;
      seq = event.sequence;
      if (event.kind !== "thread.updated") continue;
      const index = indexMap.get(event.thread.id)!;
      const current = (nextThreads ?? snapshot.threads)[index]!;
      if (sameThreadShell(current, event.thread)) continue;
      if (hasOmitted) (touchedThreadIds ??= new Set()).add(event.thread.id);
      nextThreads ??= snapshot.threads.slice();
      const original = snapshot.threads[index]!;
      const row = keepUnchangedValues(current, event.thread);
      nextThreads[index] = row;
      (replacedByIndex ??= new Map()).set(index, { index, previous: original, next: row });
      if (nextArchived.length > 0) {
        nextArchived = withoutThreadById(nextArchived, event.thread.id);
      }
    }
    if (nextThreads !== undefined && replacedByIndex !== undefined) {
      attachShellThreadsDelta(snapshot.threads, nextThreads, [...replacedByIndex.values()]);
    }
    const next: OrchestrationV2ShellSnapshot = {
      ...snapshot,
      snapshotSequence: seq,
      threads: nextThreads ?? snapshot.threads,
      archivedThreads: nextArchived,
    };
    return touchedThreadIds === undefined
      ? carryOmittedShellDecorations(snapshot, next)
      : dropOmittedDecorationsForIds(snapshot, next, touchedThreadIds);
  }

  let sequence = snapshot.snapshotSequence;
  let projects: Map<OrchestrationProjectShell["id"], OrchestrationProjectShell> | undefined;
  let threads: Map<OrchestrationV2ThreadShell["id"], OrchestrationV2ThreadShell> | undefined;
  let archived: Map<OrchestrationV2ThreadShell["id"], OrchestrationV2ThreadShell> | undefined;
  const activeThreads = () => {
    if (threads === undefined) {
      threads = new Map();
      for (let i = 0; i < snapshot.threads.length; i++) {
        const thread = snapshot.threads[i]!;
        threads.set(thread.id, thread);
      }
    }
    return threads;
  };
  const archivedThreads = () => {
    if (archived === undefined) {
      archived = new Map();
      for (let i = 0; i < snapshot.archivedThreads.length; i++) {
        const thread = snapshot.archivedThreads[i]!;
        archived.set(thread.id, thread);
      }
    }
    return archived;
  };
  let threadsChanged = false;
  let archivedChanged = false;
  let touchedThreadIds: Set<ThreadId> | undefined;
  const hasOmitted = omittedShellDecorationsBySnapshot.has(snapshot);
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
        if (hasOmitted) (touchedThreadIds ??= new Set()).add(event.thread.id);
        if (event.location === "active") {
          active.set(event.thread.id, event.thread);
          threadsChanged = true;
        } else {
          threadsChanged = active.delete(event.thread.id) || threadsChanged;
        }
        if (snapshot.archivedThreads.length > 0 || archived !== undefined) {
          archivedChanged = archivedThreads().delete(event.thread.id) || archivedChanged;
        }
        break;
      }
      case "thread.removed":
        if (hasOmitted) (touchedThreadIds ??= new Set()).add(event.threadId);
        threadsChanged = activeThreads().delete(event.threadId) || threadsChanged;
        if (snapshot.archivedThreads.length > 0 || archived !== undefined) {
          archivedChanged = archivedThreads().delete(event.threadId) || archivedChanged;
        }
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
  return DateTime.toEpochMillis(left) === DateTime.toEpochMillis(right);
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
