import {
  isHelperThreadId,
  EnvironmentId,
  type OrchestrationV2ArchivedShellSnapshot,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import { AsyncResult, Atom } from "effect/reactivity";
import { type EnvironmentPresentation, isOutOfReach } from "../connection/presentation.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { threadArrayIndexMap } from "./shellReducer.ts";

export interface ArchivedSnapshotEntry {
  readonly environmentId: EnvironmentId;
  readonly snapshot: OrchestrationV2ArchivedShellSnapshot;
}

/** Only the query's own unfiltered rows can answer a matching digest. */
export function restoreArchivedThreads(
  previous: OrchestrationV2ArchivedShellSnapshot | undefined,
  snapshot: OrchestrationV2ArchivedShellSnapshot,
): OrchestrationV2ArchivedShellSnapshot {
  return previous?.threadsDigest !== undefined && previous.threadsDigest === snapshot.threadsDigest
    ? { ...snapshot, threads: previous.threads }
    : snapshot;
}

export interface ArchivedThreadSnapshotsState {
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry>;
  readonly error: string | null;
  /** The environments whose archive could not be read, so a view can tell asleep from broken. */
  readonly failedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly isLoading: boolean;
}

/**
 * How a failed archive read is told: a computer that is not connected (asleep, switched off,
 * out of reach) gets one quiet line, since nothing is wrong; only a connected computer that
 * failed is an error.
 */
export function archiveLoadNotice(input: {
  readonly failedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly labels: Readonly<Record<string, string>>;
}): { readonly offline: string | null; readonly error: string | null } {
  const offline: string[] = [];
  const broken: string[] = [];
  for (const environmentId of input.failedEnvironmentIds) {
    const label = input.labels[environmentId]?.trim() || "A computer";
    (input.connectedEnvironmentIds.has(environmentId) ? broken : offline).push(label);
  }
  const names = (labels: ReadonlyArray<string>) =>
    labels.length <= 2
      ? labels.join(" and ")
      : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
  return {
    offline:
      offline.length === 0
        ? null
        : offline.length === 1
          ? `${offline[0]} isn't connected. Its archived chats show when it is.`
          : `${names(offline)} aren't connected. Their archived chats show when they are.`,
    error: broken.length === 0 ? null : `Could not load archived chats from ${names(broken)}.`,
  };
}

const ARCHIVED_THREADS_ENVIRONMENT_KEY_SEPARATOR = "\u001f";
const environmentIdOrder = Order.String as Order.Order<EnvironmentId>;

export function makeArchivedThreadsEnvironmentKey(
  environmentIds: ReadonlyArray<EnvironmentId>,
): string {
  return pipe(environmentIds, Arr.sort(environmentIdOrder), (sortedEnvironmentIds) =>
    sortedEnvironmentIds.join(ARCHIVED_THREADS_ENVIRONMENT_KEY_SEPARATOR),
  );
}

export function parseArchivedThreadsEnvironmentKey(key: string): ReadonlyArray<EnvironmentId> {
  if (key.length === 0) {
    return [];
  }
  return pipe(
    key.split(ARCHIVED_THREADS_ENVIRONMENT_KEY_SEPARATOR),
    Arr.map((environmentId) => EnvironmentId.make(environmentId)),
  );
}

/**
 * Changes when a chat leaves the chat list, archived or deleted on any device. Pass it to
 * `createOrchestrationEnvironmentAtoms`, so an archive read from before then is read again.
 */
export function createArchiveChangesAtomFamily(
  getShellStateAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>,
) {
  return Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): unknown => get(getShellStateAtom(environmentId)).removedAt).pipe(
      Atom.withLabel(`archive-changes:${environmentId}`),
    ),
  );
}

export function createArchivedThreadSnapshotsAtomFamily<E>(options: {
  readonly getSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ArchivedShellSnapshot, E>>;
  /** The chat list. A chat it shows from after the archive was read is no longer archived. */
  readonly getShellStateAtom?: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  /** The connection. The list does not wait for a computer that is out of reach. */
  readonly getPresentationAtom?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<EnvironmentPresentation, "connection"> | null>;
  readonly labelPrefix: string;
}) {
  const outOfReachAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const presentation =
        options.getPresentationAtom && get(options.getPresentationAtom(environmentId));
      return presentation ? isOutOfReach(presentation.connection) : false;
    }).pipe(Atom.withLabel(`${options.labelPrefix}:out-of-reach:${environmentId}`)),
  );
  const archivedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): OrchestrationV2ArchivedShellSnapshot | null => {
      const snapshot = Option.getOrNull(
        AsyncResult.value(get(options.getSnapshotAtom(environmentId))),
      );
      if (snapshot === null) return null;
      const shell =
        options.getShellStateAtom === undefined
          ? undefined
          : Option.getOrUndefined(get(options.getShellStateAtom(environmentId)).snapshot);
      const listed =
        shell !== undefined && shell.snapshotSequence >= snapshot.snapshotSequence
          ? threadArrayIndexMap(shell.threads)
          : undefined;
      const threads = snapshot.threads.filter(
        (thread) => !isHelperThreadId(thread.id) && listed?.has(thread.id) !== true,
      );
      if (threads.length === snapshot.threads.length) return snapshot;
      // The chat list changes all the time. Hold the last result while its chats are the same.
      const previous = Option.getOrNull(get.self<OrchestrationV2ArchivedShellSnapshot | null>());
      return previous !== null &&
        previous.projects === snapshot.projects &&
        previous.threads.length === threads.length &&
        previous.threads.every((thread, index) => thread === threads[index])
        ? previous
        : { ...snapshot, threads };
    }).pipe(Atom.withLabel(`${options.labelPrefix}:environment:${environmentId}`)),
  );
  return Atom.family((environmentKey: string) =>
    Atom.make((get): ArchivedThreadSnapshotsState => {
      const snapshots: ArchivedSnapshotEntry[] = [];
      let error: string | null = null;
      const failedEnvironmentIds: EnvironmentId[] = [];
      let isLoading = false;

      for (const environmentId of parseArchivedThreadsEnvironmentKey(environmentKey)) {
        const result = get(options.getSnapshotAtom(environmentId));
        const outOfReach = result.waiting && get(outOfReachAtom(environmentId));
        isLoading ||= result.waiting && !outOfReach;

        const snapshot = get(archivedAtom(environmentId));
        if (snapshot !== null) snapshots.push({ environmentId, snapshot });

        if (result._tag === "Failure") {
          failedEnvironmentIds.push(environmentId);
          error ??= "Could not load archived threads.";
        } else if (outOfReach && snapshot === null) {
          failedEnvironmentIds.push(environmentId);
        }
      }

      return { snapshots, error, failedEnvironmentIds, isLoading };
    }).pipe(Atom.withLabel(`${options.labelPrefix}:${environmentKey}`)),
  );
}
