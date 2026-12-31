import { ThreadMediaHistory } from "@t3tools/client-runtime/state/threads";
import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createBotThreadIdsAtom } from "@t3tools/client-runtime/state/bots";
import {
  type EnvironmentCatalogState,
  enabledEnvironmentIds,
} from "@t3tools/client-runtime/state/connections";
import { arrayElementsEqual } from "@t3tools/client-runtime/state/entities";
import {
  createEnvironmentThreadDetailAtoms,
  createEnvironmentThreadShellAtoms,
  createEnvironmentThreadStateAtoms,
  type FamilyPart,
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  createThreadEnvironmentAtoms,
  createThreadFamilyAtoms,
  createCreatedChatShellAtoms,
  threadFamilyRead,
} from "@t3tools/client-runtime/state/threads";
import type {
  EnvironmentId,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadShell,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useCallback, useEffect, useMemo } from "react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { environmentCatalog } from "../connection/catalog";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";
import { environmentShell } from "./shell";

export const threadFamilies = createThreadFamilyAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
  { readMissingParentsOnly: true },
);
export const threadMediaPageCommand =
  ThreadMediaHistory.createThreadMediaCommand(connectionAtomRuntime);
// Publish bursts of chat updates together so React can paint between socket batches.
const environmentThreads = createEnvironmentThreadStateAtoms(connectionAtomRuntime, {
  eventBatchMs: 16,
});
export const environmentThreadDetails = createEnvironmentThreadDetailAtoms(
  environmentThreads.stateAtom,
);
export const threadEnvironment = createThreadEnvironmentAtoms(
  connectionAtomRuntime,
  threadFamilies.snapshotAtom,
  (message) => toastManager.add(stackedThreadToast({ type: "error", title: message })),
  environmentThreadDetails.stateAtom,
);
/** Bot home chats show only in the Bots area, so every chat list leaves them out. */
export const botThreadIdsAtom = createBotThreadIdsAtom(serverEnvironment.settingsValueAtom);
export const environmentThreadShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  hiddenThreadIdsAtom: botThreadIdsAtom,
});
export const threadPickerShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadFamilies.allSnapshotAtom,
  hiddenThreadIdsAtom: botThreadIdsAtom,
});

/** Every chat list row, plus the subagents that can be their project's last work. */
export const projectWorkShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadFamilies.projectsSnapshotAtom,
  hiddenThreadIdsAtom: botThreadIdsAtom,
});
/** When subagents outside the chat list ran in the last day, on every connected computer. */
export const subagentDayRunsAtom = Atom.make((get) =>
  [...enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))].flatMap((environmentId) =>
    get(threadFamilies.dayRunsAtom(environmentId)),
  ),
).pipe(Atom.withLabel("web-subagent-day-runs"));

export const createdChatShellAtom = createCreatedChatShellAtoms(
  connectionAtomRuntime,
  environmentShell.stateValueAtom,
  environmentThreadShells.threadShellAtom,
);

/** Taking a tree out rebuilds every thread list, which a quick visit elsewhere must not cost. */
const FAMILY_LINGER_MS = 60_000;
// Each visit to a chat shares the same mount, including while it waits for a return.
const heldFamilies = new Map<
  ReturnType<typeof threadFamilies.familyAtom>,
  { readers: number; release: () => void; timer?: ReturnType<typeof setTimeout> }
>();

/**
 * Keeps the subagent tree under `threadId`, or only its `newest` part, in the thread list while the
 * caller shows it, and for a minute after.
 */
export function useThreadFamily(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
  part: FamilyPart = "all",
): void {
  useEffect(() => {
    if (environmentId === null || threadId === null) return;
    const family = threadFamilies.familyAtom(environmentId, threadId, part);
    let held = heldFamilies.get(family);
    if (!held) {
      held = {
        readers: 0,
        release: threadFamilies.mount(appAtomRegistry, environmentId, threadId, part),
      };
      heldFamilies.set(family, held);
    } else {
      clearTimeout(held.timer);
      // A return still retries a failed read, just like a fresh mount.
      if (threadFamilyRead(appAtomRegistry.get(family)) === "failed") {
        threadFamilies.refresh(appAtomRegistry, environmentId, threadId, part);
      }
    }
    held.readers++;
    return () => {
      if (--held.readers > 0) return;
      held.timer = setTimeout(() => {
        heldFamilies.delete(family);
        held.release();
      }, FAMILY_LINGER_MS);
    };
  }, [environmentId, part, threadId]);
}

/** Finished subagents of a chat that its `newest` part names without sending their rows. */
export function useOlderFinishedIds(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ReadonlyArray<ThreadId> {
  return useAtomValue(threadFamilies.olderFinishedIdsAtom(environmentId, threadId));
}

const NO_FINISHED_IDS: ReadonlyArray<ThreadId> = [];
const EMPTY_DELETED_THREAD_IDS: ReadonlySet<ThreadId> = new Set();
const EMPTY_DELETED_THREAD_IDS_ATOM = Atom.make(EMPTY_DELETED_THREAD_IDS);
const EMPTY_DELETED_THREAD_KEYS: ReadonlySet<string> = new Set();

export const environmentDeletedThreadIdsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.map(environmentShell.stateValueAtom(environmentId), (shell) =>
    shell.status === "live" && shell.deletedIds ? shell.deletedIds : EMPTY_DELETED_THREAD_IDS,
  ).pipe(Atom.withLabel(`web-deleted-thread-ids:${environmentId}`)),
);

/** Whether a thread was deleted on its computer since that computer's snapshot arrived. */
export function useThreadDeletedInShell(ref: ScopedThreadRef | null): boolean {
  const deletedIds = useAtomValue(
    ref ? environmentDeletedThreadIdsAtom(ref.environmentId) : EMPTY_DELETED_THREAD_IDS_ATOM,
  );
  return ref !== null && deletedIds instanceof Set && deletedIds.has(ref.threadId);
}

const deletedThreadKeysForEnvironmentsAtom = Atom.family((key: string) => {
  if (key === "") return Atom.make(EMPTY_DELETED_THREAD_KEYS);
  const environmentIds = key.split("\0") as Array<EnvironmentId>;
  return Atom.make((get) => {
    let deleted: Set<string> | null = null;
    for (const environmentId of environmentIds) {
      const ids = get(environmentDeletedThreadIdsAtom(environmentId));
      if (ids.size === 0) continue;
      deleted ??= new Set<string>();
      for (const threadId of ids) {
        deleted.add(scopedThreadKey(scopeThreadRef(environmentId, threadId)));
      }
    }
    return deleted ?? EMPTY_DELETED_THREAD_KEYS;
  }).pipe(Atom.withLabel(`web-deleted-thread-keys:${key}`));
});

/** Live deletions of threads on the given computers since their snapshots arrived. */
export function useLiveDeletedThreadKeys(environmentIds: ReadonlyArray<EnvironmentId>) {
  const key = useMemo(
    () => (environmentIds.length === 0 ? "" : [...new Set(environmentIds)].sort().join("\0")),
    [environmentIds],
  );
  return useAtomValue(deletedThreadKeysForEnvironmentsAtom(key));
}

/** The family names earlier deletions, the live list supplies any since it was read. */
export function useDeletedFinishedIds(environmentId: EnvironmentId, threadId: ThreadId) {
  const ids = useAtomValue(
    threadFamilies.familyAtom(environmentId, threadId, "newest"),
    (result) => {
      const family: OrchestrationV2ThreadFamily | null = Option.getOrNull(
        AsyncResult.value(result),
      );
      return family?.deletedFinishedIds ?? NO_FINISHED_IDS;
    },
  );
  const live = useAtomValue(environmentShell.stateValueAtom(environmentId), (shell) =>
    shell.status === "live" ? shell.deletedIds : undefined,
  );
  return useMemo(() => {
    if (live && ids.length === 0) return live;
    const deleted = new Set(ids);
    if (live) for (const id of live) deleted.add(id);
    return deleted;
  }, [ids, live]);
}

/** Finished subagents of a chat that ran on another computer; only the chat's records list them. */
export function useRemoteFinishedIds(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ReadonlyArray<ThreadId> {
  return useAtomValue(threadFamilies.familyAtom(environmentId, threadId, "newest"), (result) => {
    const family: OrchestrationV2ThreadFamily | null = Option.getOrNull(AsyncResult.value(result));
    return family?.remoteFinishedIds ?? NO_FINISHED_IDS;
  });
}

const NO_FINISHED_SUBAGENTS_ATOM = Atom.make<ReadonlyArray<OrchestrationV2Subagent>>([]);

/**
 * Every finished subagent of a chat, also from turns that are not loaded, and how far reading them
 * got. Reads nothing for `null`.
 */
export function useFinishedSubagents(ref: ScopedThreadRef | null) {
  const environmentId = ref?.environmentId ?? null;
  const threadId = ref?.threadId ?? null;
  const subagents = useAtomValue(
    environmentId === null || threadId === null
      ? NO_FINISHED_SUBAGENTS_ATOM
      : threadFamilies.finishedSubagentsAtom(environmentId, threadId),
  );
  const read = threadFamilyRead(useThreadFamilyResult(ref, "finished"));
  const readAgain = useCallback(() => {
    if (environmentId !== null && threadId !== null)
      threadFamilies.refresh(appAtomRegistry, environmentId, threadId, "finished");
  }, [environmentId, threadId]);
  // An answer kept from an earlier visit lacks what finished since.
  useEffect(() => {
    if (environmentId === null || threadId === null) return;
    const kept = appAtomRegistry.get(
      threadFamilies.familyAtom(environmentId, threadId, "finished"),
    );
    if (threadFamilyRead(kept) !== "pending") readAgain();
  }, [environmentId, readAgain, threadId]);
  return { subagents, read, readAgain };
}

const EMPTY_THREAD_FAMILY_ATOM = Atom.make(AsyncResult.initial<OrchestrationV2ThreadFamily>());

export function useThreadFamilyResult(ref: ScopedThreadRef | null, part: FamilyPart = "newest") {
  return useAtomValue(
    ref === null
      ? EMPTY_THREAD_FAMILY_ATOM
      : threadFamilies.familyAtom(ref.environmentId, ref.threadId, part),
  );
}

const EMPTY_THREAD_STATE_ATOM = Atom.make(AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE)).pipe(
  Atom.withLabel("web-environment-thread:empty"),
);

export function useEnvironmentThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): EnvironmentThreadState {
  const result = useAtomValue(
    environmentId !== null && threadId !== null
      ? environmentThreads.stateAtom(environmentId, threadId)
      : EMPTY_THREAD_STATE_ATOM,
  );
  const state = Option.getOrElse(
    AsyncResult.value(result),
    () => EMPTY_ENVIRONMENT_THREAD_STATE,
  ) as EnvironmentThreadState;
  return state;
}

const isRunning = (status: string) =>
  status === "preparing" || status === "queued" || status === "starting" || status === "running";

type KeptThreads = ReadonlyMap<EnvironmentId, ReadonlySet<ThreadId>>;

// True once a thread's own stream no longer needs to stay open: it is in sync
// and shows a settled session, or it cannot progress (deleted or failed). A
// stream that is still loading or reconnecting keeps waiting for the stop.
function isDetailDone<E>(result: AsyncResult.AsyncResult<EnvironmentThreadState, E>): boolean {
  if (!AsyncResult.isSuccess(result)) return true;
  const { status, data, error } = result.value;
  if (status === "deleted" || Option.isSome(error)) return true;
  return (
    status === "live" &&
    !Option.exists(data, (thread) => thread.runs.some((run) => isRunning(run.status)))
  );
}

/**
 * Keeps the thread state atom mounted for each running thread in the listed
 * environments. Mount the result; its value is only bookkeeping.
 *
 * The shell and detail streams are independent, so the shell can report a
 * stop before the detail loads or catches up. A stopped thread stays mounted
 * until its own detail is live and shows the stop too. Then the stream closes
 * and saves the settled state to disk.
 */
export function createRunningThreadKeepAliveAtom<E>(input: {
  readonly environmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly threadsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id" | "status">>>;
  readonly stateAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, E>>;
}) {
  // Keeps its identity until a thread starts or stops, so ordinary shell
  // updates do not rebuild the keep-alive set.
  const runningThreadIdsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyArray<ThreadId> = [];
    return Atom.make((get) => {
      const running = get(input.threadsAtom(environmentId)).flatMap((thread) =>
        isRunning(thread.status) ? [thread.id] : [],
      );
      if (arrayElementsEqual(previous, running)) return previous;
      previous = running;
      return running;
    }).pipe(Atom.withLabel(`web-running-thread-ids:${environmentId}`));
  });

  return Atom.make((get): KeptThreads => {
    const previous = Option.getOrUndefined(get.self<KeptThreads>());
    const kept = new Map<EnvironmentId, ReadonlySet<ThreadId>>();
    // An environment that leaves the list is not visited, so its mounts drop.
    for (const environmentId of get(input.environmentIdsAtom)) {
      const threadIds = new Set(get(runningThreadIdsAtom(environmentId)));
      for (const threadId of previous?.get(environmentId) ?? []) {
        if (threadIds.has(threadId)) continue;
        const stateAtom = input.stateAtom(environmentId, threadId);
        // `once`, not `get`: a dependency on a stopped thread would hold its
        // stream open until some other change rebuilds this atom.
        if (isDetailDone(get.once(stateAtom))) continue;
        threadIds.add(threadId);
        // Rebuild when this detail is done, not on each update.
        get.subscribe(stateAtom, (state) => {
          if (isDetailDone(state)) get.refreshSelf();
        });
      }
      for (const threadId of threadIds) get.mount(input.stateAtom(environmentId, threadId));
      kept.set(environmentId, threadIds);
    }
    return kept;
  }).pipe(Atom.withLabel("web-running-thread-keep-alive"));
}

/**
 * Keep-alive only targets desktop-managed local backends (primary and local WSL):
 * local loopback streams preserve instant thread switches without burning wire
 * bandwidth on remote, relay, or SSH-tunnel environments.
 */
export function localKeepAliveEnvironmentIds(
  catalog: EnvironmentCatalogState,
): ReadonlyArray<EnvironmentId> {
  const environmentIds: Array<EnvironmentId> = [];
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    const entry = catalog.entries.get(environmentId);
    if (
      entry !== undefined &&
      (entry.target._tag === "PrimaryConnectionTarget" ||
        isDesktopLocalConnectionTarget(entry.target))
    ) {
      environmentIds.push(environmentId);
    }
  }
  return environmentIds;
}

export function createLocalKeepAliveEnvironmentIdsAtom(
  catalogValueAtom: Atom.Atom<EnvironmentCatalogState>,
) {
  let previous: ReadonlyArray<EnvironmentId> = [];
  return Atom.make((get): ReadonlyArray<EnvironmentId> => {
    const next = localKeepAliveEnvironmentIds(get(catalogValueAtom));
    if (arrayElementsEqual(previous, next)) return previous;
    previous = next;
    return next;
  }).pipe(Atom.withLabel("web-local-keep-alive-environment-ids"));
}

/** Mounted by `RunningThreadKeepAlive` on desktop, for local desktop-managed environments. */
export const runningThreadKeepAliveAtom = createRunningThreadKeepAliveAtom({
  environmentIdsAtom: createLocalKeepAliveEnvironmentIdsAtom(environmentCatalog.catalogValueAtom),
  threadsAtom: environmentThreadShells.environmentThreadsAtom,
  stateAtom: environmentThreads.stateAtom,
});
