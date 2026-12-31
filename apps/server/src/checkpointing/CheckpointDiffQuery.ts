/**
 * CheckpointDiffQuery - Query interface for computed checkpoint diffs.
 *
 * Provides read-only diff operations across checkpoint snapshots used by
 * orchestration APIs.
 *
 * @module CheckpointDiffQuery
 */
import {
  type CheckpointRef,
  OrchestrationGetTurnDiffResult,
  type OrchestrationGetFullThreadDiffInput,
  type OrchestrationGetFullThreadDiffResult,
  type OrchestrationGetTurnDiffInput,
  type OrchestrationGetTurnDiffResult as OrchestrationGetTurnDiffResultType,
  type ThreadId,
} from "@t3tools/contracts";
import { isNotebookFile } from "@t3tools/shared/notebookPreview";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  checkpointRefForScopeOrdinal,
  movedStartRef,
} from "../orchestration-v2/CheckpointService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  CheckpointDiffResultInvalidError,
  CheckpointRefUnavailableError,
  CheckpointThreadNotFoundError,
  CheckpointTurnRangeUnavailableError,
  CheckpointWorkspacePathMissingError,
  type CheckpointServiceError,
} from "./Errors.ts";
import { collapseBinaryFormatPatches } from "../vcs/binaryFormatDiff.ts";
import * as CheckpointStore from "./CheckpointStore.ts";
import { isGitImport, parseTurnDiffFilesFromNumstat, type TurnDiffFileSummary } from "./Diffs.ts";

// Windows limits a command line to 32,767 characters. Leave room for the rest of git's arguments.
const MAX_PATHSPEC_CHARS = 24_000;

/** Splits files into pathspec lists that each fit on one git command line. Renames keep both paths together. */
function batchFilePaths(files: ReadonlyArray<TurnDiffFileSummary>) {
  const batches: string[][] = [];
  let batch: string[] = [];
  let length = 0;
  for (const file of files) {
    const paths = file.previousPath === undefined ? [file.path] : [file.previousPath, file.path];
    // Each pathspec also carries a `:(top,literal)` prefix and a separator.
    const size = paths.reduce((total, path) => total + path.length + 16, 0);
    if (batch.length > 0 && length + size > MAX_PATHSPEC_CHARS) {
      batches.push(batch);
      batch = [];
      length = 0;
    }
    batch.push(...paths);
    length += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/** Service tag for checkpoint diff queries. */
export class CheckpointDiffQuery extends Context.Service<
  CheckpointDiffQuery,
  {
    /**
     * Read the patch diff for a single turn checkpoint transition.
     *
     * Verifies checkpoint availability in both projection state and filesystem.
     */
    readonly getTurnDiff: (
      input: OrchestrationGetTurnDiffInput,
      policy?: { readonly requireAuthoredPaths?: true; readonly canReadFiles?: boolean },
    ) => Effect.Effect<OrchestrationGetTurnDiffResultType, CheckpointServiceError>;

    /**
     * Read the full patch diff across a thread range of checkpoints.
     *
     * Uses turn-diff semantics with `fromTurnCount = 0`.
     */
    readonly getFullThreadDiff: (
      input: OrchestrationGetFullThreadDiffInput,
      policy?: { readonly requireAuthoredPaths: true },
    ) => Effect.Effect<OrchestrationGetFullThreadDiffResult, CheckpointServiceError>;
  }
>()("t3/checkpointing/CheckpointDiffQuery") {}

const isTurnDiffResult = Schema.is(OrchestrationGetTurnDiffResult);

function buildTurnDiffResult(
  input: {
    readonly threadId: ThreadId;
    readonly fromTurnCount: number;
    readonly toTurnCount: number;
  },
  diff: string,
): OrchestrationGetTurnDiffResultType {
  return {
    threadId: input.threadId,
    fromTurnCount: input.fromTurnCount,
    toTurnCount: input.toTurnCount,
    diff,
  };
}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const checkpointStore = yield* CheckpointStore.CheckpointStore;
  const crypto = yield* Crypto.Crypto;

  const getTurnDiff: CheckpointDiffQuery["Service"]["getTurnDiff"] = Effect.fn("getTurnDiff")(
    function* (input, policy) {
      const operation = "CheckpointDiffQuery.getTurnDiff";
      const notebook = input.notebookPath;
      if (notebook !== undefined && (!policy?.canReadFiles || !isNotebookFile(notebook)))
        return buildTurnDiffResult(input, "");
      const ignoreWhitespace = notebook === undefined && (input.ignoreWhitespace ?? true);
      yield* Effect.annotateCurrentSpan({
        "checkpoint.thread_id": input.threadId,
        "checkpoint.from_turn_count": input.fromTurnCount,
        "checkpoint.to_turn_count": input.toTurnCount,
        "checkpoint.ignore_whitespace": ignoreWhitespace,
      });

      if (input.fromTurnCount === input.toTurnCount) {
        const emptyDiff = buildTurnDiffResult(input, "");
        if (!isTurnDiffResult(emptyDiff)) {
          return yield* new CheckpointDiffResultInvalidError({
            operation,
            threadId: input.threadId,
          });
        }
        return emptyDiff;
      }

      const projection = yield* threads.getCheckpointContext(input.threadId).pipe(
        Effect.mapError(
          () =>
            new CheckpointThreadNotFoundError({
              operation,
              threadId: input.threadId,
            }),
        ),
        Effect.withSpan("checkpoint.turnDiff.lookupContext"),
      );
      // A stopped or failed turn keeps its checkpoint too. Only a rewound one is gone.
      const keptRunIds = new Set(
        projection.runs.filter((run) => run.status !== "rolled_back").map((run) => run.id),
      );
      const readyCheckpoints = projection.checkpoints.filter(
        (checkpoint) =>
          checkpoint.status === "ready" &&
          checkpoint.appRunOrdinal !== null &&
          checkpoint.runId !== null &&
          keptRunIds.has(checkpoint.runId),
      );
      const maxTurnCount = readyCheckpoints.reduce(
        (max, checkpoint) => Math.max(max, checkpoint.appRunOrdinal ?? 0),
        0,
      );
      if (input.toTurnCount > maxTurnCount) {
        return yield* new CheckpointTurnRangeUnavailableError({
          operation,
          threadId: input.threadId,
          requestedTurnCount: input.toTurnCount,
          availableTurnCount: maxTurnCount,
        });
      }

      const requested = readyCheckpoints.find(
        (checkpoint) => checkpoint.appRunOrdinal === input.toTurnCount,
      );
      if (requested === undefined) {
        return yield* new CheckpointRefUnavailableError({
          operation,
          threadId: input.threadId,
          turnCount: input.toTurnCount,
          checkpoint: "to",
        });
      }

      const toScope = projection.checkpointScopes.find((scope) => scope.id === requested.scopeId);
      if (toScope === undefined) {
        return yield* new CheckpointWorkspacePathMissingError({
          operation,
          threadId: input.threadId,
        });
      }

      // The root scope is shared by every run in this thread. Its runId
      // tracks the latest owner, while ordinal zero stays the baseline.
      const firstScope =
        input.fromTurnCount === 0
          ? projection.checkpointScopes.find((scope) => scope.kind === "root_run")
          : undefined;
      // The turn before was rewound or has no checkpoint: this one kept the files it started from.
      const baselineRef = checkpointRefForScopeOrdinal({
        scopeId: toScope.id,
        ordinalWithinScope: input.fromTurnCount,
      }).pipe(
        Effect.provideService(Crypto.Crypto, crypto),
        Effect.map(
          (ref) =>
            projection.checkpoints.find(
              (checkpoint) =>
                checkpoint.runId === null &&
                checkpoint.status === "ready" &&
                checkpoint.ref === ref,
            )?.ref,
        ),
      );
      const lastCheckpointRef =
        input.fromTurnCount === 0
          ? firstScope === undefined
            ? undefined
            : yield* checkpointRefForScopeOrdinal({
                scopeId: firstScope.id,
                ordinalWithinScope: 0,
              }).pipe(Effect.provideService(Crypto.Crypto, crypto))
          : (readyCheckpoints.find((checkpoint) => checkpoint.appRunOrdinal === input.fromTurnCount)
              ?.ref ?? (yield* baselineRef));
      if (lastCheckpointRef === undefined) {
        return yield* new CheckpointRefUnavailableError({
          operation,
          threadId: input.threadId,
          turnCount: input.fromTurnCount,
          checkpoint: "from",
        });
      }

      // A move leaves a second baseline beside the previous turn's checkpoint. A rewind
      // can leave that baseline behind. Only the next kept turn can say if it still belongs.
      const inside = readyCheckpoints
        .flatMap(({ appRunOrdinal, ref }) =>
          appRunOrdinal !== null &&
          appRunOrdinal > input.fromTurnCount &&
          appRunOrdinal < input.toTurnCount
            ? [{ turn: appRunOrdinal, ref }]
            : [],
        )
        .sort((a, b) => a.turn - b.turn);
      if (input.fromTurnCount > 0)
        inside.unshift({ turn: input.fromTurnCount, ref: lastCheckpointRef });
      const readFolders = (checkpointRefs: ReadonlyArray<CheckpointRef>) =>
        checkpointStore.checkpointFolders({ cwd: toScope.cwd, checkpointRefs });
      const starts =
        inside.length === 0
          ? null
          : yield* readFolders(inside.map(({ ref }) => movedStartRef(ref)));
      // Most chats never moved. Only read the snapshots on either side of a marker.
      const around = new Set(
        inside.flatMap(({ ref }, index) =>
          starts?.has(movedStartRef(ref)) ? [ref, inside[index + 1]?.ref ?? requested.ref] : [],
        ),
      );
      if (around.size) around.add(requested.ref);
      let folders = around.size === 0 ? null : yield* readFolders([...around]);
      if (folders && !folders.has(requested.ref)) {
        return yield* new CheckpointRefUnavailableError({
          operation,
          threadId: input.threadId,
          turnCount: input.toTurnCount,
          checkpoint: "to",
        });
      }
      // If a snapshot next to a move is gone, use the next one still available.
      let available = inside;
      if (folders && folders.size < around.size) {
        const remaining = yield* readFolders([...inside.map(({ ref }) => ref), requested.ref]);
        folders = remaining;
        available = inside.filter(({ ref }) => remaining.has(ref));
      }
      let toTurnCount = input.toTurnCount;
      let toCheckpointRef = requested.ref;
      let fromCheckpointRef = lastCheckpointRef;
      for (const [index, { turn, ref }] of available.entries()) {
        const start = movedStartRef(ref);
        const from = starts?.get(start);
        const to = folders?.get(available[index + 1]?.ref ?? requested.ref);
        // A rename keeps the worktree id, a recreated worktree keeps its folder.
        if (
          !from ||
          !to ||
          (from.folder !== to.folder && (from.worktree === "?" || from.worktree !== to.worktree))
        )
          continue;
        if (turn === input.fromTurnCount) fromCheckpointRef = start;
        else {
          toTurnCount = turn;
          toCheckpointRef = ref;
          break;
        }
      }
      const range = { ...input, toTurnCount };

      const comparison = {
        cwd: toScope.cwd,
        fromCheckpointRef,
        toCheckpointRef,
        fallbackFromToHead: false,
        ignoreWhitespace,
      };
      // Leave out files that a pull, merge, or rebase brought in, matching the turn's file summary.
      // Owner reads can fall back; guest reads require a successful lookup. A
      // successful null means HEAD did not move, so all paths belong to this turn.
      const authoredResult = yield* checkpointStore
        .listAuthoredPaths(comparison)
        .pipe(Effect.option);
      if (policy?.requireAuthoredPaths && Option.isNone(authoredResult))
        return buildTurnDiffResult(range, "");
      const authoredPaths = Option.getOrNull(authoredResult);
      const files =
        authoredPaths === null && notebook === undefined
          ? []
          : yield* checkpointStore.diffCheckpoints({ ...comparison, format: "numstat" }).pipe(
              Effect.map(parseTurnDiffFilesFromNumstat),
              Effect.orElseSucceed(() => null),
            );
      if (policy?.requireAuthoredPaths && files === null) return buildTurnDiffResult(range, "");
      const knownFiles = files ?? [];
      if (policy?.requireAuthoredPaths && authoredPaths !== null && knownFiles.length === 0)
        return buildTurnDiffResult(range, "");
      const retainedFiles = knownFiles.filter(
        (file) =>
          (notebook === undefined || file.path === notebook) && !isGitImport(file, authoredPaths),
      );
      // Select retained paths before generating a patch, so imported bulk cannot exhaust its output limit.
      const diff =
        notebook === undefined && retainedFiles.length === knownFiles.length
          ? yield* checkpointStore
              .diffCheckpoints(comparison)
              .pipe(Effect.withSpan("checkpoint.turnDiff.diffCheckpoints"))
          : (yield* Effect.forEach(
              batchFilePaths(retainedFiles),
              (filePaths) =>
                checkpointStore
                  .diffCheckpoints({
                    ...comparison,
                    filePaths,
                    ...(notebook !== undefined && { fullContext: true }),
                  })
                  .pipe(Effect.withSpan("checkpoint.turnDiff.diffCheckpoints")),
              { concurrency: 4 },
            )).join("");

      const turnDiff = buildTurnDiffResult(range, collapseBinaryFormatPatches(diff));
      if (!isTurnDiffResult(turnDiff)) {
        return yield* new CheckpointDiffResultInvalidError({
          operation,
          threadId: input.threadId,
        });
      }

      return turnDiff;
    },
  );

  const getFullThreadDiff: CheckpointDiffQuery["Service"]["getFullThreadDiff"] = Effect.fn(
    "CheckpointDiffQuery.getFullThreadDiff",
  )(function* (input, policy) {
    const operation = "CheckpointDiffQuery.getFullThreadDiff";
    const ignoreWhitespace = input.ignoreWhitespace ?? true;
    yield* Effect.annotateCurrentSpan({
      "checkpoint.thread_id": input.threadId,
      "checkpoint.from_turn_count": 0,
      "checkpoint.to_turn_count": input.toTurnCount,
      "checkpoint.ignore_whitespace": ignoreWhitespace,
      "checkpoint.diff_kind": "full-thread",
    });

    if (input.toTurnCount === 0) {
      const emptyDiff = buildTurnDiffResult(
        {
          threadId: input.threadId,
          fromTurnCount: 0,
          toTurnCount: 0,
        },
        "",
      );
      if (!isTurnDiffResult(emptyDiff)) {
        return yield* new CheckpointDiffResultInvalidError({
          operation,
          threadId: input.threadId,
        });
      }
      return emptyDiff satisfies OrchestrationGetFullThreadDiffResult;
    }

    const turnDiff = yield* getTurnDiff(
      {
        threadId: input.threadId,
        fromTurnCount: 0,
        toTurnCount: input.toTurnCount,
        ignoreWhitespace,
      },
      policy,
    );
    if (!isTurnDiffResult(turnDiff)) {
      return yield* new CheckpointDiffResultInvalidError({
        operation,
        threadId: input.threadId,
      });
    }

    return turnDiff satisfies OrchestrationGetFullThreadDiffResult;
  });

  return CheckpointDiffQuery.of({
    getTurnDiff,
    getFullThreadDiff,
  });
});

export const layer = Layer.effect(CheckpointDiffQuery, make);
