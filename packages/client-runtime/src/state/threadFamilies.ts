import {
  ORCHESTRATION_V2_WS_METHODS,
  EnvironmentId,
  isHelperThreadId,
  isLiveSubagentShell,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { DayThread } from "../dayActivity.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import { EnvironmentRpcUnavailableError, request } from "../rpc/client.ts";
import { arrayElementsEqual } from "./entities.ts";
import { presentThreadShell } from "./models.ts";
import { createEnvironmentQueryAtomFamily } from "./runtime.ts";
import type { EnvironmentShellState } from "./shell.ts";
import {
  applyThreadDecoration,
  omittedShellDecorations,
  omittedShellDecorationSequence,
  type OmittedShellDecorations,
  threadArrayIndexMap,
  withFamilyThreads,
} from "./shellReducer.ts";

/**
 * The whole family of a thread, that thread with only the parents above it, or what a view of it
 * starts with: the parents, its working subagents, the newest finished ones and the others' ids.
 * Or no rows but the thread's own records of every finished subagent (`finished`).
 * Of every family together: when each subagent ran in the last day, or each project's newest rows.
 */
const FamilyPart = Schema.Literals(["all", "parents", "newest", "finished", "day", "projects"]);
export type FamilyPart = typeof FamilyPart.Type;
const FamilyKeyJson = Schema.fromJsonString(
  Schema.Tuple([EnvironmentId, Schema.NullOr(ThreadId), FamilyPart]),
);
const decodeFamilyKey = Schema.decodeSync(FamilyKeyJson);
const encodeFamilyKey = Schema.encodeSync(FamilyKeyJson);

const EMPTY_FAMILY: OrchestrationV2ThreadFamily = { snapshotSequence: 0, threads: [] };
const EMPTY_MOUNTS: ReadonlyMap<string, number> = new Map();
const NO_THREAD_IDS: ReadonlyArray<ThreadId> = [];
const NO_SUBAGENTS: ReadonlyArray<OrchestrationV2Subagent> = [];
const AUTOMATIC_RETRY_DELAYS = ["1 second", "3 seconds", "10 seconds"] as const;
// Generation 0 is the cached shell from before this session's first authoritative snapshot. A read
// for it would be thrown away once that snapshot lands, so it waits instead.
const AWAITING_AUTHORITATIVE_SHELL = AsyncResult.initial<never, never>(true);

/** Whether a family read can decide anything yet. Only a settled read can prove a thread is gone. */
export type ThreadFamilyRead = "pending" | "failed" | "settled";

export function threadFamilyRead(
  result: AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>,
): ThreadFamilyRead {
  // A failure whose retry is in flight is pending, so callers do not restart that retry.
  if (result.waiting) return "pending";
  if (AsyncResult.isFailure(result)) return "failed";
  return AsyncResult.isSuccess(result) ? "settled" : "pending";
}

/**
 * Family rows the shell does not have. A shell row is at least as new as any family copy, since
 * shell deltas carry every change; a family copy read before the shell removed that thread is
 * stale.
 */
export function threadFamilyRowsMissingFromShell(input: {
  readonly shellThreads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly families: ReadonlyArray<OrchestrationV2ThreadFamily>;
  readonly removedAt: ReadonlyMap<ThreadId, number>;
}): ReadonlyArray<OrchestrationV2ThreadShell> {
  if (input.families.length === 0) return [];
  const present = threadArrayIndexMap(input.shellThreads);
  const missing = new Map<ThreadId, { thread: OrchestrationV2ThreadShell; sequence: number }>();
  for (const family of input.families) {
    for (const thread of family.threads) {
      if (present.has(thread.id)) continue;
      if ((input.removedAt.get(thread.id) ?? -1) >= family.snapshotSequence) continue;
      if ((missing.get(thread.id)?.sequence ?? -1) >= family.snapshotSequence) continue;
      missing.set(thread.id, { thread, sequence: family.snapshotSequence });
    }
  }
  return Array.from(missing.values(), ({ thread }) => thread);
}

type DayRuns = ReadonlyArray<DayThread & { readonly id: ThreadId }>;
const NO_DAY_RUNS: DayRuns = [];

const dayRunsOf = (environmentId: EnvironmentId, family: OrchestrationV2ThreadFamily): DayRuns =>
  family.runs === undefined
    ? // A server from before `ranSince` sent every row.
      family.threads.map((thread) => presentThreadShell(environmentId, thread))
    : family.runs.flatMap((run) =>
        isHelperThreadId(run.id)
          ? []
          : [
              {
                id: run.id,
                environmentId,
                providerInstanceId: run.providerInstanceId,
                lineage: { relationshipToParent: "subagent" as const },
                createdAt: DateTime.formatIso(run.startedAt),
                latestUserMessageAt: null,
                latestRun: {
                  requestedAt: null,
                  startedAt: DateTime.formatIso(run.startedAt),
                  completedAt:
                    run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
                },
                runtime: null,
              },
            ],
      );

const familyReadDecorationSeq = new WeakMap<OrchestrationV2ThreadFamily, number>();

function applyOmittedDecorationsToFamily(
  family: OrchestrationV2ThreadFamily,
  decorations: OmittedShellDecorations,
  startedAtSequence: number,
): OrchestrationV2ThreadFamily {
  if (decorations.sequence <= startedAtSequence || family.threads.length === 0) return family;
  let changed = false;
  const threads = family.threads.map((thread) => {
    const entry = decorations.entries.get(thread.id);
    if (entry === undefined || entry.sequence <= startedAtSequence) return thread;
    const patched = applyThreadDecoration(thread, entry.thread);
    if (patched !== thread) changed = true;
    return patched;
  });
  return changed ? { ...family, threads } : family;
}

/** A thread and every parent above it that the shell left out too. */
const readThreadWithParents = Effect.fn("ThreadFamilies.readWithParents")(function* (
  threadId: ThreadId,
  shell: OrchestrationV2ShellSnapshot | null,
) {
  const known = new Set(shell?.threads.map((thread) => thread.id));
  const threads: OrchestrationV2ThreadShell[] = [];
  let next: ThreadId | null = threadId;
  while (next !== null && !known.has(next)) {
    known.add(next);
    const thread: OrchestrationV2ThreadShell | null = yield* request(
      ORCHESTRATION_V2_WS_METHODS.getThreadShell,
      { threadId: next },
    );
    if (thread === null) break;
    threads.push(thread);
    const lineage: OrchestrationV2ThreadShell["lineage"] = thread.lineage;
    next =
      lineage.relationshipToParent === "subagent" && lineage.parentEnvironmentId === undefined
        ? lineage.parentThreadId
        : null;
  }
  return { snapshotSequence: shell?.snapshotSequence ?? 0, threads };
});

/**
 * Shells that omit idle subagent children (`omitIdleSubagents`) leave those rows to thread
 * families: the active subagent tree that shares a thread's `lineage.rootThreadId`. A view, or a
 * queued message, mounts the family it needs. Reads are shared for a shell generation. Family
 * rows merge behind shell rows and are never persisted. Shell deltas still carry every change,
 * so a changed child always arrives as a shell row, which wins.
 */
export function createThreadFamilyAtoms<R, ER, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  shellStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentShellState, E>>,
  options?: {
    /**
     * Fills a gap above a live child with just the missing parents. A family can hold thousands of
     * finished subagents, and decoding them all stops a phone for a second.
     */
    readonly readMissingParentsOnly?: boolean;
  },
) {
  const shellStateValue = (state: AsyncResult.AsyncResult<EnvironmentShellState, E>) =>
    Option.getOrNull(AsyncResult.value(state));
  const generationAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => shellStateValue(get(shellStateAtom(environmentId)))?.generation ?? 0).pipe(
      Atom.withLabel(`environment-shell-generation:${environmentId}`),
    ),
  );
  const omittedDecorationsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const state = shellStateValue(get(shellStateAtom(environmentId)));
      return omittedShellDecorations(state ? Option.getOrNull(state.snapshot) : null);
    }).pipe(Atom.withLabel(`environment-shell-omitted-decorations:${environmentId}`)),
  );

  // The generation is part of the key, so a read from before the latest authoritative snapshot is
  // never used again, even while a new read is pending or failed. Incremental reconnects reuse a
  // settled read in the same shell generation; shell deltas and omitted decoration patches keep
  // rows current without re-fetching the entire family on every socket blip.
  const familyQueryAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:thread-family",
    staleTimeMs: Number.POSITIVE_INFINITY,
    // Family mounts and missing-ancestor recovery own their failure retries.
    revalidateOnMount: false,
    // Only skip reconnect revalidation when the server advertises a decoration journal
    // (`decorationCursor`), so older servers without it still refresh omitted rows.
    revalidateOnReconnect: ({ environmentId, registry }) => {
      const state = shellStateValue(registry.get(shellStateAtom(environmentId)));
      return Option.getOrNull(state?.snapshot ?? Option.none())?.decorationCursor !== undefined
        ? "never"
        : "always";
    },
    // A lead can own thousands of past subagents; coming back to it within minutes reads nothing.
    idleTtlMs: 10 * 60_000,
    execute: Effect.fn("ThreadFamilies.read")(function* (input: {
      readonly threadId: ThreadId | null;
      readonly generation: number;
      readonly part: FamilyPart;
    }) {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const registry = yield* AtomRegistry.AtomRegistry;
      const session = yield* SubscriptionRef.get(supervisor.session);
      if (Option.isNone(session)) {
        return yield* new EnvironmentRpcUnavailableError({
          environmentId: supervisor.target.environmentId,
          message: "The computer has no session.",
        });
      }
      const currentShell = shellStateValue(
        registry.get(shellStateAtom(supervisor.target.environmentId)),
      );
      const startedAtDecorationSeq = omittedShellDecorationSequence(
        currentShell ? Option.getOrNull(currentShell.snapshot) : null,
      );
      // A config failure fails the read: an empty family would read as "the thread is gone".
      const config = yield* session.value.initialConfig;
      // Servers without families send every child in the shell, so absent means gone.
      if (config.shellThreadFamilies !== true) return EMPTY_FAMILY;
      if (input.threadId === null && config.shellAppOwnedSubagentOmission !== true) {
        return EMPTY_FAMILY;
      }
      const readFamily = request(
        ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
        input.threadId === null
          ? {
              all: true,
              ...(input.part === "day"
                ? // An hour more than the day shown, which starts on a full hour.
                  {
                    ranSince: DateTime.formatIso(
                      DateTime.subtract(yield* DateTime.now, { hours: 25 }),
                    ),
                  }
                : input.part === "projects"
                  ? { newestOfProjects: true }
                  : {}),
            }
          : {
              threadId: input.threadId,
              ...(input.part === "newest" || input.part === "finished"
                ? { [input.part]: true }
                : {}),
            },
      );
      const snapshot = currentShell ? Option.getOrNull(currentShell.snapshot) : null;
      const family = yield* input.part === "parents" && input.threadId !== null
        ? readThreadWithParents(input.threadId, snapshot).pipe(
            // Servers from before `getThreadShell` only know whole families.
            Effect.catchDefect(() => readFamily),
          )
        : readFamily;
      familyReadDecorationSeq.set(family, startedAtDecorationSeq);
      return family;
    }),
  });
  const queryFor = (
    environmentId: EnvironmentId,
    threadId: ThreadId | null,
    generation: number,
    part: FamilyPart = "all",
  ) => familyQueryAtom({ environmentId, input: { threadId, generation, part } });

  const familyAtom = Atom.family((key: string) => {
    const [environmentId, threadId, part] = decodeFamilyKey(key);
    return Atom.make((get) => {
      const generation = get(generationAtom(environmentId));
      if (generation === 0) return AWAITING_AUTHORITATIVE_SHELL;
      const result = get(queryFor(environmentId, threadId, generation, part));
      const decorations = get(omittedDecorationsAtom(environmentId));
      if (decorations === undefined || !AsyncResult.isSuccess(result)) return result;
      const startedAtSeq = familyReadDecorationSeq.get(result.value) ?? 0;
      const patched = applyOmittedDecorationsToFamily(result.value, decorations, startedAtSeq);
      return patched === result.value
        ? result
        : AsyncResult.success(patched, {
            waiting: result.waiting,
            timestamp: result.timestamp,
          });
    }).pipe(Atom.withLabel(`environment-thread-family:${key}`));
  });
  const familyKey = (
    environmentId: EnvironmentId,
    threadId: ThreadId | null,
    part: FamilyPart = "all",
  ) => encodeFamilyKey([environmentId, threadId, part]);
  const gapPart: FamilyPart = options?.readMissingParentsOnly === true ? "parents" : "all";

  /** Reads the current generation's family again, so a failed read does not last the session. */
  const refresh = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
    part: FamilyPart = "all",
  ) => {
    const generation = registry.get(generationAtom(environmentId));
    if (generation !== 0) registry.refresh(queryFor(environmentId, threadId, generation, part));
  };

  const mountsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(EMPTY_MOUNTS).pipe(
      Atom.keepAlive,
      Atom.withLabel(`environment-thread-family-mounts:${environmentId}`),
    ),
  );

  /** Keeps a thread's family, or a part of it, in the merged rows until the release runs. */
  const mount = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
    part: FamilyPart = "all",
  ): (() => void) => {
    const atom = mountsAtom(environmentId);
    const mounts = registry.get(atom);
    const key = familyKey(environmentId, threadId, part);
    registry.set(atom, new Map(mounts).set(key, (mounts.get(key) ?? 0) + 1));
    // Mounting again after a failure retries instead of keeping the failure until reconnect.
    if (threadFamilyRead(registry.get(familyAtom(key))) === "failed") {
      refresh(registry, environmentId, threadId, part);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = new Map(registry.get(atom));
      const count = (next.get(key) ?? 0) - 1;
      if (count > 0) next.set(key, count);
      else next.delete(key);
      registry.set(atom, next);
    };
  };

  // A child can wake after the snapshot without changing its idle ancestors. Recover the
  // missing links for request propagation and the Discord list from just that child's family.
  // Keyed by what has to be read: the family's root, or the missing parent itself.
  const omittedThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const state = shellStateValue(get(shellStateAtom(environmentId)));
      const snapshot = state && Option.getOrNull(state.snapshot);
      return snapshot?.idleAppOwnedSubagentsOmitted || snapshot?.idleSubagentsOmitted
        ? snapshot.threads
        : null;
    }),
  );
  const removedAtAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => shellStateValue(get(shellStateAtom(environmentId)))?.removedAt),
  );
  const missingParentsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const roots = new Map<ThreadId, Set<ThreadId>>();
      const threads = get(omittedThreadsAtom(environmentId));
      if (threads === null) return roots;
      const removedAt = get(removedAtAtom(environmentId));
      const walked = new Set<ThreadId>();
      for (const thread of threads) {
        if (!isLiveSubagentShell(thread) && thread.status !== "failed") continue;
        // A gap anywhere between a waiting child and its lead hides the lead's badge, so
        // walk up from the child rather than stopping at its immediate parent.
        let current = thread;
        while (current.lineage.relationshipToParent === "subagent" && !walked.has(current.id)) {
          walked.add(current.id);
          const { parentThreadId, parentEnvironmentId } = current.lineage;
          if (parentThreadId === null || parentEnvironmentId !== undefined) break;
          const parentIndex = threadArrayIndexMap(threads).get(parentThreadId);
          const parent = parentIndex === undefined ? undefined : threads[parentIndex];
          if (parent === undefined) {
            if (!removedAt?.has(parentThreadId)) {
              const rootId = gapPart === "parents" ? parentThreadId : current.lineage.rootThreadId;
              const missing = roots.get(rootId) ?? new Set<ThreadId>();
              missing.add(parentThreadId);
              roots.set(rootId, missing);
            }
            break;
          }
          current = parent;
        }
      }
      return roots;
    }),
  );

  const automaticRetryAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.family((threadId: ThreadId) => {
      const gapAtom = Atom.make((get): ReadonlySet<ThreadId> | undefined => {
        const next = get(missingParentsAtom(environmentId)).get(threadId);
        const previous = Option.getOrUndefined(get.self<ReadonlySet<ThreadId>>());
        return next &&
          previous &&
          next.size === previous.size &&
          Array.from(next).every((id) => previous.has(id))
          ? previous
          : next;
      });
      // The retry budget belongs to one gap in one generation. An unrelated shell update
      // leaves it alone, and a changed gap or generation interrupts the old backoff.
      return runtime
        .atom((get) => {
          const generation = get(generationAtom(environmentId));
          if (generation === 0 || get(gapAtom) === undefined) return Effect.void;
          const registry = get.registry;
          const query = queryFor(environmentId, threadId, generation, gapPart);
          const settled = AtomRegistry.getResult(registry, query, { suspendOnWaiting: true });
          return Effect.gen(function* () {
            for (const delay of AUTOMATIC_RETRY_DELAYS) {
              if (yield* Effect.isSuccess(settled)) return;
              const failed = registry.get(query);
              yield* Effect.sleep(delay);
              // A view may have refreshed the same query while we waited.
              if (registry.get(query) === failed && threadFamilyRead(failed) === "failed") {
                registry.refresh(query);
              }
            }
          });
        })
        .pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-family-retry:${threadId}`));
    }),
  );

  const snapshotAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: {
      readonly snapshot: OrchestrationV2ShellSnapshot;
      readonly removedAt: ReadonlyMap<ThreadId, number>;
      readonly families: ReadonlyArray<OrchestrationV2ThreadFamily>;
      readonly extras: ReadonlyArray<OrchestrationV2ThreadShell>;
      readonly merged: OrchestrationV2ShellSnapshot;
    } | null = null;
    return Atom.make((get): OrchestrationV2ShellSnapshot | null => {
      const state = shellStateValue(get(shellStateAtom(environmentId)));
      const snapshot = state === null ? null : Option.getOrNull(state.snapshot);
      const mounts = get(mountsAtom(environmentId));
      if (snapshot === null || state === null) return snapshot;
      const missing = get(missingParentsAtom(environmentId));
      if (missing.size === 0 && mounts.size === 0) return snapshot;
      const keys = new Set(
        Array.from(missing.keys(), (threadId) => familyKey(environmentId, threadId, gapPart)),
      );
      for (const key of mounts.keys()) keys.add(key);
      const families: OrchestrationV2ThreadFamily[] = [];
      for (const key of keys) {
        const family = Option.getOrNull(AsyncResult.value(get(familyAtom(key))));
        if (family !== null) families.push(family);
      }
      for (const threadId of missing.keys()) get(automaticRetryAtom(environmentId)(threadId));
      // Most shell updates move only the cursor, or change rows in place. With the same ids,
      // removals and families, the same family rows are missing.
      const sameInputs =
        previous !== null &&
        threadArrayIndexMap(previous.snapshot.threads) === threadArrayIndexMap(snapshot.threads) &&
        previous.removedAt === state.removedAt &&
        arrayElementsEqual(previous.families, families);
      const extras =
        sameInputs && previous !== null
          ? previous.extras
          : threadFamilyRowsMissingFromShell({
              shellThreads: snapshot.threads,
              removedAt: state.removedAt,
              families,
            });
      // Opening a chat mounts its family, which usually adds no rows of its own.
      const sameRows =
        previous !== null &&
        previous.snapshot.threads === snapshot.threads &&
        arrayElementsEqual(previous.extras, extras);
      const merged =
        extras.length === 0
          ? snapshot
          : sameRows && previous !== null
            ? previous.snapshot === snapshot
              ? previous.merged
              : { ...snapshot, threads: previous.merged.threads }
            : {
                ...snapshot,
                threads: withFamilyThreads(
                  snapshot.threads,
                  extras,
                  previous === null
                    ? null
                    : {
                        threads: previous.snapshot.threads,
                        extras: previous.extras,
                        merged: previous.merged.threads,
                      },
                ),
              };
      previous = { snapshot, removedAt: state.removedAt, families, extras, merged };
      return merged;
    }).pipe(Atom.withLabel(`environment-snapshot-with-families:${environmentId}`));
  });

  const snapshotWithAtom = Atom.family((key: string) => {
    const [environmentId, , part] = decodeFamilyKey(key);
    let previous: {
      readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
      readonly removedAt: ReadonlyMap<ThreadId, number>;
      readonly family: OrchestrationV2ThreadFamily;
      readonly extras: ReadonlyArray<OrchestrationV2ThreadShell>;
      readonly merged: ReadonlyArray<OrchestrationV2ThreadShell>;
    } | null = null;
    return Atom.make((get): OrchestrationV2ShellSnapshot | null => {
      const snapshot = get(snapshotAtom(environmentId));
      if (snapshot?.idleAppOwnedSubagentsOmitted !== true) return snapshot;
      const state = shellStateValue(get(shellStateAtom(environmentId)));
      const family = Option.getOrNull(AsyncResult.value(get(familyAtom(key))));
      if (family === null || state === null) return snapshot;
      const { threads } = snapshot;
      const { removedAt } = state;
      const extras =
        previous !== null &&
        previous.family === family &&
        previous.removedAt === removedAt &&
        threadArrayIndexMap(previous.threads) === threadArrayIndexMap(threads)
          ? previous.extras
          : threadFamilyRowsMissingFromShell({
              shellThreads: threads,
              removedAt,
              families: [family],
            });
      const merged = extras.length === 0 ? threads : withFamilyThreads(threads, extras, previous);
      previous = { threads, removedAt, family, extras, merged };
      return extras.length === 0 ? snapshot : { ...snapshot, threads: merged };
    }).pipe(Atom.withLabel(`environment-snapshot-with-${part}-subagents:${environmentId}`));
  });

  /** When the subagents that `snapshotAtom` leaves out ran in the last day. */
  const dayRunsAtom = Atom.family((environmentId: EnvironmentId) => {
    let listed: { readonly family: OrchestrationV2ThreadFamily; readonly rows: DayRuns } | null =
      null;
    let previous: DayRuns = NO_DAY_RUNS;
    return Atom.make((get): DayRuns => {
      const snapshot = get(snapshotAtom(environmentId));
      if (snapshot?.idleAppOwnedSubagentsOmitted !== true) return NO_DAY_RUNS;
      const family: OrchestrationV2ThreadFamily | null = Option.getOrNull(
        AsyncResult.value(get(familyAtom(familyKey(environmentId, null, "day")))),
      );
      if (family === null) return NO_DAY_RUNS;
      if (listed?.family !== family) {
        listed = { family, rows: dayRunsOf(environmentId, family) };
      }
      const present = threadArrayIndexMap(snapshot.threads);
      const removedAt = get(removedAtAtom(environmentId));
      const rows = listed.rows.filter(
        ({ id }) => !present.has(id) && (removedAt?.get(id) ?? -1) < family.snapshotSequence,
      );
      if (!arrayElementsEqual(previous, rows)) previous = rows;
      return previous;
    }).pipe(Atom.withLabel(`environment-subagent-day-runs:${environmentId}`));
  });

  const olderFinishedIdsAtom = Atom.family((key: string) => {
    const [environmentId] = decodeFamilyKey(key);
    return Atom.make((get): ReadonlyArray<ThreadId> => {
      const family: OrchestrationV2ThreadFamily | null = Option.getOrNull(
        AsyncResult.value(get(familyAtom(key))),
      );
      const ids = family?.olderFinishedIds;
      if (family === null || ids === undefined || ids.length === 0) return NO_THREAD_IDS;
      const removedAt = get(removedAtAtom(environmentId));
      const gone = (id: ThreadId) => (removedAt?.get(id) ?? -1) >= family.snapshotSequence;
      return ids.some(gone) ? ids.filter((id) => !gone(id)) : ids;
    }).pipe(Atom.withLabel(`environment-thread-older-finished:${key}`));
  });

  const finishedSubagentsAtom = Atom.family((key: string) => {
    const [environmentId] = decodeFamilyKey(key);
    return Atom.make((get): ReadonlyArray<OrchestrationV2Subagent> => {
      const family: OrchestrationV2ThreadFamily | null = Option.getOrNull(
        AsyncResult.value(get(familyAtom(key))),
      );
      const subagents = family?.finishedSubagents;
      if (family === null || subagents === undefined) return NO_SUBAGENTS;
      const removedAt = get(removedAtAtom(environmentId));
      const gone = ({ childThreadId }: OrchestrationV2Subagent) =>
        childThreadId !== null && (removedAt?.get(childThreadId) ?? -1) >= family.snapshotSequence;
      return subagents.some(gone) ? subagents.filter((subagent) => !gone(subagent)) : subagents;
    }).pipe(Atom.withLabel(`environment-thread-finished-subagents:${key}`));
  });

  return {
    /** The shell snapshot plus the rows of every mounted family. */
    snapshotAtom,
    /** On-demand rows for a picker spanning every family in an environment. */
    allSnapshotAtom: (environmentId: EnvironmentId) =>
      snapshotWithAtom(familyKey(environmentId, null)),
    /** The rows that can be a project's last work, for what follows on from it. */
    projectsSnapshotAtom: (environmentId: EnvironmentId) =>
      snapshotWithAtom(familyKey(environmentId, null, "projects")),
    projectsFamilyAtom: (environmentId: EnvironmentId) =>
      familyAtom(familyKey(environmentId, null, "projects")),
    dayRunsAtom,
    allFamilyAtom: (environmentId: EnvironmentId) => familyAtom(familyKey(environmentId, null)),
    /** The current generation's family read, for decisions that need a settled answer. */
    familyAtom: (environmentId: EnvironmentId, threadId: ThreadId, part?: FamilyPart) =>
      familyAtom(familyKey(environmentId, threadId, part)),
    /** Finished subagents of a chat that its `newest` part only names. */
    olderFinishedIdsAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      olderFinishedIdsAtom(familyKey(environmentId, threadId, "newest")),
    /**
     * A chat's own records of all its finished subagents, also on another computer: the chat
     * itself comes with only the ones of its newest turns. Empty from servers that lack the read.
     */
    finishedSubagentsAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      finishedSubagentsAtom(familyKey(environmentId, threadId, "finished")),
    mount,
    refresh,
  };
}
