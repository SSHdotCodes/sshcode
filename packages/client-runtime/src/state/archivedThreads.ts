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

export interface ArchivedSnapshotEntry {
  readonly environmentId: EnvironmentId;
  readonly snapshot: OrchestrationV2ArchivedShellSnapshot;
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

export function createArchivedThreadSnapshotsAtomFamily<E>(options: {
  readonly getSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ArchivedShellSnapshot, E>>;
  readonly labelPrefix: string;
}) {
  return Atom.family((environmentKey: string) =>
    Atom.make((get): ArchivedThreadSnapshotsState => {
      const snapshots: ArchivedSnapshotEntry[] = [];
      let error: string | null = null;
      const failedEnvironmentIds: EnvironmentId[] = [];
      let isLoading = false;

      for (const environmentId of parseArchivedThreadsEnvironmentKey(environmentKey)) {
        const result = get(options.getSnapshotAtom(environmentId));
        isLoading ||= result.waiting;

        const snapshot = Option.getOrNull(AsyncResult.value(result));
        if (snapshot !== null) {
          const threads = snapshot.threads.filter((thread) => !isHelperThreadId(thread.id));
          snapshots.push({
            environmentId,
            snapshot:
              threads.length === snapshot.threads.length ? snapshot : { ...snapshot, threads },
          });
        }

        if (result._tag === "Failure") {
          failedEnvironmentIds.push(environmentId);
          error ??= "Failed to load archived threads.";
        }
      }

      return { snapshots, error, failedEnvironmentIds, isLoading };
    }).pipe(Atom.withLabel(`${options.labelPrefix}:${environmentKey}`)),
  );
}
