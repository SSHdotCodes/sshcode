import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadProjection,
  ProjectId,
  ScopedProjectRef,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import {
  isHelperThreadId,
  isLiveSubagentShell,
  isModelManagerThreadId,
  isProviderNativeSubagentThread,
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
} from "@t3tools/contracts";
import { nativeSubagentActivity } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { isPersonMessage } from "@t3tools/shared/teamBoardNote";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";

import type { EnvironmentThreadShell, PendingSubagentRequest } from "./models.ts";
import {
  deriveLatestThreadRun,
  deriveThreadPendingBackgroundTasks,
  deriveThreadRuntime,
} from "./threadExecution.ts";
import { presentThreadShell } from "./models.ts";
import { threadLinksOf } from "../threadLinks.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import {
  arrayElementsEqual,
  parseProjectRefCollectionKey,
  parseThreadKey,
  projectRefCollectionKey,
  threadKey,
  threadRefsEqual,
} from "./entities.ts";
import {
  attachShellThreadsDelta,
  shellThreadsDelta,
  threadArrayIndexMap,
  threadArrayToken,
  type ShellThreadReplacement,
} from "./shellReducer.ts";

/**
 * Immutable ReadonlyMap view over an immutable thread array and its cached id -> index map.
 * Avoids rebuilding a 1,800-entry Map on every single-thread shell update.
 */
class ThreadArrayIndexMap implements ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> {
  readonly #threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly #positions: ReadonlyMap<ThreadId, number>;

  constructor(
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
    positions: ReadonlyMap<ThreadId, number>,
  ) {
    this.#threads = threads;
    this.#positions = positions;
  }

  get size(): number {
    return this.#positions.size;
  }

  has(key: ThreadId): boolean {
    return this.#positions.has(key);
  }

  get(key: ThreadId): OrchestrationV2ThreadShell | undefined {
    const index = this.#positions.get(key);
    return index === undefined ? undefined : this.#threads[index];
  }

  forEach(
    callbackfn: (
      value: OrchestrationV2ThreadShell,
      key: ThreadId,
      map: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
    ) => void,
    thisArg?: unknown,
  ): void {
    for (const [id, index] of this.#positions) {
      callbackfn.call(thisArg, this.#threads[index]!, id, this);
    }
  }

  keys(): MapIterator<ThreadId> {
    return this.#positions.keys();
  }

  *values(): MapIterator<OrchestrationV2ThreadShell> {
    for (const index of this.#positions.values()) {
      yield this.#threads[index]!;
    }
  }

  *entries(): MapIterator<[ThreadId, OrchestrationV2ThreadShell]> {
    for (const [id, index] of this.#positions) {
      yield [id, this.#threads[index]!];
    }
  }

  [Symbol.iterator](): MapIterator<[ThreadId, OrchestrationV2ThreadShell]> {
    return this.entries();
  }
}

const EMPTY_THREADS: ReadonlyArray<OrchestrationV2ThreadShell> = Object.freeze([]);
const EMPTY_SCOPED_THREAD_REFS: ReadonlyArray<ScopedThreadRef> = Object.freeze([]);
const EMPTY_THREAD_INDEX: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> = new Map();
const EMPTY_SUBAGENT_REQUESTS: ReadonlyMap<ThreadId, PendingSubagentRequest> = new Map();
const EMPTY_THREAD_REFS_BY_PROJECT: ReadonlyMap<
  ProjectId,
  ReadonlyArray<ScopedThreadRef>
> = new Map();

// An async question outlives the subagent's run, but once that run ends the
// parent is no longer waiting on the answer, so it stops counting as input.
// The activity run stays set when a follow-up is queued behind a blocked run;
// older servers omit it, so fall back to the latest run's status.
const isChildRunLive = (
  thread: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">,
) =>
  thread.activityRunStatus !== undefined
    ? thread.activityRunStatus !== null
    : thread.status === "preparing" ||
      thread.status === "starting" ||
      thread.status === "running" ||
      thread.status === "waiting";

/**
 * Who a subagent's live run waits on, for every place that says so. An approval or
 * a key is the user's to give. A delegated subagent's question (forked from a
 * workflow node, or running on another computer) goes to its lead, which answers
 * it or asks the user itself. Provider-native subagents ask on their parent.
 */
export function subagentWaitsOn(
  thread: OrchestrationV2ThreadShell,
): PendingSubagentRequest | "lead" | null {
  const request = thread.pendingRuntimeRequest;
  if (
    request == null ||
    request.kind === "auth_refresh" ||
    thread.lineage.relationshipToParent !== "subagent" ||
    isProviderNativeSubagentThread(thread) ||
    !isChildRunLive(thread)
  ) {
    return null;
  }
  if (request.kind !== "user_input") return "approval";
  const delegated =
    thread.forkedFrom?.type === "node" || thread.lineage.parentEnvironmentId !== undefined;
  return delegated && !request.id.startsWith(SECRET_REQUEST_TURN_ITEM_ID_PREFIX)
    ? "lead"
    : "user_input";
}

function subagentRequest(thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null {
  const waitsOn = subagentWaitsOn(thread);
  return waitsOn === "lead" ? null : waitsOn;
}

const MODEL_MANAGER_BUSY_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/** A subagent that waits on the user, below a chat on another computer. */
interface AwaySubagentRequest {
  readonly lead: ScopedThreadRef;
  readonly asker: OrchestrationV2ThreadShell;
  readonly request: PendingSubagentRequest;
}

/** What waits on the user on other computers, by the chat of this one it is below. */
interface AwaySubagentRequests {
  readonly requests: Map<ThreadId, PendingSubagentRequest>;
  readonly askers: Map<ThreadId, ReadonlyArray<EnvironmentThreadShell>>;
}

const NO_AWAY_REQUESTS: ReadonlyMap<EnvironmentId, AwaySubagentRequests> = new Map();

const sameRequests = (
  left: ReadonlyMap<ThreadId, PendingSubagentRequest>,
  right: ReadonlyMap<ThreadId, PendingSubagentRequest>,
) =>
  left.size === right.size &&
  [...left].every(([threadId, request]) => right.get(threadId) === request);

/**
 * Threads above a subagent that waits on the user, by what it waits on. Every
 * thread up to the visible one carries it, because subagent rows are hidden.
 * An approval outranks a question. A lead on another computer is in none of these
 * threads, so what reaches it goes to `away`.
 */
export function pendingSubagentRequestsByThread(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  away?: AwaySubagentRequest[],
): ReadonlyMap<ThreadId, PendingSubagentRequest> {
  const requests = new Map<ThreadId, PendingSubagentRequest>();
  let positions: ReadonlyMap<ThreadId, number> | undefined;
  for (const child of threads) {
    const request = subagentRequest(child);
    if (request === null) continue;
    positions ??= threadArrayIndexMap(threads);
    const seen = new Set<ThreadId>([child.id]);
    let current: OrchestrationV2ThreadShell | undefined = child;
    while (current?.lineage.relationshipToParent === "subagent") {
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      const environmentId: EnvironmentId | undefined = current.lineage.parentEnvironmentId;
      if (parentId !== null && environmentId !== undefined) {
        away?.push({ lead: { environmentId, threadId: parentId }, asker: child, request });
        break;
      }
      if (parentId === null || seen.has(parentId)) break;
      seen.add(parentId);
      if (requests.get(parentId) !== "approval") requests.set(parentId, request);
      const parentIndex = positions.get(parentId);
      current = parentIndex === undefined ? undefined : threads[parentIndex];
    }
  }
  return requests.size === 0 ? EMPTY_SUBAGENT_REQUESTS : requests;
}

function sameSubagentLineage(
  left: OrchestrationV2ThreadShell,
  right: OrchestrationV2ThreadShell,
): boolean {
  return (
    left.lineage.relationshipToParent === right.lineage.relationshipToParent &&
    left.lineage.parentThreadId === right.lineage.parentThreadId &&
    left.lineage.parentEnvironmentId === right.lineage.parentEnvironmentId
  );
}

/** Banner title for the subagents `childThreadInputsAtom` lists. */
export function childThreadInputsTitle(
  children: ReadonlyArray<Pick<EnvironmentThreadShell, "hasPendingApprovals">>,
): string {
  const approvals = children.filter((child) => child.hasPendingApprovals).length;
  const need = approvals === 0 ? "input" : approvals === children.length ? "approval" : "you";
  return children.length === 1
    ? `Subagent needs ${need}`
    : `${children.length} subagents need ${need}`;
}

const NO_PROJECT_IDS: ReadonlySet<string> = new Set();

/** One subagent to step to from another one's chat. */
export interface WorkingSubagent extends ScopedThreadRef {
  readonly title: string;
  readonly createdAtMs: number;
}

const inStartOrder = (left: WorkingSubagent, right: WorkingSubagent) =>
  left.createdAtMs - right.createdAtMs || left.threadId.localeCompare(right.threadId);

/**
 * Where an open subagent stands among those of its lead that still work, and the ones beside it.
 * It keeps its place once it is done. After the last one comes the first again.
 */
export function subagentSteps(
  working: ReadonlyArray<WorkingSubagent>,
  open: WorkingSubagent,
): {
  readonly position: number;
  readonly count: number;
  readonly previous: WorkingSubagent;
  readonly next: WorkingSubagent;
} | null {
  const others = working.filter(
    (row) => row.threadId !== open.threadId || row.environmentId !== open.environmentId,
  );
  if (others.length === 0) return null;
  const before = others.filter((row) => inStartOrder(row, open) < 0).length;
  return {
    position: before + 1,
    count: others.length + 1,
    previous: others.at(before - 1)!,
    next: others[before] ?? others[0]!,
  };
}

export function createEnvironmentThreadShellAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  /**
   * Threads that keep their point reads but stay out of every chat list, such as bot home
   * chats, which show only in the Bots area. Keep the set's identity while its ids are the same.
   */
  readonly hiddenThreadIdsAtom?: (environmentId: EnvironmentId) => Atom.Atom<ReadonlySet<string>>;
}) {
  // Point reads and aggregate lists share values without keeping an atom alive
  // for every listed thread. Replaced source objects can be collected.
  const scopedThreads = new WeakMap<
    OrchestrationV2ThreadShell,
    Map<string, EnvironmentThreadShell>
  >();
  const scopedThread = (
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    subagentRequests: ReadonlyMap<ThreadId, PendingSubagentRequest>,
  ) => {
    let byEnvironment = scopedThreads.get(thread);
    if (byEnvironment === undefined) {
      byEnvironment = new Map();
      scopedThreads.set(thread, byEnvironment);
    }
    const request = subagentRequests.get(thread.id) ?? null;
    const key = request === null ? environmentId : `${environmentId}:${request}`;
    let value = byEnvironment.get(key);
    if (value === undefined) {
      value = presentThreadShell(environmentId, thread, request);
      byEnvironment.set(key, value);
    }
    return value;
  };

  const rawThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(input.snapshotAtom(environmentId))?.threads ?? EMPTY_THREADS),
  );

  // Helpers keep their live shell for point reads, but never enter chat lists.
  const environmentThreadsAtom = Atom.family((environmentId: EnvironmentId) => {
    let lastRawToken: object | undefined;
    let lastHadHelpers = false;
    let lastOutput: ReadonlyArray<OrchestrationV2ThreadShell> = EMPTY_THREADS;
    let rawToOutputIndex: Map<number, number> | undefined;
    return Atom.make((get): ReadonlyArray<OrchestrationV2ThreadShell> => {
      const threads = get(rawThreadsAtom(environmentId));
      const delta = shellThreadsDelta(threads);
      if (delta !== undefined && delta.previousToken === lastRawToken) {
        // In-place replacement preserves every thread's id, so helper membership cannot change.
        if (!lastHadHelpers) {
          lastRawToken = threadArrayToken(threads);
          lastOutput = threads;
          return threads;
        }
        let nextOutput: OrchestrationV2ThreadShell[] | undefined;
        let outReplacements: ShellThreadReplacement[] | undefined;
        for (const r of delta.replacements) {
          const outIdx = rawToOutputIndex?.get(r.index);
          if (outIdx === undefined) continue;
          nextOutput ??= lastOutput.slice();
          nextOutput[outIdx] = r.next;
          (outReplacements ??= []).push({ index: outIdx, previous: r.previous, next: r.next });
        }
        lastRawToken = threadArrayToken(threads);
        if (nextOutput !== undefined && outReplacements !== undefined) {
          attachShellThreadsDelta(lastOutput, nextOutput, outReplacements);
          lastOutput = nextOutput;
        }
        return lastOutput;
      }
      let hasHelpers = false;
      for (let i = 0; i < threads.length; i++) {
        if (isHelperThreadId(threads[i]!.id)) {
          hasHelpers = true;
          break;
        }
      }
      lastRawToken = threadArrayToken(threads);
      lastHadHelpers = hasHelpers;
      if (!hasHelpers) {
        rawToOutputIndex = undefined;
        lastOutput = threads;
        return threads;
      }
      const filtered: OrchestrationV2ThreadShell[] = [];
      const mapping = new Map<number, number>();
      for (let i = 0; i < threads.length; i++) {
        const thread = threads[i]!;
        if (!isHelperThreadId(thread.id)) {
          mapping.set(i, filtered.length);
          filtered.push(thread);
        }
      }
      rawToOutputIndex = mapping;
      lastOutput = filtered;
      return filtered;
    }).pipe(Atom.withLabel(`environment-threads:${environmentId}`));
  });

  // What chat lists read: helpers and hidden threads left out. Work bookkeeping (running
  // keep-alive, subagent requests) still reads `environmentThreadsAtom`.
  const hiddenThreadIdsAtom = input.hiddenThreadIdsAtom;
  const listedThreadsAtom =
    hiddenThreadIdsAtom === undefined
      ? environmentThreadsAtom
      : Atom.family((environmentId: EnvironmentId) => {
          let lastEnvToken: object | undefined;
          let lastHidden: ReadonlySet<string> | undefined;
          let lastFiltered = false;
          let lastOutput: ReadonlyArray<OrchestrationV2ThreadShell> = EMPTY_THREADS;
          let envToOutputIndex: Map<number, number> | undefined;
          return Atom.make((get): ReadonlyArray<OrchestrationV2ThreadShell> => {
            const threads = get(environmentThreadsAtom(environmentId));
            const hidden = get(hiddenThreadIdsAtom(environmentId));
            const delta = shellThreadsDelta(threads);
            if (
              delta !== undefined &&
              delta.previousToken === lastEnvToken &&
              hidden === lastHidden
            ) {
              if (!lastFiltered) {
                lastEnvToken = threadArrayToken(threads);
                lastOutput = threads;
                return threads;
              }
              let nextOutput: OrchestrationV2ThreadShell[] | undefined;
              let outReplacements: ShellThreadReplacement[] | undefined;
              for (const r of delta.replacements) {
                const outIdx = envToOutputIndex?.get(r.index);
                if (outIdx === undefined) continue;
                nextOutput ??= lastOutput.slice();
                nextOutput[outIdx] = r.next;
                (outReplacements ??= []).push({
                  index: outIdx,
                  previous: r.previous,
                  next: r.next,
                });
              }
              lastEnvToken = threadArrayToken(threads);
              if (nextOutput !== undefined && outReplacements !== undefined) {
                attachShellThreadsDelta(lastOutput, nextOutput, outReplacements);
                lastOutput = nextOutput;
              }
              return lastOutput;
            }
            let hasHidden = false;
            if (hidden.size > 0) {
              for (let i = 0; i < threads.length; i++) {
                if (hidden.has(threads[i]!.id)) {
                  hasHidden = true;
                  break;
                }
              }
            }
            lastEnvToken = threadArrayToken(threads);
            lastHidden = hidden;
            lastFiltered = hasHidden;
            if (!hasHidden) {
              envToOutputIndex = undefined;
              lastOutput = threads;
              return threads;
            }
            const filtered: OrchestrationV2ThreadShell[] = [];
            const mapping = new Map<number, number>();
            for (let i = 0; i < threads.length; i++) {
              const thread = threads[i]!;
              if (!hidden.has(thread.id)) {
                mapping.set(i, filtered.length);
                filtered.push(thread);
              }
            }
            envToOutputIndex = mapping;
            lastOutput = filtered;
            return filtered;
          }).pipe(Atom.withLabel(`environment-listed-threads:${environmentId}`));
        });

  // Projects whose every chat is hidden, such as the "No project" folder a bot's home chat
  // created. Project lists leave them out; a project with no chats at all still shows.
  const hiddenOnlyProjectIdsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlySet<string> = NO_PROJECT_IDS;
    let lastEnvToken: object | undefined;
    let lastHidden: ReadonlySet<string> | undefined;
    return Atom.make((get): ReadonlySet<string> => {
      const hidden =
        hiddenThreadIdsAtom === undefined ? null : get(hiddenThreadIdsAtom(environmentId));
      if (hidden === null || hidden.size === 0) {
        lastEnvToken = undefined;
        lastHidden = undefined;
        return (previous = NO_PROJECT_IDS);
      }
      const threads = get(environmentThreadsAtom(environmentId));
      const delta = shellThreadsDelta(threads);
      if (
        delta !== undefined &&
        delta.previousToken === lastEnvToken &&
        hidden === lastHidden &&
        delta.replacements.every((r) => r.previous.projectId === r.next.projectId)
      ) {
        lastEnvToken = threadArrayToken(threads);
        return previous;
      }
      const hiddenOnly = new Set<string>();
      const shown = new Set<string>();
      for (const thread of threads) {
        (hidden.has(thread.id) ? hiddenOnly : shown).add(thread.projectId);
      }
      for (const projectId of shown) hiddenOnly.delete(projectId);
      lastEnvToken = threadArrayToken(threads);
      lastHidden = hidden;
      if (hiddenOnly.size === previous.size && [...hiddenOnly].every((id) => previous.has(id))) {
        return previous;
      }
      previous = hiddenOnly.size === 0 ? NO_PROJECT_IDS : hiddenOnly;
      return previous;
    }).pipe(Atom.withLabel(`environment-hidden-only-projects:${environmentId}`));
  });

  const environmentThreadIndexAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> => {
      const threads = get(rawThreadsAtom(environmentId));
      if (threads.length === 0) {
        return EMPTY_THREAD_INDEX;
      }
      return new ThreadArrayIndexMap(threads, threadArrayIndexMap(threads));
    }).pipe(Atom.withLabel(`environment-thread-index:${environmentId}`)),
  );

  // The Models helper only while it works or waits on the user: the picker is no
  // chat history, so a finished request leaves just "Add or remove models".
  const modelManagerThreadRefAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ScopedThreadRef | null = null;
    let lastRawToken: object | undefined;
    return Atom.make((get) => {
      const threads = get(rawThreadsAtom(environmentId));
      const delta = shellThreadsDelta(threads);
      if (
        delta !== undefined &&
        delta.previousToken === lastRawToken &&
        delta.replacements.every((r) => !isModelManagerThreadId(r.next.id))
      ) {
        lastRawToken = threadArrayToken(threads);
        return previous;
      }
      const thread = threads.findLast(
        (thread) =>
          isModelManagerThreadId(thread.id) &&
          thread.deletedAt === null &&
          thread.archivedAt === null &&
          (MODEL_MANAGER_BUSY_STATUSES.has(thread.status) || thread.pendingRuntimeRequest !== null),
      );
      lastRawToken = threadArrayToken(threads);
      if (previous?.threadId === thread?.id) return previous;
      previous = thread ? { environmentId, threadId: thread.id } : null;
      return previous;
    });
  });

  interface OwnSubagentRequests {
    readonly byThread: ReadonlyMap<ThreadId, PendingSubagentRequest>;
    readonly away: ReadonlyArray<AwaySubagentRequest>;
  }
  const ownSubagentRequestsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: OwnSubagentRequests = { byThread: EMPTY_SUBAGENT_REQUESTS, away: [] };
    let lastEnvToken: object | undefined;
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      const delta = shellThreadsDelta(threads);
      if (
        delta !== undefined &&
        delta.previousToken === lastEnvToken &&
        delta.replacements.every(
          (r) =>
            subagentRequest(r.previous) === subagentRequest(r.next) &&
            (r.previous.title === r.next.title || subagentRequest(r.next) === null) &&
            sameSubagentLineage(r.previous, r.next),
        )
      ) {
        lastEnvToken = threadArrayToken(threads);
        return previous;
      }
      const away: AwaySubagentRequest[] = [];
      const next = pendingSubagentRequestsByThread(threads, away);
      lastEnvToken = threadArrayToken(threads);
      const byThread = sameRequests(previous.byThread, next) ? previous.byThread : next;
      if (byThread === previous.byThread && away.length === 0 && previous.away.length === 0) {
        return previous;
      }
      return (previous = { byThread, away });
    }).pipe(Atom.withLabel(`environment-own-subagent-requests:${environmentId}`));
  });

  // What waits on the user below each computer's chats from subagents on the others. It climbs on
  // from the lead, so a chain of subagents across computers still reaches the visible chat.
  const awaySubagentRequestsAtom = Atom.make(
    (get): ReadonlyMap<EnvironmentId, AwaySubagentRequests> => {
      const enabled = new Set(enabledEnvironmentIds(get(input.catalogValueAtom)));
      let result: Map<EnvironmentId, AwaySubagentRequests> | undefined;
      for (const environmentId of enabled) {
        const own = get(ownSubagentRequestsAtom(environmentId));
        for (const { lead, asker, request } of own.away) {
          const shell = scopedThread(environmentId, asker, own.byThread);
          let ref: ScopedThreadRef | null = lead;
          while (ref !== null && enabled.has(ref.environmentId)) {
            result ??= new Map();
            let entry = result.get(ref.environmentId);
            if (entry === undefined) {
              entry = { requests: new Map(), askers: new Map() };
              result.set(ref.environmentId, entry);
            }
            const askers = entry.askers.get(ref.threadId) ?? [];
            if (askers.includes(shell)) break;
            entry.askers.set(ref.threadId, [...askers, shell]);
            if (entry.requests.get(ref.threadId) !== "approval")
              entry.requests.set(ref.threadId, request);
            const lineage: OrchestrationV2ThreadShell["lineage"] | undefined = get(
              environmentThreadIndexAtom(ref.environmentId),
            ).get(ref.threadId)?.lineage;
            ref =
              lineage?.relationshipToParent === "subagent" && lineage.parentThreadId !== null
                ? {
                    environmentId: lineage.parentEnvironmentId ?? ref.environmentId,
                    threadId: lineage.parentThreadId,
                  }
                : null;
          }
        }
      }
      return result ?? NO_AWAY_REQUESTS;
    },
  ).pipe(Atom.withLabel("environment-away-subagent-requests"));

  const pendingSubagentRequestsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous = EMPTY_SUBAGENT_REQUESTS;
    return Atom.make((get) => {
      const own = get(ownSubagentRequestsAtom(environmentId)).byThread;
      const away = get(awaySubagentRequestsAtom).get(environmentId)?.requests;
      if (away === undefined) return (previous = own);
      const next = new Map(own);
      for (const [threadId, request] of away)
        if (next.get(threadId) !== "approval") next.set(threadId, request);
      return sameRequests(previous, next) ? previous : (previous = next);
    }).pipe(Atom.withLabel(`environment-pending-subagent-requests:${environmentId}`));
  });

  const environmentThreadRefsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyArray<ScopedThreadRef> = [];
    let lastListedToken: object | undefined;
    return Atom.make((get) => {
      const listed = get(listedThreadsAtom(environmentId));
      const delta = shellThreadsDelta(listed);
      if (delta !== undefined && delta.previousToken === lastListedToken) {
        lastListedToken = threadArrayToken(listed);
        return previous;
      }
      const next = listed.map((thread) => ({
        environmentId,
        threadId: thread.id,
      }));
      lastListedToken = threadArrayToken(listed);
      if (threadRefsEqual(previous, next)) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-thread-refs:${environmentId}`));
  });

  const environmentThreadRefsByProjectAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyMap<
      ProjectId,
      ReadonlyArray<ScopedThreadRef>
    > = EMPTY_THREAD_REFS_BY_PROJECT;
    let lastListedToken: object | undefined;
    return Atom.make((get) => {
      const listed = get(listedThreadsAtom(environmentId));
      const delta = shellThreadsDelta(listed);
      if (
        delta !== undefined &&
        delta.previousToken === lastListedToken &&
        delta.replacements.every((r) => r.previous.projectId === r.next.projectId)
      ) {
        lastListedToken = threadArrayToken(listed);
        return previous;
      }
      const grouped = new Map<ProjectId, ScopedThreadRef[]>();
      for (const thread of listed) {
        const refs = grouped.get(thread.projectId);
        const ref = { environmentId, threadId: thread.id };
        if (refs === undefined) {
          grouped.set(thread.projectId, [ref]);
        } else {
          refs.push(ref);
        }
      }
      lastListedToken = threadArrayToken(listed);
      if (grouped.size === 0) {
        previous = EMPTY_THREAD_REFS_BY_PROJECT;
        return previous;
      }
      const next = new Map<ProjectId, ReadonlyArray<ScopedThreadRef>>();
      for (const [projectId, refs] of grouped) {
        const previousRefs = previous.get(projectId);
        next.set(
          projectId,
          previousRefs !== undefined && threadRefsEqual(previousRefs, refs) ? previousRefs : refs,
        );
      }
      const previousProjectIds = [...previous.keys()];
      if (
        next.size === previous.size &&
        [...next].every(
          ([projectId, refs], index) =>
            previousProjectIds[index] === projectId && previous.get(projectId) === refs,
        )
      ) {
        return previous;
      }
      previous = next;
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-refs-by-project:${environmentId}`));
  });

  const threadShellAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      const source = get(environmentThreadIndexAtom(ref.environmentId)).get(ref.threadId) ?? null;
      return source === null
        ? null
        : scopedThread(
            ref.environmentId,
            source,
            get(pendingSubagentRequestsAtom(ref.environmentId)),
          );
    }).pipe(Atom.withLabel(`environment-thread-shell:${key}`));
  });

  // Child approvals and questions are hidden with their sidebar rows. Read their
  // shell summaries, without subscribing to every child transcript.
  const hasChildThreadInputsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous = false;
    let lastEnvToken: object | undefined;
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      const delta = shellThreadsDelta(threads);
      if (
        delta !== undefined &&
        delta.previousToken === lastEnvToken &&
        delta.replacements.every((r) => {
          const was =
            subagentRequest(r.previous) !== null &&
            r.previous.lineage.parentEnvironmentId === undefined;
          const now =
            subagentRequest(r.next) !== null && r.next.lineage.parentEnvironmentId === undefined;
          return was === now;
        })
      ) {
        lastEnvToken = threadArrayToken(threads);
        return previous;
      }
      lastEnvToken = threadArrayToken(threads);
      previous = threads.some(
        (thread) =>
          subagentRequest(thread) !== null && thread.lineage.parentEnvironmentId === undefined,
      );
      return previous;
    }).pipe(Atom.withLabel(`environment-has-child-thread-inputs:${environmentId}`));
  });

  interface ChildThreadInputsSnapshot {
    readonly childrenByParent: ReadonlyMap<ThreadId, ReadonlyArray<OrchestrationV2ThreadShell>>;
    readonly requests: ReadonlyMap<ThreadId, PendingSubagentRequest>;
  }

  // Shared per-environment subagent parent index so mounted childThreadInputsAtom instances
  // do not each walk all threads on every shell update.
  const childThreadInputsSnapshotAtom = Atom.family((environmentId: EnvironmentId) => {
    let lastEnvToken: object | undefined;
    let lastRequests: ReadonlyMap<ThreadId, PendingSubagentRequest> | undefined;
    let previous: ChildThreadInputsSnapshot | null = null;
    return Atom.make((get): ChildThreadInputsSnapshot | null => {
      if (!get(hasChildThreadInputsAtom(environmentId))) {
        lastEnvToken = undefined;
        lastRequests = undefined;
        previous = null;
        return null;
      }
      const threads = get(environmentThreadsAtom(environmentId));
      const requests = get(pendingSubagentRequestsAtom(environmentId));
      const delta = shellThreadsDelta(threads);
      if (
        previous !== null &&
        delta !== undefined &&
        delta.previousToken === lastEnvToken &&
        requests === lastRequests &&
        delta.replacements.every(
          (r) =>
            subagentRequest(r.previous) === null &&
            subagentRequest(r.next) === null &&
            sameSubagentLineage(r.previous, r.next),
        )
      ) {
        lastEnvToken = threadArrayToken(threads);
        return previous;
      }
      const childrenByParent = new Map<ThreadId, OrchestrationV2ThreadShell[]>();
      for (const thread of threads) {
        const parent = thread.lineage.parentThreadId;
        if (
          parent === null ||
          thread.lineage.parentEnvironmentId !== undefined ||
          thread.lineage.relationshipToParent !== "subagent"
        )
          continue;
        const siblings = childrenByParent.get(parent);
        if (siblings) siblings.push(thread);
        else childrenByParent.set(parent, [thread]);
      }
      lastEnvToken = threadArrayToken(threads);
      lastRequests = requests;
      previous = { childrenByParent, requests };
      return previous;
    }).pipe(Atom.withLabel(`environment-child-thread-inputs-snapshot:${environmentId}`));
  });

  const childThreadInputsAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      const snapshot = get(childThreadInputsSnapshotAtom(ref.environmentId));
      const away = get(awaySubagentRequestsAtom).get(ref.environmentId)?.askers.get(ref.threadId);
      if (snapshot === null && away === undefined) {
        if (previous.length !== 0) previous = [];
        return previous;
      }
      const seen = new Set<ThreadId>([ref.threadId]);
      const pending = [ref.threadId];
      const next: EnvironmentThreadShell[] = [];
      for (const parent of pending) {
        for (const child of snapshot?.childrenByParent.get(parent) ?? []) {
          if (seen.has(child.id)) continue;
          seen.add(child.id);
          pending.push(child.id);
          if (subagentRequest(child) !== null) {
            next.push(scopedThread(ref.environmentId, child, snapshot!.requests));
          }
        }
      }
      if (away !== undefined) next.push(...away);
      // Indicators read only ids, titles and the request kind, so other shell
      // updates keep the old array.
      if (
        previous.length === next.length &&
        previous.every(
          (thread, index) =>
            thread.id === next[index]?.id &&
            thread.title === next[index]?.title &&
            thread.hasPendingApprovals === next[index]?.hasPendingApprovals,
        )
      ) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-child-thread-inputs:${key}`));
  });

  const workingSubagentsAtomFamily = Atom.family((key: string) => {
    const lead = parseThreadKey(key);
    let previous: ReadonlyArray<WorkingSubagent> = [];
    return Atom.make((get): ReadonlyArray<WorkingSubagent> => {
      const next: WorkingSubagent[] = [];
      for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
        for (const thread of get(environmentThreadsAtom(environmentId))) {
          const { lineage } = thread;
          if (
            lineage.parentThreadId === lead.threadId &&
            lineage.relationshipToParent === "subagent" &&
            (lineage.parentEnvironmentId ?? environmentId) === lead.environmentId &&
            thread.archivedAt === null &&
            thread.deletedAt === null &&
            isLiveSubagentShell(thread)
          )
            next.push({
              environmentId,
              threadId: thread.id,
              title: thread.title,
              createdAtMs: DateTime.toEpochMillis(thread.createdAt),
            });
        }
      }
      next.sort(inStartOrder);
      if (
        previous.length !== next.length ||
        previous.some(
          (row, index) =>
            row.threadId !== next[index]!.threadId ||
            row.environmentId !== next[index]!.environmentId ||
            row.title !== next[index]!.title,
        )
      )
        previous = next;
      return previous;
    }).pipe(Atom.withLabel(`environment-working-subagents:${key}`));
  });

  const threadShellsForProjectRefsAtomFamily = Atom.family((key: string) => {
    const projectRefs = parseProjectRefCollectionKey(key);
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      const next: EnvironmentThreadShell[] = [];
      const seen = new Set<string>();
      for (const projectRef of projectRefs) {
        const refs =
          get(environmentThreadRefsByProjectAtom(projectRef.environmentId)).get(
            projectRef.projectId,
          ) ?? EMPTY_SCOPED_THREAD_REFS;
        if (refs.length === 0) continue;
        const threads = get(environmentThreadIndexAtom(projectRef.environmentId));
        const subagentRequests = get(pendingSubagentRequestsAtom(projectRef.environmentId));
        for (const ref of refs) {
          const key = threadKey(ref);
          if (seen.has(key)) {
            continue;
          }
          seen.add(key);
          const thread = threads.get(ref.threadId);
          if (thread !== undefined) {
            next.push(scopedThread(ref.environmentId, thread, subagentRequests));
          }
        }
      }
      if (arrayElementsEqual(previous, next)) {
        return previous;
      }
      previous = next;
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-shells-for-projects:${key}`));
  });

  let previousThreadRefs: ReadonlyArray<ScopedThreadRef> = [];
  const threadRefsAtom = Atom.make((get) => {
    const refs: ScopedThreadRef[] = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      refs.push(...get(environmentThreadRefsAtom(environmentId)));
    }
    if (threadRefsEqual(previousThreadRefs, refs)) {
      return previousThreadRefs;
    }
    previousThreadRefs = refs;
    return refs;
  }).pipe(Atom.withLabel("environment-thread-refs"));

  const threadListAtom = (
    label: string,
    include?: (
      thread: OrchestrationV2ThreadShell,
      requests: ReadonlyMap<ThreadId, PendingSubagentRequest>,
    ) => boolean,
  ) => {
    const perEnvironmentAtom = Atom.family((environmentId: EnvironmentId) => {
      let lastListedToken: object | undefined;
      let lastRequests: ReadonlyMap<ThreadId, PendingSubagentRequest> | undefined;
      let lastOutput: ReadonlyArray<EnvironmentThreadShell> = [];
      let positionsById: Map<ThreadId, number> | undefined;
      return Atom.make((get): ReadonlyArray<EnvironmentThreadShell> => {
        const listed = get(listedThreadsAtom(environmentId));
        const requests = get(pendingSubagentRequestsAtom(environmentId));
        const delta = shellThreadsDelta(listed);
        if (
          delta !== undefined &&
          delta.previousToken === lastListedToken &&
          requests === lastRequests
        ) {
          if (include === undefined) {
            let next: EnvironmentThreadShell[] | undefined;
            for (const r of delta.replacements) {
              const presented = scopedThread(environmentId, r.next, requests);
              if (lastOutput[r.index] === presented) continue;
              next ??= lastOutput.slice();
              next[r.index] = presented;
            }
            lastListedToken = threadArrayToken(listed);
            if (next !== undefined) lastOutput = next;
            return lastOutput;
          }
          let canPatch = true;
          let next: EnvironmentThreadShell[] | undefined;
          for (const r of delta.replacements) {
            const wasIncluded = include(r.previous, requests);
            const nowIncluded = include(r.next, requests);
            if (!wasIncluded && !nowIncluded) continue;
            if (!wasIncluded || !nowIncluded) {
              canPatch = false;
              break;
            }
            const pos = positionsById?.get(r.next.id);
            if (pos === undefined) {
              canPatch = false;
              break;
            }
            const presented = scopedThread(environmentId, r.next, requests);
            if (lastOutput[pos] === presented) continue;
            next ??= lastOutput.slice();
            next[pos] = presented;
          }
          if (canPatch) {
            lastListedToken = threadArrayToken(listed);
            if (next !== undefined) lastOutput = next;
            return lastOutput;
          }
        }
        const next: EnvironmentThreadShell[] = [];
        const positions = include === undefined ? undefined : new Map<ThreadId, number>();
        for (const thread of listed) {
          if (!include || include(thread, requests)) {
            if (positions !== undefined) positions.set(thread.id, next.length);
            next.push(scopedThread(environmentId, thread, requests));
          }
        }
        lastListedToken = threadArrayToken(listed);
        lastRequests = requests;
        positionsById = positions;
        if (arrayElementsEqual(lastOutput, next)) return lastOutput;
        lastOutput = next;
        return next;
      }).pipe(Atom.withLabel(`${label}:${environmentId}`));
    });

    let previousEnvIds: ReadonlyArray<EnvironmentId> = [];
    let previousEnvLists: ReadonlyArray<ReadonlyArray<EnvironmentThreadShell>> = [];
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      const envIds = enabledEnvironmentIds(get(input.catalogValueAtom));
      const nonEmptyEnvIds: EnvironmentId[] = [];
      const envLists: ReadonlyArray<EnvironmentThreadShell>[] = [];
      for (const environmentId of envIds) {
        const list = get(perEnvironmentAtom(environmentId));
        if (list.length > 0) {
          nonEmptyEnvIds.push(environmentId);
          envLists.push(list);
        }
      }
      if (
        envLists.length === previousEnvLists.length &&
        envLists.every((list, index) => list === previousEnvLists[index])
      ) {
        return previous;
      }
      const sameSingleEnv =
        envLists.length === 1 &&
        previousEnvLists.length === 1 &&
        nonEmptyEnvIds[0] === previousEnvIds[0];
      previousEnvIds = nonEmptyEnvIds;
      previousEnvLists = envLists;
      if (envLists.length === 0) {
        if (previous.length > 0) previous = [];
        return previous;
      }
      if (envLists.length === 1) {
        const single = envLists[0]!;
        // perEnvironmentAtom already preserves identity when elements are unchanged.
        if (!sameSingleEnv && arrayElementsEqual(previous, single)) return previous;
        previous = single;
        return single;
      }
      const next: EnvironmentThreadShell[] = [];
      for (const list of envLists) {
        for (let i = 0; i < list.length; i++) next.push(list[i]!);
      }
      if (arrayElementsEqual(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(label));
  };
  const isTopLevel = (thread: OrchestrationV2ThreadShell) =>
    thread.lineage.relationshipToParent !== "subagent";
  const threadShellsAtom = threadListAtom("environment-thread-shell-list");
  const topLevelThreadShellsAtom = threadListAtom(
    "environment-top-level-thread-shells",
    isTopLevel,
  );
  const navigationThreadShellsAtom = threadListAtom(
    "environment-navigation-thread-shells",
    (thread) => thread.archivedAt === null && isTopLevel(thread),
  );
  // Counts what waits on the user without the thousands of quiet subagent rows: a subagent is
  // listed only while it, or one below it, asks for something, or once the user has opened it.
  const attentionThreadShellsAtom = threadListAtom(
    "environment-attention-thread-shells",
    (thread, requests) =>
      isTopLevel(thread) ||
      thread.pendingRuntimeRequest !== null ||
      thread.hasActionableProposedPlan ||
      thread.lastVisitedAt !== null ||
      requests.has(thread.id),
  );

  return {
    pendingSubagentRequestsAtom,
    modelManagerThreadRefAtom,
    environmentThreadsAtom,
    hiddenOnlyProjectIdsAtom,
    environmentThreadIndexAtom,
    environmentThreadRefsAtom,
    environmentThreadRefsByProjectAtom,
    threadRefsAtom,
    threadShellsAtom,
    topLevelThreadShellsAtom,
    navigationThreadShellsAtom,
    attentionThreadShellsAtom,
    threadShellsForProjectRefsAtom: (refs: ReadonlyArray<ScopedProjectRef>) =>
      threadShellsForProjectRefsAtomFamily(projectRefCollectionKey(refs)),
    threadShellAtom: (ref: ScopedThreadRef) => threadShellAtomFamily(threadKey(ref)),
    childThreadInputsAtom: (ref: ScopedThreadRef) => childThreadInputsAtomFamily(threadKey(ref)),
    /** The subagents of this lead that have work left, on every connected computer. */
    workingSubagentsAtom: (lead: ScopedThreadRef) => workingSubagentsAtomFamily(threadKey(lead)),
  };
}

function latestUserMessageAt(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadShell["latestUserMessageAt"] {
  for (let index = projection.messages.length - 1; index >= 0; index -= 1) {
    const message = projection.messages[index];
    if (message !== undefined && isPersonMessage(message)) {
      return message.createdAt;
    }
  }

  return null;
}

/**
 * Presents a thread opened outside the active list, such as an archived search result.
 */
export function threadDetailToShell(
  environmentId: EnvironmentId,
  projection: OrchestrationV2ThreadProjection,
): EnvironmentThreadShell {
  const thread = projection.thread;
  const latestRun = deriveLatestThreadRun(projection);
  const pendingBackgroundTasks = deriveThreadPendingBackgroundTasks(projection);
  const nativeChild = latestRun === null && isProviderNativeSubagentThread(thread);
  const runtime = deriveThreadRuntime(projection, pendingBackgroundTasks);
  const waitingProvider = runtime?.waitingOnBackgroundWork
    ? projection.providerThreads.find((provider) => provider.id === thread.activeProviderThreadId)
    : undefined;
  const pendingRequest =
    projection.runtimeRequests.find((request) => request.status === "pending") ?? null;
  const links = threadLinksOf(thread).map((link) => ({
    id: link.id,
    anchorThreadId: link.anchorThreadId,
    memberIds: link.memberIds,
    ...(link.pausedAt === undefined ? {} : { pausedAt: link.pausedAt }),
  }));
  const shell = presentThreadShell(environmentId, {
    ...(links.length === 0 ? {} : { threadLink: links[0]!, threadLinks: links }),
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    appearance: thread.appearance,
    detectedPicture: thread.detectedPicture,
    providerInstanceId: thread.providerInstanceId,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    linkedPullRequest: thread.linkedPullRequest ?? null,
    pullRequests: thread.pullRequests,
    branchPullRequest: thread.branchPullRequest ?? null,
    ...((thread.pinnedMessages?.length ?? 0) === 0
      ? {}
      : { pinnedMessages: thread.pinnedMessages }),
    activeProviderThreadId: thread.activeProviderThreadId,
    lineage: thread.lineage,
    forkedFrom: thread.forkedFrom,
    createdBy: thread.createdBy,
    creationSource: thread.creationSource,
    latestRunId: latestRun?.runId ?? null,
    ...(nativeChild ? nativeSubagentActivity(projection) : null),
    activeRunId: runtime?.activeRunId ?? null,
    status: latestRun?.status ?? "idle",
    pendingBackgroundTasks,
    ...(waitingProvider?.backgroundWaitStartedAt
      ? { backgroundWaitStartedAt: waitingProvider.backgroundWaitStartedAt }
      : {}),
    pendingRuntimeRequest:
      pendingRequest === null
        ? null
        : { id: pendingRequest.id, kind: pendingRequest.kind, createdAt: pendingRequest.createdAt },
    latestVisibleMessage: null,
    latestUserMessageAt: latestUserMessageAt(projection),
    hasActionableProposedPlan: false,
    itemCount: projection.turnItems.length,
    visibleItemCount: projection.visibleTurnItems.length,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    archivedAt: thread.archivedAt,
    movedFrom: thread.movedFrom,
    movedTo: thread.movedTo,
    ...(thread.accountTipDismissed === true ? { accountTipDismissed: true } : {}),
    moveImport: thread.moveImport,
    settledOverride: thread.settledOverride,
    settledAt: thread.settledAt,
    unsettledAt: thread.unsettledAt,
    activeOrderKey: thread.activeOrderKey,
    autoSettleDisabledAt: thread.autoSettleDisabledAt,
    pinnedAt: thread.pinnedAt,
    ...(thread.notificationsMuted === true ? { notificationsMuted: true } : {}),
    pinOrderKey: thread.pinOrderKey,
    snoozedUntil: thread.snoozedUntil ?? null,
    snoozedAt: thread.snoozedAt ?? null,
    deletedAt: thread.deletedAt,
  });
  return { ...shell, latestRun, runtime: nativeChild ? shell.runtime : runtime };
}
