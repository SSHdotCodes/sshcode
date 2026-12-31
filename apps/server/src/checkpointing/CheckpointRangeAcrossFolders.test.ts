import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  NodeId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2CheckpointScope,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import type { ProjectionCheckpointContext } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CheckpointDiffQuery from "./CheckpointDiffQuery.ts";
import * as CheckpointStore from "./CheckpointStore.ts";

const layerRealGit = CheckpointService.layer.pipe(
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(CheckpointStore.layer),
  Layer.provideMerge(VcsDriverRegistry.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-range-folders-" })),
  Layer.provideMerge(NodeServices.layer),
);

const threadId = ThreadId.make("thread:range-folders");
const scopeId = CheckpointScopeId.make("scope:range-folders");

// "Since review" and "All turns" compare several turns at once. Between two of them the
// chat can have moved to another worktree (branch picker). Single turns handle that already.
it.effect.each([false, true])("diffs across folders, rewind first move: %s", (rewind) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const store = yield* CheckpointStore.CheckpointStore;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-range-folders-" });
    const project = path.join(root, "project");
    const worktree = path.join(root, "worktree");
    yield* fileSystem.makeDirectory(project);
    const git = (...args: ReadonlyArray<string>) =>
      vcsProcess.run({
        operation: "test.git",
        command: "git",
        cwd: project,
        args: ["-c", "user.name=Test", "-c", "user.email=test@test.com", ...args],
        timeoutMs: 10_000,
      });
    // Different words in each file, so Git does not take one for a renamed other.
    const write = (file: string) =>
      fileSystem.writeFileString(file, `${path.basename(file)} has its own words\n`);
    yield* git("init");
    yield* git("commit", "--allow-empty", "-m", "start");
    yield* git("worktree", "add", "-b", "other", worktree);

    const scopeIn = (cwd: string): OrchestrationV2CheckpointScope => ({
      id: scopeId,
      threadId,
      runId: RunId.make("run:range-folders:1"),
      nodeId: NodeId.make("node:range-folders"),
      parentScopeId: null,
      providerThreadId: ProviderThreadId.make("provider-thread:range-folders"),
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd,
      createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
    });
    const turn = (ordinal: number, cwd: string) =>
      Effect.gen(function* () {
        const scope = scopeIn(cwd);
        const runId = RunId.make(`run:range-folders:${ordinal}`);
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: ordinal - 1 });
        yield* write(path.join(cwd, `turn-${ordinal}`));
        return yield* checkpoints.capture({
          scope,
          ordinalWithinScope: ordinal,
          runId,
          nodeId: scope.nodeId!,
          appRunOrdinal: ordinal,
          capturedAt: scope.createdAt,
        });
      });

    // Another chat's unfinished work lies in the project folder.
    yield* write(path.join(project, "unsaved-work"));
    const captured = [yield* turn(1, project), yield* turn(2, project)];
    yield* write(path.join(worktree, "draft"));
    const third = yield* turn(3, worktree);
    // Rewinding removes the checkpoint but leaves its starting point beside turn 2.
    if (rewind) yield* store.deleteCheckpointRefs({ cwd: project, checkpointRefs: [third.ref] });
    else captured.push(third);
    captured.push(
      yield* turn(4, rewind ? project : worktree),
      yield* turn(5, rewind ? worktree : project),
    );

    const context: ProjectionCheckpointContext = {
      runs: (rewind ? [...captured, third] : captured).map((checkpoint) => ({
        id: checkpoint.runId!,
        ordinal: checkpoint.appRunOrdinal!,
        status: checkpoint === third && rewind ? ("rolled_back" as const) : ("completed" as const),
      })),
      checkpointScopes: [
        {
          id: scopeId,
          runId: captured.at(-1)!.runId,
          kind: "root_run",
          cwd: rewind ? worktree : project,
        },
      ],
      checkpoints: captured.map(({ scopeId, runId, appRunOrdinal, status, ref }) => ({
        scopeId,
        runId,
        appRunOrdinal,
        status,
        ref,
      })),
    };
    const files = (fromTurnCount: number, through = 5) =>
      Effect.gen(function* () {
        const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
        const { diff, toTurnCount } =
          fromTurnCount === 0
            ? yield* query.getFullThreadDiff({ threadId, toTurnCount: through })
            : yield* query.getTurnDiff({ threadId, fromTurnCount, toTurnCount: through });
        return {
          toTurnCount,
          paths: [...diff.matchAll(/^diff --git a\/(\S+) /gm)].map((match) => match[1]).toSorted(),
        };
      }).pipe(
        Effect.provide(
          CheckpointDiffQuery.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(CheckpointStore.CheckpointStore, store),
                Layer.mock(ThreadManagement.ThreadManagementService)({
                  getCheckpointContext: () => Effect.succeed(context),
                  getThreadShell: () => Effect.succeed(null as never),
                }),
              ),
            ),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );

    if (rewind) {
      // A later move into the worktree does not make the marker for turn 3 valid again.
      for (const through of [4, 5]) {
        assert.deepEqual(yield* files(0, through), {
          toTurnCount: 4,
          paths: ["turn-1", "turn-2", "turn-4"],
        });
        assert.deepEqual(yield* files(2, through), { toTurnCount: 4, paths: ["turn-4"] });
      }
      assert.deepEqual(yield* files(4), { toTurnCount: 5, paths: ["turn-5"] });
      return;
    }
    // Each read ends at the first move. Resume there to see everything, once.
    assert.deepEqual(yield* files(2, 3), { toTurnCount: 3, paths: ["turn-3"] });
    assert.deepEqual(yield* files(2), { toTurnCount: 4, paths: ["turn-3", "turn-4"] });
    assert.deepEqual(yield* files(4), { toTurnCount: 5, paths: ["turn-5"] });
    assert.deepEqual(yield* files(1), { toTurnCount: 2, paths: ["turn-2"] });
    assert.deepEqual(yield* files(0), { toTurnCount: 2, paths: ["turn-1", "turn-2"] });

    // Turn four still has the complete changes since the move, even if turn three is gone.
    yield* store.deleteCheckpointRefs({ cwd: project, checkpointRefs: [third.ref] });
    assert.deepEqual(yield* files(2, 4), { toTurnCount: 4, paths: ["turn-3", "turn-4"] });
    assert.equal((yield* files(2, 3).pipe(Effect.result))._tag, "Failure");
    assert.equal((yield* files(3, 4).pipe(Effect.result))._tag, "Failure");
    // A move before the missing end must not turn the error into a partial success.
    yield* store.deleteCheckpointRefs({ cwd: project, checkpointRefs: [captured.at(-1)!.ref] });
    assert.equal((yield* files(0, 5).pipe(Effect.result))._tag, "Failure");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);
