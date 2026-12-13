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
  isModelManagerThreadId,
  isProviderNativeSubagentThread,
} from "@t3tools/contracts";
import { nativeSubagentActivity } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { isPersonMessage } from "@t3tools/shared/teamBoardNote";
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

/** What a subagent's live run waits on the user for. Provider-native
    subagents ask on their parent, so they are skipped. Delegated tasks
    (forked from a workflow node) put their questions to the parent agent,
    which answers them or asks the user itself, so only their approvals count. */
function subagentRequest(thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null {
  const kind = thread.pendingRuntimeRequest?.kind;
  if (
    kind === undefined ||
    kind === "auth_refresh" ||
    thread.lineage.relationshipToParent !== "subagent" ||
    isProviderNativeSubagentThread(thread) ||
    !isChildRunLive(thread)
  ) {
    return null;
  }
  if (kind === "user_input") return thread.forkedFrom?.type === "node" ? null : "user_input";
  return "approval";
}

const MODEL_MANAGER_BUSY_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/**
 * Threads above a subagent that waits on the user, by what it waits on. Every
 * thread up to the visible one carries it, because subagent rows are hidden.
 * An approval outranks a question.
 */

export function pendingSubagentRequestsByThread(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyMap<ThreadId, PendingSubagentRequest> {
  const requests = new Map<ThreadId, PendingSubagentRequest>();
  let byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> | undefined;
  for (const child of threads) {
    const request = subagentRequest(child);
    if (request === null) continue;
    byId ??= new Map(threads.map((thread) => [thread.id, thread] as const));
    const seen = new Set<ThreadId>([child.id]);
    let current: OrchestrationV2ThreadShell | undefined = child;
    while (current?.lineage.relationshipToParent === "subagent") {
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      if (
        parentId === null ||
        current.lineage.parentEnvironmentId !== undefined ||
        seen.has(parentId)
      )
        break;
      seen.add(parentId);
      if (requests.get(parentId) !== "approval") requests.set(parentId, request);
      current = byId.get(parentId);
    }
  }
  return requests.size === 0 ? EMPTY_SUBAGENT_REQUESTS : requests;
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
  const environmentThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<OrchestrationV2ThreadShell> => {
      const threads = get(rawThreadsAtom(environmentId));
      return threads.some((thread) => isHelperThreadId(thread.id))
        ? threads.filter((thread) => !isHelperThreadId(thread.id))
        : threads;
    }).pipe(Atom.withLabel(`environment-threads:${environmentId}`)),
  );

  // What chat lists read: helpers and hidden threads left out. Work bookkeeping (running
  // keep-alive, subagent requests) still reads `environmentThreadsAtom`.
  const hiddenThreadIdsAtom = input.hiddenThreadIdsAtom;
  const listedThreadsAtom =
    hiddenThreadIdsAtom === undefined
      ? environmentThreadsAtom
      : Atom.family((environmentId: EnvironmentId) =>
          Atom.make((get): ReadonlyArray<OrchestrationV2ThreadShell> => {
            const threads = get(environmentThreadsAtom(environmentId));
            const hidden = get(hiddenThreadIdsAtom(environmentId));
            return hidden.size > 0 && threads.some((thread) => hidden.has(thread.id))
              ? threads.filter((thread) => !hidden.has(thread.id))
              : threads;
          }).pipe(Atom.withLabel(`environment-listed-threads:${environmentId}`)),
        );

  // Projects whose every chat is hidden, such as the "No project" folder a bot's home chat
  // created. Project lists leave them out; a project with no chats at all still shows.
  const hiddenOnlyProjectIdsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlySet<string> = NO_PROJECT_IDS;
    return Atom.make((get): ReadonlySet<string> => {
      const hidden =
        hiddenThreadIdsAtom === undefined ? null : get(hiddenThreadIdsAtom(environmentId));
      if (hidden === null || hidden.size === 0) return (previous = NO_PROJECT_IDS);
      const hiddenOnly = new Set<string>();
      const shown = new Set<string>();
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        (hidden.has(thread.id) ? hiddenOnly : shown).add(thread.projectId);
      }
      for (const projectId of shown) hiddenOnly.delete(projectId);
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
      return new Map(threads.map((thread) => [thread.id, thread] as const));
    }).pipe(Atom.withLabel(`environment-thread-index:${environmentId}`)),
  );

  // The Models helper only while it works or waits on the user: the picker is no
  // chat history, so a finished request leaves just "Add or remove models".
  const modelManagerThreadRefAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ScopedThreadRef | null = null;
    return Atom.make((get) => {
      const thread = get(rawThreadsAtom(environmentId)).findLast(
        (thread) =>
          isModelManagerThreadId(thread.id) &&
          thread.deletedAt === null &&
          thread.archivedAt === null &&
          (MODEL_MANAGER_BUSY_STATUSES.has(thread.status) || thread.pendingRuntimeRequest !== null),
      );
      if (previous?.threadId === thread?.id) return previous;
      previous = thread ? { environmentId, threadId: thread.id } : null;
      return previous;
    });
  });

  const pendingSubagentRequestsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous = EMPTY_SUBAGENT_REQUESTS;
    return Atom.make((get) => {
      const next = pendingSubagentRequestsByThread(get(environmentThreadsAtom(environmentId)));
      if (
        next.size === previous.size &&
        [...next].every(([threadId, request]) => previous.get(threadId) === request)
      ) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-pending-subagent-requests:${environmentId}`));
  });

  const environmentThreadRefsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyArray<ScopedThreadRef> = [];
    return Atom.make((get) => {
      const next = get(listedThreadsAtom(environmentId)).map((thread) => ({
        environmentId,
        threadId: thread.id,
      }));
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
    return Atom.make((get) => {
      const grouped = new Map<ProjectId, ScopedThreadRef[]>();
      for (const thread of get(listedThreadsAtom(environmentId))) {
        const refs = grouped.get(thread.projectId);
        const ref = { environmentId, threadId: thread.id };
        if (refs === undefined) {
          grouped.set(thread.projectId, [ref]);
        } else {
          refs.push(ref);
        }
      }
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
  const hasChildThreadInputsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      get(environmentThreadsAtom(environmentId)).some(
        (thread) =>
          subagentRequest(thread) !== null && thread.lineage.parentEnvironmentId === undefined,
      ),
    ).pipe(Atom.withLabel(`environment-has-child-thread-inputs:${environmentId}`)),
  );
  const childThreadInputsAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      if (!get(hasChildThreadInputsAtom(ref.environmentId))) {
        if (previous.length !== 0) previous = [];
        return previous;
      }
      const children = new Map<ThreadId, OrchestrationV2ThreadShell[]>();
      for (const thread of get(environmentThreadsAtom(ref.environmentId))) {
        const parent = thread.lineage.parentThreadId;
        if (
          parent === null ||
          thread.lineage.parentEnvironmentId !== undefined ||
          thread.lineage.relationshipToParent !== "subagent"
        )
          continue;
        const siblings = children.get(parent);
        if (siblings) siblings.push(thread);
        else children.set(parent, [thread]);
      }
      const subagentRequests = get(pendingSubagentRequestsAtom(ref.environmentId));
      const seen = new Set<ThreadId>([ref.threadId]);
      const pending = [ref.threadId];
      const next: EnvironmentThreadShell[] = [];
      for (const parent of pending) {
        for (const child of children.get(parent) ?? []) {
          if (seen.has(child.id)) continue;
          seen.add(child.id);
          pending.push(child.id);
          if (subagentRequest(child) !== null) {
            next.push(scopedThread(ref.environmentId, child, subagentRequests));
          }
        }
      }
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
    include?: (thread: OrchestrationV2ThreadShell) => boolean,
  ) => {
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      const next: EnvironmentThreadShell[] = [];
      for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
        const requests = get(pendingSubagentRequestsAtom(environmentId));
        for (const thread of get(listedThreadsAtom(environmentId))) {
          if (!include || include(thread)) next.push(scopedThread(environmentId, thread, requests));
        }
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

  return {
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
    threadShellsForProjectRefsAtom: (refs: ReadonlyArray<ScopedProjectRef>) =>
      threadShellsForProjectRefsAtomFamily(projectRefCollectionKey(refs)),
    threadShellAtom: (ref: ScopedThreadRef) => threadShellAtomFamily(threadKey(ref)),
    childThreadInputsAtom: (ref: ScopedThreadRef) => childThreadInputsAtomFamily(threadKey(ref)),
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
    pinOrderKey: thread.pinOrderKey,
    snoozedUntil: thread.snoozedUntil ?? null,
    snoozedAt: thread.snoozedAt ?? null,
    deletedAt: thread.deletedAt,
  });
  return { ...shell, latestRun, runtime: nativeChild ? shell.runtime : runtime };
}
