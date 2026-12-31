import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointScope,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { isGitImport, parseTurnDiffFilesFromNumstat } from "../checkpointing/Diffs.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import type { CheckpointStoreError } from "../checkpointing/Errors.ts";
import * as JoinNext from "./joinNext.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

export const CHECKPOINT_REFS_PREFIX = "refs/t3/orchestration-v2/checkpoints";
export const BEFORE_REWIND_REFS_PREFIX = "refs/t3/before-rewind";
const ROOT_CHECKPOINT_SCOPE_NAME = "root";

export class CheckpointRootScopePrepareError extends Schema.TaggedError<CheckpointRootScopePrepareError>()(
  "CheckpointRootScopePrepareError",
  {
    threadId: ThreadId,
    runId: RunId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to prepare root checkpoint scope for run ${this.runId}.`;
  }
}

export class CheckpointScopeEnsureError extends Schema.TaggedError<CheckpointScopeEnsureError>()(
  "CheckpointScopeEnsureError",
  {
    scopeId: CheckpointScopeId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ensure checkpoint scope ${this.scopeId}.`;
  }
}

export class CheckpointBaselineCaptureError extends Schema.TaggedError<CheckpointBaselineCaptureError>()(
  "CheckpointBaselineCaptureError",
  {
    scopeId: CheckpointScopeId,
    ordinalWithinScope: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to capture checkpoint baseline ${this.ordinalWithinScope} for scope ${this.scopeId}.`;
  }
}

export class CheckpointCaptureError extends Schema.TaggedError<CheckpointCaptureError>()(
  "CheckpointCaptureError",
  {
    scopeId: CheckpointScopeId,
    parentCheckpointId: Schema.optional(CheckpointId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to capture checkpoint for scope ${this.scopeId}.`;
  }
}

export class CheckpointRestoreError extends Schema.TaggedError<CheckpointRestoreError>()(
  "CheckpointRestoreError",
  {
    scopeId: CheckpointScopeId,
    checkpointId: CheckpointId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to restore checkpoint ${this.checkpointId} for scope ${this.scopeId}.`;
  }
}

export class CheckpointDeleteStaleRefsError extends Schema.TaggedError<CheckpointDeleteStaleRefsError>()(
  "CheckpointDeleteStaleRefsError",
  {
    scopeId: CheckpointScopeId,
    checkpointIds: Schema.Array(CheckpointId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to delete stale checkpoint refs for scope ${this.scopeId}.`;
  }
}

export const CheckpointServiceV2Error = Schema.Union([
  CheckpointRootScopePrepareError,
  CheckpointScopeEnsureError,
  CheckpointBaselineCaptureError,
  CheckpointCaptureError,
  CheckpointRestoreError,
  CheckpointDeleteStaleRefsError,
]);
export type CheckpointServiceV2Error = typeof CheckpointServiceV2Error.Type;

const isCheckpointRestoreError = Schema.is(CheckpointRestoreError);

export interface CheckpointServiceV2Shape {
  readonly prepareRootRunScope: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly rootNodeId: NodeId;
    readonly providerThreadId: ProviderThreadId;
    readonly cwd: string;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2CheckpointScope, CheckpointServiceV2Error>;
  readonly ensureScope: (
    scope: OrchestrationV2CheckpointScope,
  ) => Effect.Effect<OrchestrationV2CheckpointScope, CheckpointServiceV2Error>;
  readonly captureBaseline: (input: {
    readonly scope: OrchestrationV2CheckpointScope;
    readonly ordinalWithinScope: number;
  }) => Effect.Effect<void, CheckpointServiceV2Error>;
  readonly materializeBaselineCheckpoint: (input: {
    readonly scope: OrchestrationV2CheckpointScope;
    readonly ordinalWithinScope: number;
  }) => Effect.Effect<OrchestrationV2Checkpoint, CheckpointServiceV2Error>;
  readonly capture: (input: {
    readonly scope: OrchestrationV2CheckpointScope;
    readonly runId: RunId | null;
    readonly nodeId: NodeId;
    readonly ordinalWithinScope: number;
    readonly appRunOrdinal: number | null;
    readonly capturedAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2Checkpoint, CheckpointServiceV2Error>;
  /**
   * Restores a folder's files, or fails and leaves them as they were. Returns what puts them
   * back once more, or null when no copy of them could be kept.
   */
  readonly restore: (input: {
    readonly scope: OrchestrationV2CheckpointScope;
    readonly checkpoint: OrchestrationV2Checkpoint;
  }) => Effect.Effect<Effect.Effect<void> | null, CheckpointServiceV2Error>;
  readonly deleteStaleRefs: (input: {
    readonly scope: OrchestrationV2CheckpointScope;
    readonly keptRef?: CheckpointRef;
    readonly filesKept?: boolean;
    readonly checkpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
  }) => Effect.Effect<void, CheckpointServiceV2Error>;
}

export class CheckpointServiceV2 extends Context.Service<
  CheckpointServiceV2,
  CheckpointServiceV2Shape
>()("t3/orchestration-v2/CheckpointService/CheckpointServiceV2") {}

export const checkpointRefForScopeOrdinal = Effect.fn("checkpointRefForScopeOrdinal")(
  function* (input: { readonly scopeId: CheckpointScopeId; readonly ordinalWithinScope: number }) {
    const crypto = yield* Crypto.Crypto;
    const digest = yield* crypto
      .digest("SHA-256", new TextEncoder().encode(input.scopeId))
      .pipe(Effect.orDie);
    const scopeKey = Hex.encode(digest).slice(0, 32);
    return CheckpointRef.make(
      `${CHECKPOINT_REFS_PREFIX}/${Base64Url.encode(scopeKey)}/ordinal/${input.ordinalWithinScope}`,
    );
  },
);

/**
 * The files the turn after this checkpoint started with, kept only when the chat moved to another
 * folder in between: the checkpoint then holds the files of the old one.
 */
export const movedStartRef = (checkpointRef: CheckpointRef) =>
  CheckpointRef.make(`${checkpointRef}-start`);

export const OTHER_FOLDER_RESTORE_MESSAGE =
  "This chat worked in another folder then, so those files do not belong here. Rewind it and keep the file changes instead.";

/** A turn goes on without a snapshot of a folder that hangs, such as one on a network drive. */
const FOLDER_ANSWER_LIMIT = "30 seconds";

/**
 * Where a folder's files are kept as they were before its latest file rewind. The path is part
 * of it: worktrees of one repository can have the same folder name, or names that read the same
 * once a ref can hold them.
 */
const beforeRewindRef = Effect.fnUntraced(function* (cwd: string) {
  const crypto = yield* Crypto.Crypto;
  const folder = cwd.replace(/[\\/]+$/, "");
  const digest = yield* crypto
    .digest("SHA-256", new TextEncoder().encode(folder))
    .pipe(Effect.orDie);
  const name = folder.replace(/^.*[\\/]/, "").replace(/[^A-Za-z0-9_-]+/g, "-");
  const suffix = `-${Hex.encode(digest).slice(0, 8)}`;
  // The ASCII filename must fit in 255 bytes even while Git holds its lock.
  const label = name.slice(0, 255 - suffix.length - ".lock".length);
  return CheckpointRef.make(`${BEFORE_REWIND_REFS_PREFIX}/${label}${suffix}`);
});

function checkpointIdForScopeOrdinal(
  idAllocator: IdAllocator.IdAllocatorV2["Service"],
  input: {
    readonly scopeId: CheckpointScopeId;
    readonly ordinalWithinScope: number;
  },
) {
  return idAllocator.allocate.checkpoint({
    checkpointScopeId: input.scopeId,
    name: String(input.ordinalWithinScope),
  });
}

function makeRootRunScope(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly providerThreadId: ProviderThreadId;
  readonly cwd: string;
  readonly createdAt: DateTime.Utc;
}) {
  return Effect.gen(function* () {
    const scopeId = yield* input.idAllocator.allocate.checkpointScope({
      threadId: input.threadId,
      name: ROOT_CHECKPOINT_SCOPE_NAME,
    });
    return {
      id: scopeId,
      threadId: input.threadId,
      runId: input.runId,
      nodeId: input.rootNodeId,
      parentScopeId: null,
      providerThreadId: input.providerThreadId,
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: input.cwd,
      createdAt: input.createdAt,
    } satisfies OrchestrationV2CheckpointScope;
  });
}

function makeCheckpoint(input: {
  readonly id: CheckpointId;
  readonly scope: OrchestrationV2CheckpointScope;
  readonly runId: RunId | null;
  readonly nodeId: NodeId;
  readonly parentCheckpointId: CheckpointId | null;
  readonly ordinalWithinScope: number;
  readonly appRunOrdinal: number | null;
  readonly ref: CheckpointRef;
  readonly status: OrchestrationV2Checkpoint["status"];
  readonly files: OrchestrationV2Checkpoint["files"];
  readonly capturedAt: DateTime.Utc;
}): OrchestrationV2Checkpoint {
  return {
    id: input.id,
    threadId: input.scope.threadId,
    scopeId: input.scope.id,
    runId: input.runId,
    nodeId: input.nodeId,
    parentCheckpointId: input.parentCheckpointId,
    ordinalWithinScope: input.ordinalWithinScope,
    appRunOrdinal: input.appRunOrdinal,
    ref: input.ref,
    status: input.status,
    files: input.files,
    capturedAt: input.capturedAt,
  };
}

export const layer: Layer.Layer<
  CheckpointServiceV2,
  never,
  | CheckpointStore.CheckpointStore
  | Crypto.Crypto
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
> = Layer.effect(
  CheckpointServiceV2,
  Effect.gen(function* () {
    const checkpointStore = yield* CheckpointStore.CheckpointStore;
    const crypto = yield* Crypto.Crypto;
    const fileSystem = yield* FileSystem.FileSystem;
    const checkpointRefFor = (input: Parameters<typeof checkpointRefForScopeOrdinal>[0]) =>
      checkpointRefForScopeOrdinal(input).pipe(Effect.provideService(Crypto.Crypto, crypto));
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const workspaceLocks = yield* KeyedLock.make<string>();
    const withWorkspaceLock = <A, E, R>(cwd: string, effect: Effect.Effect<A, E, R>) =>
      workspaceLocks.withLock(cwd, effect);

    const isGitCheckpointable = (cwd: string) =>
      checkpointStore.isGitRepository(cwd).pipe(
        // Git gets five seconds. On a busy computer that is not a "no": the turn would silently
        // have no snapshot and no list of changes.
        Effect.retry({ times: 2, while: (error) => error._tag === "VcsProcessTimeoutError" }),
        Effect.timeout(FOLDER_ANSWER_LIMIT),
        Effect.tapError((cause) =>
          Effect.logWarning("Could not ask Git about a folder: no snapshot of it", { cwd, cause }),
        ),
        Effect.orElseSucceed(() => false),
      );

    /**
     * Where each chat's last snapshot was taken, so an ordinary turn need not ask Git. It speaks
     * for that snapshot only: a capture that runs again finds its own here, not the one before.
     */
    const lastSnapshots = new Map<
      CheckpointScopeId,
      { readonly cwd: string; readonly ordinal: number }
    >();
    const takenHere = (scope: OrchestrationV2CheckpointScope, ordinal: number) => {
      const last = lastSnapshots.get(scope.id);
      return last?.ordinal === ordinal && last.cwd === scope.cwd;
    };

    const ensureScope: CheckpointServiceV2Shape["ensureScope"] = (scope) => Effect.succeed(scope);

    const captureOwnBaseline = (cwd: string, checkpointRef: CheckpointRef) =>
      Effect.gen(function* () {
        if (!(yield* isGitCheckpointable(cwd))) return;
        if (yield* checkpointStore.hasCheckpointRef({ cwd, checkpointRef })) return;
        yield* checkpointStore.captureCheckpoint({ cwd, checkpointRef });
      });

    /**
     * Snapshots asked for in one folder while its lock is taken all want the folder as it is
     * once they asked, so one serves them and each gets its own ref to it. Sixty agents that
     * start or finish in one folder would otherwise wait for sixty snapshots in a row.
     */
    const makeSnapshotTogether = (
      take: (
        cwd: string,
        refs: readonly [CheckpointRef, ...ReadonlyArray<CheckpointRef>],
      ) => Effect.Effect<void, CheckpointStoreError>,
    ) =>
      Effect.gen(function* () {
        const join = yield* JoinNext.make<CheckpointRef, void, CheckpointStoreError>(
          (key, begin) => {
            const cwd = key.slice(0, key.indexOf("\0"));
            return withWorkspaceLock(
              cwd,
              Effect.gen(function* () {
                const [first, ...others] = new Set(yield* begin);
                if (first !== undefined) yield* take(cwd, [first, ...others]);
              }),
            );
          },
        );
        return Effect.fnUntraced(function* (cwd: string, checkpointRef: CheckpointRef) {
          // Shared only between chats that name the folder the same way and mean the same one,
          // so Git applies the same ignore rules and the lock stays the one its restores take.
          const folder = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => null));
          const takeOwn = withWorkspaceLock(cwd, take(cwd, [checkpointRef]));
          if (folder === null) return yield* takeOwn;
          const { exit, shared } = yield* join(`${cwd}\0${folder}`, checkpointRef);
          if (Exit.isSuccess(exit)) return;
          if (!shared) return yield* Effect.failCause(exit.cause);
          // What failed may concern another chat's ref, so each one now stands on its own.
          yield* Effect.logWarning("orchestration V2 shared checkpoint snapshot failed", {
            checkpointRef,
            cause: exit.cause,
          });
          return yield* takeOwn;
        });
      });

    const baselineTogether = yield* makeSnapshotTogether((cwd, refs) =>
      Effect.gen(function* () {
        if (refs.length === 1) return yield* captureOwnBaseline(cwd, refs[0]);
        if (!(yield* isGitCheckpointable(cwd))) return;
        const [checkpointRef, ...additionalRefs] = yield* checkpointStore.missingCheckpointRefs({
          cwd,
          checkpointRefs: refs,
        });
        if (checkpointRef === undefined) return;
        yield* checkpointStore.captureCheckpoint({
          cwd,
          checkpointRef,
          ...(additionalRefs.length === 0 ? {} : { additionalRefs }),
        });
      }),
    );

    const captureTogether = yield* makeSnapshotTogether((cwd, [checkpointRef, ...additionalRefs]) =>
      checkpointStore.captureCheckpoint({
        cwd,
        checkpointRef,
        ...(additionalRefs.length === 0 ? {} : { additionalRefs }),
      }),
    );

    const captureBaseline: CheckpointServiceV2Shape["captureBaseline"] = (input) =>
      Effect.gen(function* () {
        yield* fileSystem
          .access(input.scope.cwd)
          .pipe(Effect.ignore, Effect.timeout(FOLDER_ANSWER_LIMIT));
        const checkpointRef = yield* checkpointRefFor({
          scopeId: input.scope.id,
          ordinalWithinScope: input.ordinalWithinScope,
        });
        const moved =
          input.ordinalWithinScope > 0 &&
          !takenHere(input.scope, input.ordinalWithinScope) &&
          (yield* checkpointStore
            .fromAnotherFolder({ cwd: input.scope.cwd, checkpointRef })
            .pipe(Effect.orElseSucceed(() => false)));
        if (!moved) return yield* baselineTogether(input.scope.cwd, checkpointRef);
        // A file rewind can leave the previous move's starting point here. Reuse it
        // for a retry in that folder, but replace it atomically after another move.
        const startRef = movedStartRef(checkpointRef);
        const { cwd } = input.scope;
        if (yield* checkpointStore.fromAnotherFolder({ cwd, checkpointRef: startRef }))
          return yield* captureTogether(cwd, startRef);
        yield* baselineTogether(cwd, startRef);
      }).pipe(
        Effect.mapError(
          (cause) =>
            new CheckpointBaselineCaptureError({
              scopeId: input.scope.id,
              ordinalWithinScope: input.ordinalWithinScope,
              cause,
            }),
        ),
      );

    const materializeBaselineCheckpoint: CheckpointServiceV2Shape["materializeBaselineCheckpoint"] =
      (input) =>
        Effect.gen(function* () {
          const checkpointRef = yield* checkpointRefFor({
            scopeId: input.scope.id,
            ordinalWithinScope: input.ordinalWithinScope,
          });
          const checkpointId = yield* checkpointIdForScopeOrdinal(idAllocator, {
            scopeId: input.scope.id,
            ordinalWithinScope: input.ordinalWithinScope,
          });
          const checkpointable = yield* isGitCheckpointable(input.scope.cwd);
          const available = checkpointable
            ? yield* checkpointStore
                .hasCheckpointRef({
                  cwd: input.scope.cwd,
                  checkpointRef,
                })
                .pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("orchestration V2 baseline ref lookup failed", {
                      scopeId: input.scope.id,
                      checkpointRef,
                      cause: String(cause),
                    }).pipe(Effect.as(false)),
                  ),
                )
            : false;
          return makeCheckpoint({
            id: checkpointId,
            scope: input.scope,
            runId: null,
            nodeId: input.scope.nodeId,
            parentCheckpointId: null,
            ordinalWithinScope: input.ordinalWithinScope,
            // Takes the place of the checkpoint of an undone run, so clients can go back to it.
            appRunOrdinal: input.ordinalWithinScope === 0 ? null : input.ordinalWithinScope,
            ref: checkpointRef,
            status: available ? "ready" : "missing",
            files: [],
            capturedAt: input.scope.createdAt,
          });
        }).pipe(
          Effect.mapError(
            (cause) =>
              new CheckpointCaptureError({
                scopeId: input.scope.id,
                cause,
              }),
          ),
        );

    const capture: CheckpointServiceV2Shape["capture"] = (input) =>
      Effect.gen(function* () {
        const checkpointId = yield* checkpointIdForScopeOrdinal(idAllocator, {
          scopeId: input.scope.id,
          ordinalWithinScope: input.ordinalWithinScope,
        });
        const parentCheckpointId =
          input.ordinalWithinScope > 0
            ? yield* checkpointIdForScopeOrdinal(idAllocator, {
                scopeId: input.scope.id,
                ordinalWithinScope: input.ordinalWithinScope - 1,
              })
            : null;
        const checkpointRef = yield* checkpointRefFor({
          scopeId: input.scope.id,
          ordinalWithinScope: input.ordinalWithinScope,
        });
        const previousCheckpointRef = yield* checkpointRefFor({
          scopeId: input.scope.id,
          ordinalWithinScope: Math.max(0, input.ordinalWithinScope - 1),
        });

        if (!(yield* isGitCheckpointable(input.scope.cwd))) {
          return makeCheckpoint({
            id: checkpointId,
            scope: input.scope,
            runId: input.runId,
            nodeId: input.nodeId,
            parentCheckpointId,
            ordinalWithinScope: input.ordinalWithinScope,
            appRunOrdinal: input.appRunOrdinal,
            ref: checkpointRef,
            status: "missing",
            files: [],
            capturedAt: input.capturedAt,
          });
        }

        // The chat's next message waits for all of this, so what only reads runs beside the rest.
        const [captured, previousExists] = yield* Effect.all(
          [
            captureTogether(input.scope.cwd, checkpointRef).pipe(
              Effect.as("ready" as const),
              Effect.catchTags({
                // Git ignores the whole folder: as without Git, only the conversation can go back.
                VcsUnsupportedOperationError: () => Effect.succeed("missing" as const),
              }),
              Effect.catch((cause) =>
                Effect.logWarning("orchestration V2 checkpoint capture failed", {
                  scopeId: input.scope.id,
                  checkpointRef,
                  cause: String(cause),
                }).pipe(Effect.as("error" as const)),
              ),
            ),
            checkpointStore
              .hasCheckpointRef({
                cwd: input.scope.cwd,
                checkpointRef: previousCheckpointRef,
              })
              .pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("orchestration V2 previous checkpoint ref lookup failed", {
                    scopeId: input.scope.id,
                    checkpointRef: previousCheckpointRef,
                    cause: String(cause),
                  }).pipe(Effect.as(false)),
                ),
              ),
          ],
          { concurrency: 2 },
        );

        if (captured !== "ready") {
          return makeCheckpoint({
            id: checkpointId,
            scope: input.scope,
            runId: input.runId,
            nodeId: input.nodeId,
            parentCheckpointId,
            ordinalWithinScope: input.ordinalWithinScope,
            appRunOrdinal: input.appRunOrdinal,
            ref: checkpointRef,
            status: captured,
            files: [],
            capturedAt: input.capturedAt,
          });
        }

        const startRef = movedStartRef(previousCheckpointRef);
        const moved =
          previousExists &&
          input.ordinalWithinScope > 1 &&
          !takenHere(input.scope, input.ordinalWithinScope - 1) &&
          (yield* checkpointStore
            .hasCheckpointRef({ cwd: input.scope.cwd, checkpointRef: startRef })
            .pipe(Effect.orElseSucceed(() => false))) &&
          !(yield* checkpointStore.fromAnotherFolder({
            cwd: input.scope.cwd,
            checkpointRef: startRef,
          }));
        lastSnapshots.set(input.scope.id, {
          cwd: input.scope.cwd,
          ordinal: input.ordinalWithinScope,
        });
        const refs = {
          cwd: input.scope.cwd,
          fromCheckpointRef: moved ? startRef : previousCheckpointRef,
          toCheckpointRef: checkpointRef,
        };
        // A pull or rebase can change thousands of files the turn did not write.
        // Keep only the files the turn's own work touched.
        const files = previousExists
          ? yield* Effect.all(
              [
                checkpointStore.diffCheckpoints({
                  ...refs,
                  fallbackFromToHead: false,
                  ignoreWhitespace: false,
                  format: "numstat",
                }),
                checkpointStore.listAuthoredPaths(refs).pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("orchestration V2 checkpoint authored paths failed", {
                      scopeId: input.scope.id,
                      checkpointRef,
                      cause: String(cause),
                    }).pipe(Effect.as(null)),
                  ),
                ),
              ],
              { concurrency: 2 },
            ).pipe(
              Effect.map(([diff, authoredPaths]) =>
                parseTurnDiffFilesFromNumstat(diff)
                  .filter((file) => !isGitImport(file, authoredPaths))
                  .map((file) => ({
                    path: file.path,
                    kind: "modified",
                    additions: file.additions,
                    deletions: file.deletions,
                  })),
              ),
              Effect.catch((cause) =>
                Effect.logWarning("orchestration V2 checkpoint diff summary failed", {
                  scopeId: input.scope.id,
                  checkpointRef,
                  cause: String(cause),
                }).pipe(Effect.as([])),
              ),
            )
          : [];

        return makeCheckpoint({
          id: checkpointId,
          scope: input.scope,
          runId: input.runId,
          nodeId: input.nodeId,
          parentCheckpointId,
          ordinalWithinScope: input.ordinalWithinScope,
          appRunOrdinal: input.appRunOrdinal,
          ref: checkpointRef,
          status: "ready",
          files,
          capturedAt: input.capturedAt,
        });
      }).pipe(
        Effect.mapError(
          (cause) =>
            new CheckpointCaptureError({
              scopeId: input.scope.id,
              cause,
            }),
        ),
      );

    const restore: CheckpointServiceV2Shape["restore"] = (input) =>
      withWorkspaceLock(
        input.scope.cwd,
        Effect.gen(function* () {
          if (input.checkpoint.status !== "ready") {
            return yield* new CheckpointRestoreError({
              scopeId: input.scope.id,
              checkpointId: input.checkpoint.id,
              cause: `Checkpoint status is ${input.checkpoint.status}.`,
            });
          }

          const { cwd } = input.scope;
          let checkpointRef = input.checkpoint.ref;
          if (yield* checkpointStore.fromAnotherFolder({ cwd, checkpointRef })) {
            checkpointRef = movedStartRef(checkpointRef);
            if (
              !(yield* checkpointStore.hasCheckpointRef({ cwd, checkpointRef })) ||
              (yield* checkpointStore.fromAnotherFolder({ cwd, checkpointRef }))
            )
              return yield* new CheckpointRestoreError({
                scopeId: input.scope.id,
                checkpointId: input.checkpoint.id,
                cause: OTHER_FOLDER_RESTORE_MESSAGE,
              });
          }

          // The user's own edits since the last turn are in no checkpoint, and the restore removes
          // them. A failed copy does not stop the restore they asked for.
          const before = {
            cwd: input.scope.cwd,
            checkpointRef: yield* beforeRewindRef(input.scope.cwd).pipe(
              Effect.provideService(Crypto.Crypto, crypto),
            ),
          };
          const kept = yield* checkpointStore.captureCheckpoint(before).pipe(
            Effect.as("all" as const),
            // One file that only another user may read fails the whole copy: keep the others.
            Effect.catch(() =>
              checkpointStore
                .captureCheckpoint({ ...before, skipUnreadable: true })
                .pipe(Effect.as("readable" as const)),
            ),
            Effect.catch((cause) =>
              Effect.logWarning("Could not keep a copy of the files before a rewind", {
                scopeId: input.scope.id,
                cause,
              }).pipe(Effect.as("none" as const)),
            ),
          );
          const putBack = checkpointStore
            .restoreCheckpoint({ ...before, fallbackToHead: false })
            .pipe(
              Effect.asVoid,
              Effect.catch((cause) =>
                Effect.logWarning("Could not put the files back after a failed rewind", {
                  scopeId: input.scope.id,
                  cause,
                }),
              ),
            );
          const restored = yield* checkpointStore
            .restoreCheckpoint({
              cwd,
              checkpointRef,
              fallbackToHead: false,
            })
            // What the copy lacks may still be there, and putting the copy back would delete it.
            .pipe(Effect.tapError(() => (kept === "all" ? putBack : Effect.void)));
          if (!restored) {
            return yield* new CheckpointRestoreError({
              scopeId: input.scope.id,
              checkpointId: input.checkpoint.id,
              cause: "Checkpoint ref is unavailable.",
            });
          }
          return kept === "none" ? null : withWorkspaceLock(input.scope.cwd, putBack);
        }),
      ).pipe(
        Effect.mapError((cause) =>
          isCheckpointRestoreError(cause)
            ? cause
            : new CheckpointRestoreError({
                scopeId: input.scope.id,
                checkpointId: input.checkpoint.id,
                cause,
              }),
        ),
      );

    const deleteStaleRefs: CheckpointServiceV2Shape["deleteStaleRefs"] = (input) =>
      withWorkspaceLock(
        input.scope.cwd,
        Effect.gen(function* () {
          // When we restored the files, this is still the snapshot for another rewind.
          // A late capture owns only its own refs, never the preceding turn's marker.
          const refs = new Set<CheckpointRef>();
          if (input.filesKept && input.keptRef) refs.add(movedStartRef(input.keptRef));
          for (const { ref } of input.checkpoints) {
            refs.add(ref);
            refs.add(movedStartRef(ref));
          }
          if (refs.size === 0) return;
          yield* checkpointStore.deleteCheckpointRefs({
            cwd: input.scope.cwd,
            checkpointRefs: [...refs],
          });
        }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new CheckpointDeleteStaleRefsError({
              scopeId: input.scope.id,
              checkpointIds: input.checkpoints.map((checkpoint) => checkpoint.id),
              cause,
            }),
        ),
      );

    return CheckpointServiceV2.of({
      prepareRootRunScope: (input) =>
        makeRootRunScope({ ...input, idAllocator }).pipe(
          Effect.mapError(
            (cause) =>
              new CheckpointRootScopePrepareError({
                threadId: input.threadId,
                runId: input.runId,
                cause,
              }),
          ),
        ),
      ensureScope,
      captureBaseline,
      materializeBaselineCheckpoint,
      capture,
      restore,
      deleteStaleRefs,
    } satisfies CheckpointServiceV2Shape);
  }),
);
