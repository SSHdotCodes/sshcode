import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointRef,
  CheckpointScopeId,
  RunId,
  ThreadId,
  VcsUnsupportedOperationError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { checkpointRefForScopeOrdinal } from "../orchestration-v2/CheckpointService.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import type { ProjectionCheckpointContext } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as CheckpointDiffQuery from "./CheckpointDiffQuery.ts";
import * as CheckpointStore from "./CheckpointStore.ts";
import {
  CheckpointRefUnavailableError,
  CheckpointThreadNotFoundError,
  CheckpointTurnRangeUnavailableError,
} from "./Errors.ts";

const threadId = ThreadId.make("thread:checkpoint-diff-v2");
const firstRunId = RunId.make("run:checkpoint-diff-v2:1");
const secondRunId = RunId.make("run:checkpoint-diff-v2:2");
const firstScopeId = CheckpointScopeId.make("scope:checkpoint-diff-v2:1");
const secondScopeId = CheckpointScopeId.make("scope:checkpoint-diff-v2:2");
const secondRef = CheckpointRef.make("refs/t3/test/second");

function makeProjection(): ProjectionCheckpointContext {
  return {
    runs: [
      { id: firstRunId, ordinal: 1, status: "completed" },
      { id: secondRunId, ordinal: 2, status: "completed" },
    ],
    checkpointScopes: [
      { id: firstScopeId, runId: firstRunId, kind: "root_run", cwd: "/repo" },
      { id: secondScopeId, runId: secondRunId, kind: "root_run", cwd: "/repo" },
    ],
    checkpoints: [
      {
        scopeId: secondScopeId,
        runId: secondRunId,
        appRunOrdinal: 2,
        status: "ready",
        ref: secondRef,
      },
    ],
  };
}

function layerFor(input: {
  readonly projection: Effect.Effect<ProjectionCheckpointContext, OrchestratorProjectionError>;
  readonly diffCheckpoints?: CheckpointStore.CheckpointStore["Service"]["diffCheckpoints"];
  readonly authoredPaths?: ReadonlySet<string>;
  readonly authoredLookup?: CheckpointStore.CheckpointStore["Service"]["listAuthoredPaths"];
  readonly existingRefs?: ReadonlyArray<CheckpointRef>;
}) {
  return CheckpointDiffQuery.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getCheckpointContext: () => input.projection,
        }),
        Layer.mock(CheckpointStore.CheckpointStore)({
          diffCheckpoints: input.diffCheckpoints ?? (() => Effect.succeed("diff")),
          checkpointFolders: ({ checkpointRefs }) =>
            Effect.succeed(
              new Map(
                checkpointRefs
                  .filter((ref) => !ref.endsWith("-start") || input.existingRefs?.includes(ref))
                  .map((ref) => [ref, { folder: "project", worktree: "one" }]),
              ),
            ),
          listAuthoredPaths:
            input.authoredLookup ?? (() => Effect.succeed(input.authoredPaths ?? null)),
        }),
      ),
    ),
    Layer.provideMerge(NodeCrypto.layer),
  );
}

it.effect("keeps a text-looking PDF body out of turn diffs", () => {
  const layer = layerFor({
    projection: Effect.succeed(makeProjection()),
    diffCheckpoints: () =>
      Effect.succeed(
        [
          "diff --git a/report.pdf b/report.pdf",
          "--- /dev/null",
          "+++ b/report.pdf",
          "@@ -0,0 +1 @@",
          "+%PDF-1.4",
          "",
        ].join("\n"),
      ),
  });
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.equal(
      result.diff,
      "diff --git a/report.pdf b/report.pdf\nBinary files /dev/null and b/report.pdf differ\n",
    );
  }).pipe(Effect.provide(layer));
});

it.effect("computes V2 run diffs from projected checkpoint scopes", () => {
  const diffCheckpoints = vi.fn((_input: CheckpointStore.DiffCheckpointsInput) =>
    Effect.succeed("diff --git a/file b/file"),
  );
  const layer = layerFor({ projection: Effect.succeed(makeProjection()), diffCheckpoints });

  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });

    assert.deepEqual(result, {
      threadId,
      fromTurnCount: 0,
      toTurnCount: 2,
      diff: "diff --git a/file b/file",
    });
    assert.deepEqual(diffCheckpoints.mock.calls[0]?.[0], {
      cwd: "/repo",
      fromCheckpointRef: yield* checkpointRefForScopeOrdinal({
        scopeId: firstScopeId,
        ordinalWithinScope: 0,
      }),
      toCheckpointRef: secondRef,
      fallbackFromToHead: false,
      ignoreWhitespace: true,
    });
  }).pipe(Effect.provide(layer));
});

it.effect("leaves Git imports out of large turn diffs", () => {
  const ownPaths = Array.from({ length: 1_000 }, (_, index) => `src/module-${index}/file.ts`);
  const diffCheckpoints = vi.fn((input: CheckpointStore.DiffCheckpointsInput) =>
    Effect.succeed(
      input.format === "numstat"
        ? [...ownPaths, "upstream.ts"].map((path) => `1\t0\t${path}\0`).join("")
        : (input.filePaths ?? ["all"]).join("\n"),
    ),
  );
  const layer = layerFor({
    projection: Effect.succeed(makeProjection()),
    diffCheckpoints,
    authoredPaths: new Set(ownPaths),
  });

  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });

    const patchPaths = diffCheckpoints.mock.calls
      .map(([call]) => call)
      .filter((call) => call.format !== "numstat")
      .map((call) => call.filePaths ?? ["all"]);
    assert.isAbove(patchPaths.length, 1);
    assert.sameMembers(patchPaths.flat(), ownPaths);
  }).pipe(Effect.provide(layer));
});

it.effect("preserves the typed missing-thread error contract", () => {
  const layer = layerFor({
    projection: Effect.fail(new OrchestratorProjectionError({ threadId })),
  });

  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const error = yield* query
      .getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 1 })
      .pipe(Effect.flip);

    assert.instanceOf(error, CheckpointThreadNotFoundError);
    assert.deepEqual(
      { operation: error.operation, threadId: error.threadId },
      { operation: "CheckpointDiffQuery.getTurnDiff", threadId },
    );
  }).pipe(Effect.provide(layer));
});

it.effect("preserves the typed unavailable-range error contract", () => {
  const layer = layerFor({ projection: Effect.succeed(makeProjection()) });

  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const error = yield* query
      .getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 3 })
      .pipe(Effect.flip);

    assert.instanceOf(error, CheckpointTurnRangeUnavailableError);
    assert.deepEqual(
      {
        requestedTurnCount: error.requestedTurnCount,
        availableTurnCount: error.availableTurnCount,
      },
      { requestedTurnCount: 3, availableTurnCount: 2 },
    );
  }).pipe(Effect.provide(layer));
});

it.effect("excludes ready checkpoints from rolled-back runs", () => {
  const projection = makeProjection();
  const layer = layerFor({
    projection: Effect.succeed({
      ...projection,
      runs: projection.runs.map((run) =>
        run.id === secondRunId ? { ...run, status: "rolled_back" as const } : run,
      ),
      checkpoints: [
        {
          ...projection.checkpoints[0]!,
          scopeId: firstScopeId,
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        },
        ...projection.checkpoints,
      ],
    }),
  });

  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const error = yield* query
      .getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 })
      .pipe(Effect.flip);

    assert.instanceOf(error, CheckpointTurnRangeUnavailableError);
    assert.deepEqual(
      {
        requestedTurnCount: error.requestedTurnCount,
        availableTurnCount: error.availableTurnCount,
      },
      { requestedTurnCount: 2, availableTurnCount: 1 },
    );
  }).pipe(Effect.provide(layer));
});

it.effect("diffs a stopped or failed turn, and the turn after it", () =>
  Effect.gen(function* () {
    const stoppedRef = CheckpointRef.make("refs/t3/test/stopped");
    for (const status of ["interrupted", "cancelled", "failed"] as const) {
      const projection = makeProjection();
      const diffCheckpoints = vi.fn((_input: CheckpointStore.DiffCheckpointsInput) =>
        Effect.succeed("diff"),
      );
      yield* Effect.gen(function* () {
        const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
        yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 1 });
        yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
      }).pipe(
        Effect.provide(
          layerFor({
            projection: Effect.succeed({
              ...projection,
              runs: projection.runs.map((run) =>
                run.id === firstRunId ? { ...run, status } : run,
              ),
              checkpoints: [
                {
                  ...projection.checkpoints[0]!,
                  scopeId: firstScopeId,
                  runId: firstRunId,
                  appRunOrdinal: 1,
                  ref: stoppedRef,
                },
                ...projection.checkpoints,
              ],
            }),
            diffCheckpoints,
          }),
        ),
      );
      assert.equal(diffCheckpoints.mock.calls[0]?.[0].toCheckpointRef, stoppedRef);
      assert.equal(diffCheckpoints.mock.calls[1]?.[0].fromCheckpointRef, stoppedRef);
    }
  }),
);

it.effect.each([
  { saved: "today", appRunOrdinal: 1 },
  { saved: "by an older version", appRunOrdinal: null },
])("diffs the first turn after a rewind from the files saved $saved", ({ appRunOrdinal }) =>
  Effect.gen(function* () {
    const projection = makeProjection();
    const baselineRef = yield* checkpointRefForScopeOrdinal({
      scopeId: secondScopeId,
      ordinalWithinScope: 1,
    });
    const diffCheckpoints = vi.fn((_input: CheckpointStore.DiffCheckpointsInput) =>
      Effect.succeed("diff"),
    );
    yield* Effect.gen(function* () {
      const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
      // The rewound turn itself can't be opened.
      const own = yield* query
        .getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 1 })
        .pipe(Effect.result);
      assert.equal(own._tag, "Failure");
    }).pipe(
      Effect.provide(
        layerFor({
          projection: Effect.succeed({
            ...projection,
            runs: projection.runs.map((run) =>
              run.id === firstRunId ? { ...run, status: "rolled_back" as const } : run,
            ),
            checkpoints: [
              // It replaced the checkpoint of the rewound turn.
              {
                ...projection.checkpoints[0]!,
                runId: null,
                appRunOrdinal,
                ref: baselineRef,
              },
              ...projection.checkpoints,
            ],
          }),
          diffCheckpoints,
        }),
      ),
    );
    assert.equal(diffCheckpoints.mock.calls[0]?.[0].fromCheckpointRef, baselineRef);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("diffs the first turn in another worktree from the files it found there", () => {
  const projection = makeProjection();
  const firstRef = CheckpointRef.make("refs/t3/test/first");
  const startRef = CheckpointRef.make("refs/t3/test/first-start");
  const diffCheckpoints = vi.fn((_input: CheckpointStore.DiffCheckpointsInput) =>
    Effect.succeed("diff"),
  );
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
    assert.equal(diffCheckpoints.mock.calls[0]?.[0].fromCheckpointRef, startRef);
  }).pipe(
    Effect.provide(
      layerFor({
        projection: Effect.succeed({
          ...projection,
          checkpoints: [
            {
              ...projection.checkpoints[0]!,
              scopeId: firstScopeId,
              runId: firstRunId,
              appRunOrdinal: 1,
              ref: firstRef,
            },
            ...projection.checkpoints,
          ],
        }),
        diffCheckpoints,
        existingRefs: [startRef],
      }),
    ),
  );
});

it.effect("preserves the typed missing-baseline-ref error contract", () => {
  const projection = makeProjection();
  const layer = layerFor({
    projection: Effect.succeed({
      ...projection,
      checkpointScopes: projection.checkpointScopes.map((scope) => ({
        ...scope,
        kind: "tool" as const,
      })),
    }),
  });

  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const error = yield* query
      .getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 })
      .pipe(Effect.flip);

    assert.instanceOf(error, CheckpointRefUnavailableError);
    assert.deepEqual(
      { checkpoint: error.checkpoint, turnCount: error.turnCount },
      { checkpoint: "from", turnCount: 0 },
    );
  }).pipe(Effect.provide(layer));
});

it.effect(
  "restricted turn and full-thread diffs fail closed when authored paths are unavailable",
  () => {
    const diffCheckpoints = vi.fn(() => Effect.succeed("PRIVATE_IMPORTED_DIFF"));
    return Effect.gen(function* () {
      const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      for (const result of [
        yield* query.getTurnDiff(
          { threadId, fromTurnCount: 0, toTurnCount: 2 },
          { requireAuthoredPaths: true },
        ),
        yield* query.getFullThreadDiff(
          { threadId, toTurnCount: 2 },
          { requireAuthoredPaths: true },
        ),
      ])
        assert.equal(result.diff, "");
      assert.equal(diffCheckpoints.mock.calls.length, 0);
    }).pipe(
      Effect.provide(
        layerFor({
          projection: Effect.succeed(makeProjection()),
          diffCheckpoints,
          authoredLookup: () =>
            Effect.fail(
              new VcsUnsupportedOperationError({
                operation: "test",
                kind: "git",
                detail: "lookup failed",
              }),
            ),
        }),
      ),
    );
  },
);

it.effect("guest diffs hide files when either the authored-path query or file summary fails", () =>
  Effect.gen(function* () {
    for (const failure of ["authored", "numstat"]) {
      let patches = 0;
      const error = new VcsUnsupportedOperationError({
        operation: "test",
        kind: "git",
        detail: "lookup failed",
      });
      const layer = layerFor({
        projection: Effect.succeed(makeProjection()),
        authoredLookup: () =>
          failure === "authored" ? Effect.fail(error) : Effect.succeed(new Set(["owned.ts"])),
        diffCheckpoints: (input) => {
          if (input.format === "numstat") return Effect.fail(error);
          patches++;
          return Effect.succeed("PRIVATE_IMPORT");
        },
      });
      const result = yield* Effect.gen(function* () {
        const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
        return yield* query.getFullThreadDiff(
          { threadId, toTurnCount: 2 },
          { requireAuthoredPaths: true },
        );
      }).pipe(Effect.provide(layer));
      assert.equal(result.diff, "");
      assert.equal(patches, 0);
    }
  }),
);

it.effect("guest diffs still render when the successful lookup proves HEAD did not move", () =>
  Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff(
      { threadId, toTurnCount: 2 },
      { requireAuthoredPaths: true },
    );
    assert.equal(result.diff, "diff");
  }).pipe(Effect.provide(layerFor({ projection: Effect.succeed(makeProjection()) }))),
);

it.effect("expands only the requested notebook among the turn's own edits", () => {
  const layer = layerFor({
    projection: Effect.succeed(makeProjection()),
    authoredPaths: new Set(["trial.ipynb", "other.md"]),
    diffCheckpoints: (input) =>
      Effect.succeed(
        input.format === "numstat"
          ? ["trial.ipynb", "other.md", "pulled.ipynb"].map((name) => `1\t1\t${name}\0`).join("")
          : input.fullContext
            ? (input.filePaths ?? []).join(",")
            : "partial",
      ),
  });
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const request = { threadId, fromTurnCount: 0, toTurnCount: 2, notebookPath: "trial.ipynb" };
    const access = { canReadFiles: true };
    assert.equal((yield* query.getTurnDiff(request, access)).diff, "trial.ipynb");
    assert.equal((yield* query.getTurnDiff(request)).diff, "");
    assert.equal(
      (yield* query.getTurnDiff({ ...request, notebookPath: "other.md" }, access)).diff,
      "",
    );
    assert.equal(
      (yield* query.getTurnDiff({ ...request, notebookPath: "pulled.ipynb" }, access)).diff,
      "",
    );
    assert.equal((yield* query.getTurnDiff(request, { requireAuthoredPaths: true })).diff, "");
  }).pipe(Effect.provide(layer));
});
