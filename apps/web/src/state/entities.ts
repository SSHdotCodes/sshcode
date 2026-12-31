import { useMemo } from "react";
import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentProject,
  EnvironmentThread,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  EMPTY_THREAD_HISTORY_META,
  threadDetailToShell,
  type EnvironmentThreadStatus,
  type ThreadHistoryMeta,
  type WorkingSubagent,
} from "@t3tools/client-runtime/state/threads";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { turnWait, type TurnWait } from "@t3tools/shared/chatControls";
import type { ScopedProjectRef, ScopedThreadRef, ServerConfig } from "@t3tools/contracts";
import type {
  EnvironmentId,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadFamily,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { createKeeper } from "../lib/keepValue";
import { makeThreadLoadFailedAtom } from "../threadSync";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentProjects } from "./projects";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import {
  allEnvironmentShellsBootstrappedAtom,
  environmentShellLoadedAtom,
  environmentShell,
} from "./shell";
import {
  createdChatShellAtom,
  environmentThreadDetails,
  environmentThreadShells,
  threadFamilies,
  projectWorkShells,
  threadPickerShells,
} from "./threads";
import { waitForAtomValue } from "./waitForAtomValue";

const EMPTY_THREAD_REFS: ReadonlyArray<ScopedThreadRef> = Object.freeze([]);
const EMPTY_VISIBLE_TURN_ITEMS: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = Object.freeze([]);

const EMPTY_PROJECT_ATOM = Atom.make<EnvironmentProject | null>(null).pipe(
  Atom.withLabel("web-project:empty"),
);
const SHELL_NOT_LOADED_ATOM = Atom.make(false).pipe(Atom.withLabel("web-shell-loaded:none"));
const EMPTY_THREAD_REFS_ATOM = Atom.make(EMPTY_THREAD_REFS).pipe(
  Atom.withLabel("web-thread-refs:empty"),
);
const EMPTY_THREAD_SHELLS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>(
  Object.freeze([]),
).pipe(Atom.withLabel("web-thread-shells:empty"));
const EMPTY_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null).pipe(
  Atom.withLabel("web-thread-shell:empty"),
);
const EMPTY_THREAD_PROJECTION_ATOM = Atom.make<EnvironmentThread | null>(null).pipe(
  Atom.withLabel("web-thread-projection:empty"),
);
const EMPTY_SERVER_CONFIG_ATOM = Atom.make<ServerConfig | null>(null).pipe(
  Atom.withLabel("web-server-config:empty"),
);
const EMPTY_THREAD_STATUS_ATOM = Atom.make<EnvironmentThreadStatus>("empty").pipe(
  Atom.withLabel("web-thread-status:empty"),
);
const EMPTY_VISIBLE_TURN_ITEMS_ATOM = Atom.make(EMPTY_VISIBLE_TURN_ITEMS).pipe(
  Atom.withLabel("web-thread-visible-turn-items:empty"),
);
const EMPTY_THREAD_HISTORY_ATOM = Atom.make<ThreadHistoryMeta>(EMPTY_THREAD_HISTORY_META).pipe(
  Atom.withLabel("web-thread-history:empty"),
);
const activeEnvironmentIdAtom = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-active-environment-id"),
);

export function useActiveEnvironmentId(): EnvironmentId | null {
  return useAtomValue(activeEnvironmentIdAtom);
}

export function setActiveEnvironmentId(environmentId: EnvironmentId | null): void {
  appAtomRegistry.set(activeEnvironmentIdAtom, environmentId);
}

export function useThreadRefs(): ReadonlyArray<ScopedThreadRef> {
  return useAtomValue(environmentThreadShells.threadRefsAtom);
}

export function useEnvironmentThreadRefs(
  environmentId: EnvironmentId | null,
): ReadonlyArray<ScopedThreadRef> {
  return useAtomValue(
    environmentId === null
      ? EMPTY_THREAD_REFS_ATOM
      : environmentThreadShells.environmentThreadRefsAtom(environmentId),
  );
}

export function useProjects(): ReadonlyArray<EnvironmentProject> {
  return useAtomValue(environmentProjects.projectsAtom);
}

/** Projects the legacy sidebar lists: one holding nothing but bot home chats stays out. */
const sidebarProjectsAtom = (() => {
  let previous: ReadonlyArray<EnvironmentProject> = [];
  return Atom.make((get): ReadonlyArray<EnvironmentProject> => {
    const projects = get(environmentProjects.projectsAtom);
    const next = projects.filter(
      (project) =>
        !get(environmentThreadShells.hiddenOnlyProjectIdsAtom(project.environmentId)).has(
          project.id,
        ),
    );
    if (next.length === projects.length) return (previous = projects);
    if (next.length === previous.length && next.every((project, i) => project === previous[i])) {
      return previous;
    }
    return (previous = next);
  }).pipe(Atom.withLabel("sidebar-projects"));
})();

export function useSidebarProjects(): ReadonlyArray<EnvironmentProject> {
  return useAtomValue(sidebarProjectsAtom);
}

export function useServerConfig(environmentId: EnvironmentId | null): ServerConfig | null {
  return useAtomValue(
    environmentId === null
      ? EMPTY_SERVER_CONFIG_ATOM
      : serverEnvironment.configValueAtom(environmentId),
  );
}

export function useServerConfigs(): ReadonlyMap<EnvironmentId, ServerConfig> {
  return useAtomValue(environmentServerConfigsAtom);
}

/** One answer from the computers' settings; the caller redraws only when the answer changes. */
export function useServerConfigsValue<A>(
  select: (configs: ReadonlyMap<EnvironmentId, ServerConfig>) => A,
): A {
  return useAtomValue(environmentServerConfigsAtom, select);
}

/** Every thread shell. Pass `enabled: false` to read a stable empty list and
    skip re-rendering on each shell update while the caller does not need them. */
export function useThreadShells(
  enabled = true,
  includeIdleSubagents = false,
): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(
    enabled
      ? (includeIdleSubagents ? threadPickerShells : environmentThreadShells).threadShellsAtom
      : EMPTY_THREAD_SHELLS_ATOM,
  );
}

/**
 * Chats without their subagents, archived ones included. Most rows are subagents and most
 * updates come from them, so a view that never shows one stays still while they work.
 */
export function useTopLevelThreadShells(enabled = true): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(
    enabled ? environmentThreadShells.topLevelThreadShellsAtom : EMPTY_THREAD_SHELLS_ATOM,
  );
}

export function useAllEnvironmentShellsBootstrapped(): boolean {
  return useAtomValue(allEnvironmentShellsBootstrappedAtom);
}

/** Whether one machine's chat list has arrived, whatever the others are doing. */
export function useEnvironmentShellLoaded(environmentId: EnvironmentId | null): boolean {
  const atom = useMemo(
    () =>
      environmentId === null ? SHELL_NOT_LOADED_ATOM : environmentShellLoadedAtom(environmentId),
    [environmentId],
  );
  return useAtomValue(atom);
}

/** `withLastWork` adds the idle subagents that can be a project's last work. */
export function useThreadShellsForProjectRefs(
  refs: ReadonlyArray<ScopedProjectRef>,
  withLastWork = false,
): ReadonlyArray<EnvironmentThreadShell> {
  const shells = withLastWork ? projectWorkShells : environmentThreadShells;
  return useAtomValue(shells.threadShellsForProjectRefsAtom(refs));
}

/** Load a project's last work, idle subagents included, before an action that goes on from it. */
export async function loadProjectThreadShells(ref: ScopedProjectRef) {
  const state = appAtomRegistry.get(environmentShell.stateValueAtom(ref.environmentId));
  if (
    state.generation > 0 &&
    state.snapshot._tag === "Some" &&
    state.snapshot.value.idleAppOwnedSubagentsOmitted === true
  ) {
    // If the optional read fails or is interrupted, use the shells already available.
    await Effect.runPromiseExit(
      AtomRegistry.getResult(
        appAtomRegistry,
        threadFamilies.projectsFamilyAtom(ref.environmentId),
        {
          suspendOnWaiting: true,
        },
      ),
    );
  }
  return appAtomRegistry.get(projectWorkShells.threadShellsForProjectRefsAtom([ref]));
}

export function useProject(ref: ScopedProjectRef | null): EnvironmentProject | null {
  return useAtomValue(ref === null ? EMPTY_PROJECT_ATOM : environmentProjects.projectAtom(ref));
}

/**
 * The chat's running turn while it only waits (see `turnWait`). Selects primitives, so the
 * caller re-renders when the wait starts, ends or changes, not on every shell update.
 */
export function useThreadTurnWait(ref: ScopedThreadRef | null): TurnWait | null {
  const atom =
    ref === null ? EMPTY_THREAD_SHELL_ATOM : environmentThreadShells.threadShellAtom(ref);
  const waitOf = (shell: EnvironmentThreadShell | null) =>
    shell === null ? null : turnWait(shell.source);
  const subagents = useAtomValue(atom, (shell) => waitOf(shell)?.subagents ?? -1);
  const endsAtMs = useAtomValue(atom, (shell) => waitOf(shell)?.endsAtMs ?? null);
  const sinceMs = useAtomValue(atom, (shell) => waitOf(shell)?.sinceMs ?? null);
  return useMemo(
    () => (subagents < 0 ? null : { subagents, endsAtMs, sinceMs }),
    [subagents, endsAtMs, sinceMs],
  );
}

export function useThreadShell(
  ref: ScopedThreadRef | null,
  loadMissing = false,
): EnvironmentThreadShell | null {
  return useShellOrDetail(
    ref === null ? EMPTY_THREAD_SHELL_ATOM : environmentThreadShells.threadShellAtom(ref),
    ref,
    loadMissing,
  );
}

/** A read mark can change an unread reply or dismiss a snooze wake. ChatReadMark
 * follows every other mid-turn visit directly, independently of the list and open chat. */
const visitAffectsDisplay = (shell: EnvironmentThreadShell) =>
  shell.latestRun?.completedAt != null || shell.snoozedUntil != null;

const apartFromProgress = (shell: EnvironmentThreadShell) => ({
  ...shell,
  lastVisitedAt: visitAffectsDisplay(shell) ? shell.lastVisitedAt : null,
  updatedAt: null,
  itemCount: 0,
  visibleItemCount: 0,
  runtime: { ...shell.runtime, updatedAt: null },
  source: {
    ...shell.source,
    lastVisitedAt: visitAffectsDisplay(shell) ? shell.source.lastVisitedAt : null,
    updatedAt: null,
    itemCount: 0,
    visibleItemCount: 0,
    currentStep: null,
    replyPreview: null,
  },
});

function onlyProgressChanged(kept: EnvironmentThreadShell, next: EnvironmentThreadShell) {
  return (
    kept.runtime?.status === "running" &&
    next.runtime?.status === "running" &&
    Equal.equals(apartFromProgress(kept), apartFromProgress(next))
  );
}

const steadyThreadShellAtom = Atom.family((key: string) => {
  const keep = createKeeper<EnvironmentThreadShell | null>(
    (kept, next) =>
      kept === next || (kept !== null && next !== null && onlyProgressChanged(kept, next)),
  );
  return Atom.map(environmentThreadShells.threadShellAtom(parseThreadKey(key)), keep);
});

// Comparisons combine several chats. Older servers may sort by updatedAt or signal a wait
// through the step itself. Those changes still belong to the list.
function readsOwnProgress(shell: EnvironmentThreadShell) {
  return (
    shell.runtime?.status === "running" &&
    shell.source.comparison == null &&
    shell.latestRun?.startedAt != null &&
    turnWait(shell.source) === null
  );
}

function useThreadList(
  list: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>,
  skipProgress: ((shell: EnvironmentThreadShell) => boolean) | null,
) {
  const steady = useMemo(() => {
    if (!skipProgress) return list;
    // Compare adjacent updates, even when we keep showing the same list. Comparing with
    // the displayed rows would recheck every chat that has made progress since it drew.
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    let shown = previous;
    return Atom.map(list, (next) => {
      // A row has already drawn its latest step. Don't send it through the list
      // again just because another chat finished or asked a question.
      if (previous.length !== next.length) {
        shown = next;
      } else {
        let changed: EnvironmentThreadShell[] | undefined;
        for (let index = 0; index < next.length; index++) {
          const shell = previous[index]!;
          const current = next[index]!;
          if (shell === current) continue;
          if (skipProgress(shell) && skipProgress(current) && onlyProgressChanged(shell, current))
            continue;
          changed ??= shown.slice();
          changed[index] = current;
        }
        if (changed) shown = changed;
      }
      previous = next;
      return shown;
    });
  }, [list, skipProgress]);
  return useAtomValue(steady);
}

/** Top-level chats and subagents with attention marks. Classic rows read progress separately. */
export function useAttentionThreadShells(separateProgress = false) {
  return useThreadList(
    environmentThreadShells.attentionThreadShellsAtom,
    separateProgress ? readsOwnProgress : null,
  );
}

// The palette shows status, not the current step. Without a user message its project and
// chat order can still depend on updatedAt, including the subagents in Open beside.
function paletteIgnoresProgress(shell: EnvironmentThreadShell) {
  return shell.latestUserMessageAt !== null && readsOwnProgress(shell);
}

export function useCommandPaletteThreadShells() {
  return useThreadList(environmentThreadShells.threadShellsAtom, paletteIgnoresProgress);
}

/** Preserve changes the list projects onto a row during a drag, settle or snooze. */
export function useSidebarRowThread(listed: EnvironmentThreadShell, separateProgress: boolean) {
  const current = useAtomValue(
    separateProgress && readsOwnProgress(listed)
      ? environmentThreadShells.threadShellAtom({
          environmentId: listed.environmentId,
          threadId: listed.id,
        })
      : EMPTY_THREAD_SHELL_ATOM,
  );
  return current && current !== listed && onlyProgressChanged(listed, current) ? current : listed;
}

/**
 * A chat's row for the open chat, which reads most of it. While an agent works, a new step alone
 * hands back the same row, with its counts, time and read mark as they last were.
 * Once the chat stops, the row is exact.
 */
export function useSteadyThreadShell(
  ref: ScopedThreadRef | null,
  loadMissing = false,
): EnvironmentThreadShell | null {
  return useShellOrDetail(
    ref === null ? EMPTY_THREAD_SHELL_ATOM : steadyThreadShellAtom(threadKey(ref)),
    ref,
    loadMissing,
  );
}

function useShellOrDetail(
  shellAtom: Atom.Atom<EnvironmentThreadShell | null>,
  ref: ScopedThreadRef | null,
  loadMissing: boolean,
): EnvironmentThreadShell | null {
  const shell = useAtomValue(shellAtom);
  const detail = useThreadProjection(loadMissing && shell === null ? ref : null);
  return useMemo(
    () =>
      shell ?? (ref && detail ? threadDetailToShell(ref.environmentId, detail.projection) : null),
    [shell, ref, detail],
  );
}

const linkSourceShellAtom = Atom.family((key: string) =>
  Atom.map(environmentThreadShells.threadShellAtom(parseThreadKey(key)), (shell) =>
    shell?.threadLink === undefined ? null : shell,
  ),
);

/** An ordinary chat header subscribes only while its chat belongs to a link. */
export function useLinkSourceShell(ref: ScopedThreadRef | null): EnvironmentThreadShell | null {
  return useAtomValue(ref === null ? EMPTY_THREAD_SHELL_ATOM : linkSourceShellAtom(threadKey(ref)));
}

const linkedThreadShellAtom = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get) => {
    const shell = get(environmentThreadShells.threadShellAtom(ref));
    if (shell !== null) return shell;
    const state = get(environmentShell.stateValueAtom(ref.environmentId));
    if (
      state.snapshot._tag === "None" ||
      (state.snapshot.value.idleAppOwnedSubagentsOmitted !== true &&
        state.snapshot.value.idleSubagentsOmitted !== true)
    )
      return null;
    const row = get(createdChatShellAtom(ref));
    return row?.archivedAt === null && row.deletedAt === null
      ? presentThreadShell(ref.environmentId, row)
      : null;
  });
});

/** Read only the linked shell when the target belongs to a family elsewhere in the list. */
export function useLinkedThreadShell(ref: ScopedThreadRef | null): EnvironmentThreadShell | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_SHELL_ATOM : linkedThreadShellAtom(threadKey(ref)),
  );
}

export function useChildThreadInputs(ref: ScopedThreadRef | null) {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_SHELLS_ATOM : environmentThreadShells.childThreadInputsAtom(ref),
  );
}

const NO_WORKING_SUBAGENTS_ATOM = Atom.make<ReadonlyArray<WorkingSubagent>>([]);

/** The subagents of a lead that have work left, wherever they run. */
export function useWorkingSubagents(lead: ScopedThreadRef | null): ReadonlyArray<WorkingSubagent> {
  return useAtomValue(
    lead === null ? NO_WORKING_SUBAGENTS_ATOM : environmentThreadShells.workingSubagentsAtom(lead),
  );
}

const identity = <T>(value: T) => value;

export function useThreadProjection(
  ref: ScopedThreadRef | null,
  select: (value: EnvironmentThread | null) => EnvironmentThread | null = identity,
): EnvironmentThread | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_PROJECTION_ATOM : environmentThreadDetails.threadAtom(ref),
    select,
  );
}

function partAtom<Whole, Part>(whole: Atom.Atom<Whole | null>, select: (whole: Whole) => Part) {
  const keep = createKeeper<Part | null>();
  return Atom.make((get): Part | null => {
    const value = get(whole);
    return keep(value === null ? null : select(value));
  });
}

/**
 * One part of a chat's row, such as its branch. A working chat's whole row changes several times
 * a second. `select` returns a value or a flat object of them, and must be the same function on
 * every render.
 */
export function useThreadShellPart<Part>(
  ref: ScopedThreadRef | null,
  select: (shell: EnvironmentThreadShell) => Part,
): Part | null {
  const key = ref === null ? null : threadKey(ref);
  const atom = useMemo(
    () =>
      partAtom(
        key === null
          ? EMPTY_THREAD_SHELL_ATOM
          : environmentThreadShells.threadShellAtom(parseThreadKey(key)),
        select,
      ),
    [key, select],
  );
  return useAtomValue(atom);
}

/** One part of an open chat, read like `useThreadShellPart`. The whole changes as text streams. */
export function useThreadProjectionPart<Part>(
  ref: ScopedThreadRef | null,
  select: (projection: EnvironmentThread["projection"]) => Part,
): Part | null {
  const key = ref === null ? null : threadKey(ref);
  const atom = useMemo(
    () =>
      partAtom(
        key === null
          ? EMPTY_THREAD_PROJECTION_ATOM
          : environmentThreadDetails.threadAtom(parseThreadKey(key)),
        (thread: EnvironmentThread) => select(thread.projection),
      ),
    [key, select],
  );
  return useAtomValue(atom);
}

export function useThreadStatus(ref: ScopedThreadRef | null): EnvironmentThreadStatus {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_STATUS_ATOM : environmentThreadDetails.statusAtom(ref),
  );
}

const threadLoadFailedAtom = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return makeThreadLoadFailedAtom({
    error: environmentThreadDetails.errorAtom(ref),
    status: environmentThreadDetails.statusAtom(ref),
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-thread-load-failed:${key}`));
});
const NEVER_FAILED_ATOM = Atom.make(false).pipe(Atom.withLabel("web-thread-load-failed:empty"));

/** Whether the messages of a chat could not be loaded, until a later try brings them. */
export function useThreadLoadFailed(ref: ScopedThreadRef | null): boolean {
  return useAtomValue(ref === null ? NEVER_FAILED_ATOM : threadLoadFailedAtom(threadKey(ref)));
}

export function useThreadHistory(ref: ScopedThreadRef | null): ThreadHistoryMeta {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_HISTORY_ATOM : environmentThreadDetails.historyAtom(ref),
  );
}

export function resolveThreadDetailRef(
  ref: ScopedThreadRef | null,
  options: {
    shellExists: boolean;
    waitForShell: boolean;
  },
): ScopedThreadRef | null {
  return ref !== null && (!options.waitForShell || options.shellExists) ? ref : null;
}

/** Draft IDs are reserved locally. Neither lookup may load detail before creation. */
export function useThreadBootstrap(
  ref: ScopedThreadRef | null,
  options: { readonly waitForShell: boolean },
) {
  const shell = useSteadyThreadShell(ref, !options.waitForShell);
  return {
    shell,
    detailRef: resolveThreadDetailRef(ref, {
      shellExists: shell !== null,
      waitForShell: options.waitForShell,
    }),
  };
}

export function useThreadVisibleTurnItems(
  ref: ScopedThreadRef | null,
  select: (
    value: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  ) => ReadonlyArray<OrchestrationV2ProjectedTurnItem> = identity,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  return useAtomValue(
    ref === null
      ? EMPTY_VISIBLE_TURN_ITEMS_ATOM
      : environmentThreadDetails.visibleTurnItemsAtom(ref),
    select,
  );
}

export function readProject(ref: ScopedProjectRef): EnvironmentProject | null {
  return appAtomRegistry.get(environmentProjects.projectAtom(ref));
}

export function readProjects(): ReadonlyArray<EnvironmentProject> {
  return appAtomRegistry.get(environmentProjects.projectsAtom);
}

/** Resolves when the project event reaches the live client store. */
export function waitForProject(
  ref: ScopedProjectRef,
  timeoutMs = 10_000,
): Promise<EnvironmentProject> {
  const current = readProject(ref);
  if (current !== null) return Promise.resolve(current);

  return new Promise((resolve, reject) => {
    let unsubscribe: (() => void) | null = null;
    const timeout = setTimeout(() => {
      unsubscribe?.();
      reject(new Error("The project did not appear in the desktop app."));
    }, timeoutMs);
    const finish = (project: EnvironmentProject | null) => {
      if (project === null) return;
      clearTimeout(timeout);
      unsubscribe?.();
      resolve(project);
    };
    unsubscribe = appAtomRegistry.subscribe(environmentProjects.projectAtom(ref), finish);
    finish(readProject(ref));
  });
}

/**
 * Resolves once a deleted project leaves the live client store. The delete
 * command returns before the shell stream does, so anything that picks a
 * project in between (the index route's draft landing) still sees it.
 */
export function waitForProjectRemoval(ref: ScopedProjectRef, timeoutMs = 5_000): Promise<boolean> {
  return waitForAtomValue({
    registry: appAtomRegistry,
    atom: environmentProjects.projectAtom(ref),
    predicate: (project) => project === null,
    timeoutMs,
  });
}

export function readThreadShell(ref: ScopedThreadRef): EnvironmentThreadShell | null {
  return appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
}

/**
 * How many subagents an open chat has started, as far as this app has heard; 0 while its content
 * is not loaded. The content names those of its newest turns, the list beside it the others.
 */
export function readSubagentCount(ref: ScopedThreadRef): number {
  const detail = appAtomRegistry.get(environmentThreadDetails.threadAtom(ref));
  if (detail === null) return 0;
  // One that was woken again is recorded again.
  const ids = new Set<string>(
    detail.projection.subagents.flatMap(({ childThreadId }) => childThreadId ?? []),
  );
  const family = threadFamilies.familyAtom(ref.environmentId, ref.threadId, "newest");
  const listed: OrchestrationV2ThreadFamily | null = appAtomRegistry.getNodes().has(family)
    ? Option.getOrNull(AsyncResult.value(appAtomRegistry.get(family)))
    : null;
  for (const id of listed?.olderFinishedIds ?? []) ids.add(id);
  for (const id of listed?.remoteFinishedIds ?? []) ids.add(id);
  for (const { id, lineage } of listed?.threads ?? []) {
    if (lineage.parentThreadId === ref.threadId) ids.add(id);
  }
  return ids.size;
}

export function waitForThreadShell(
  ref: ScopedThreadRef,
  timeoutMs = 5_000,
  predicate: (thread: EnvironmentThreadShell | null) => boolean = (thread) => thread !== null,
): Promise<boolean> {
  return waitForAtomValue({
    registry: appAtomRegistry,
    atom: environmentThreadShells.threadShellAtom(ref),
    predicate,
    timeoutMs,
  });
}

/** Whether the environment hosts preview tabs in its own browser (`runtime: "server"`),
    so clients without Electron can still use the Browser panel. */
export function useEnvironmentSupportsServerBrowser(environmentId: EnvironmentId | null): boolean {
  const configs = useServerConfigs();
  return (
    environmentId !== null &&
    configs.get(environmentId)?.environment.capabilities.serverBrowser === true
  );
}

export function readEnvironmentSupportsServerBrowser(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .serverBrowser === true
  );
}

export function readEnvironmentSupportsTitleRegeneration(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadTitleRegeneration === true
  );
}

/** Whether the environment's server understands thread.pin/unpin.
    Same version-skew contract as settlement. */
export function readEnvironmentSupportsPinning(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadPinning === true
  );
}

/** Whether the environment's server understands thread.pin.reorder (and
    orderKey on thread.pin). Same version-skew contract as settlement. */
export function readEnvironmentSupportsPinReorder(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadPinReorder === true
  );
}

/** Whether the environment's server understands thread.auto-settle.set.
    Same version-skew contract as settlement. */
export function readEnvironmentSupportsAutoSettleOptOut(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadAutoSettleOptOut === true
  );
}

/** Whether the environment's server keeps a chat's notifications muted, phone alerts included.
    Same version-skew contract as settlement. */
export function readEnvironmentSupportsNotificationMute(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadNotificationMute === true
  );
}

export function readEnvironmentSupportsActiveReorder(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadActiveReorder === true
  );
}

/** Whether the environment's server understands thread.settle/unsettle.
    False for pre-settlement servers (capability defaults false on decode),
    so clients under version skew fall back instead of erroring. */
export function readEnvironmentSupportsSettlement(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadSettlement === true
  );
}

/** Whether the environment's server understands thread.snooze/unsnooze.
    Same version-skew contract as settlement. */
export function readEnvironmentSupportsSnooze(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadSnooze === true
  );
}

/** Whether the environment's server understands thread.visit/mark-unread and
    projects lastVisitedAt on thread shells. Same version-skew contract as
    settlement: against older servers, clients keep the browser-local visited
    state instead. */
export function readEnvironmentSupportsVisitedTracking(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadVisitedTracking === true
  );
}

export function readEnvironmentThreadRefs(
  environmentId: EnvironmentId,
): ReadonlyArray<ScopedThreadRef> {
  return appAtomRegistry.get(environmentThreadShells.environmentThreadRefsAtom(environmentId));
}

export function readThreadShells(): ReadonlyArray<EnvironmentThreadShell> {
  return appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
}

/** Every connected computer's config, read once rather than subscribed to. */
export function readServerConfigs(): ReadonlyMap<EnvironmentId, ServerConfig> {
  return appAtomRegistry.get(environmentServerConfigsAtom);
}
