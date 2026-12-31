import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import {
  type CheckpointRef,
  CheckpointScopeId,
  NodeId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2CheckpointScope,
  VcsProcessTimeoutError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

it.effect.each([false, true, "interrupt"] as const)(
  "materializes baseline, lookup fails=%s",
  (lookupFails) => {
    const scope: OrchestrationV2CheckpointScope = {
      id: CheckpointScopeId.make("checkpoint-scope:materialize-baseline"),
      threadId: ThreadId.make("thread:materialize-baseline"),
      runId: RunId.make("run:materialize-baseline:3"),
      nodeId: NodeId.make("node:materialize-baseline:3"),
      parentScopeId: null,
      providerThreadId: ProviderThreadId.make("provider-thread:materialize-baseline"),
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: "/repo",
      createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
    };
    const hasCheckpointRef = vi.fn((_input: CheckpointStore.RestoreCheckpointInput) =>
      lookupFails === "interrupt"
        ? Effect.interrupt
        : lookupFails
          ? Effect.fail(
              new VcsProcessTimeoutError({
                operation: "test.ref",
                command: "git",
                cwd: "/repo",
                timeoutMs: 30000,
              }),
            )
          : Effect.succeed(true),
    );
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          Layer.mock(CheckpointStore.CheckpointStore)({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef,
            captureCheckpoint: () => Effect.void,
          }),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      if (lookupFails === "interrupt") {
        const exit = yield* Effect.exit(
          checkpoints.materializeBaselineCheckpoint({ scope, ordinalWithinScope: 2 }),
        );
        assert.isTrue(Exit.hasInterrupts(exit));
        const captureExit = yield* Effect.exit(
          checkpoints.capture({
            scope,
            ordinalWithinScope: 1,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: 1,
            capturedAt: scope.createdAt,
          }),
        );
        assert.isTrue(Exit.hasInterrupts(captureExit));
        return;
      }
      const baseline = yield* checkpoints.materializeBaselineCheckpoint({
        scope,
        ordinalWithinScope: 2,
      });

      assert.equal(baseline.ordinalWithinScope, 2);
      assert.equal(
        baseline.ref,
        yield* CheckpointService.checkpointRefForScopeOrdinal({
          scopeId: scope.id,
          ordinalWithinScope: 2,
        }),
      );
      assert.equal(baseline.status, lookupFails ? "missing" : "ready");
      assert.deepEqual(hasCheckpointRef.mock.calls[0]?.[0], {
        cwd: scope.cwd,
        checkpointRef: baseline.ref,
      });
    }).pipe(Effect.provide(layerTest));
  },
);

const baselineScope = (name: string, cwd: string): OrchestrationV2CheckpointScope => ({
  id: CheckpointScopeId.make(`checkpoint-scope:${name}`),
  threadId: ThreadId.make(`thread:${name}`),
  runId: RunId.make(`run:${name}`),
  nodeId: NodeId.make(`node:${name}`),
  parentScopeId: null,
  providerThreadId: ProviderThreadId.make(`provider-thread:${name}`),
  kind: "root_run",
  ordinalWithinParent: 0,
  advancesAppRunCount: true,
  cwd,
  createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
});

it.effect("reads what a turn changed beside the snapshot, not after it", () => {
  const seen: Array<string> = [];
  const step = <A>(name: string, value: A) =>
    Effect.sync(() => seen.push(`${name} starts`)).pipe(
      Effect.andThen(Effect.yieldNow),
      Effect.andThen(Effect.sync(() => seen.push(`${name} ends`))),
      Effect.as(value),
    );
  const layerTest = CheckpointService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        Layer.mock(CheckpointStore.CheckpointStore)({
          isGitRepository: () => Effect.succeed(true),
          captureCheckpoint: () => step("snapshot", undefined),
          hasCheckpointRef: () => step("lookup", true),
          diffCheckpoints: () => step("diff", "3\t1\tsrc/a.ts\0"),
          listAuthoredPaths: () => step("authored", null),
        }),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
  return Effect.gen(function* () {
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const scope = baselineScope("beside", "/repo");
    const checkpoint = yield* checkpoints.capture({
      scope,
      ordinalWithinScope: 1,
      runId: scope.runId!,
      nodeId: scope.nodeId!,
      appRunOrdinal: 1,
      capturedAt: scope.createdAt,
    });
    assert.equal(checkpoint.status, "ready");
    assert.deepEqual(
      checkpoint.files.map((file) => file.path),
      ["src/a.ts"],
    );
    assert.isBelow(seen.indexOf("lookup starts"), seen.indexOf("snapshot ends"));
    assert.isBelow(seen.indexOf("authored starts"), seen.indexOf("diff ends"));
    // The diff needs the snapshot.
    assert.isBelow(seen.indexOf("snapshot ends"), seen.indexOf("diff starts"));
  }).pipe(Effect.provide(layerTest));
});

const timeoutError = (cwd: string) =>
  new VcsProcessTimeoutError({ operation: "test.capture", command: "git", cwd, timeoutMs: 1 });

/** Snapshots that end only when the test says so, and the refs that exist so far. */
const makeBaselineHarness = Effect.gen(function* () {
  interface Snapshot {
    readonly cwd: string;
    readonly refs: ReadonlyArray<CheckpointRef>;
    readonly finish: Deferred.Deferred<void, VcsProcessTimeoutError>;
  }
  const begun = yield* Queue.unbounded<Snapshot>();
  const stored = new Set<CheckpointRef>();
  const taken: Array<ReadonlyArray<CheckpointRef>> = [];
  const interrupted: Array<ReadonlyArray<CheckpointRef>> = [];
  const lookups: Array<ReadonlyArray<CheckpointRef>> = [];
  const joined = yield* Queue.unbounded<string>();
  /** File lists being read, each held until the test lets all of them go. */
  const listing = yield* Queue.unbounded<CheckpointRef>();
  const listed = yield* Deferred.make<void>();
  // The folder is the last thing a start looks up: the step after it joins a snapshot.
  const layerFileSystem = Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fileSystem) =>
      FileSystem.FileSystem.of({
        ...fileSystem,
        realPath: (path) =>
          fileSystem.realPath(path).pipe(Effect.tap(() => Queue.offer(joined, path))),
      }),
    ),
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const layer = CheckpointService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        Layer.mock(CheckpointStore.CheckpointStore)({
          isGitRepository: () => Effect.succeed(true),
          hasCheckpointRef: ({ checkpointRef }) => Effect.sync(() => stored.has(checkpointRef)),
          missingCheckpointRefs: ({ checkpointRefs }) =>
            Effect.sync(() => {
              lookups.push(checkpointRefs);
              return checkpointRefs.filter((ref) => !stored.has(ref));
            }),
          captureCheckpoint: ({ cwd, checkpointRef, additionalRefs = [] }) =>
            Effect.gen(function* () {
              const refs = [checkpointRef, ...additionalRefs];
              const finish = yield* Deferred.make<void, VcsProcessTimeoutError>();
              taken.push(refs);
              yield* Queue.offer(begun, { cwd, refs, finish });
              yield* Deferred.await(finish).pipe(
                Effect.onInterrupt(() => Effect.sync(() => interrupted.push(refs))),
              );
              for (const ref of refs) stored.add(ref);
            }),
          diffCheckpoints: ({ toCheckpointRef }) =>
            Queue.offer(listing, toCheckpointRef).pipe(
              Effect.andThen(Deferred.await(listed)),
              Effect.as("1\t2\tfile.txt\0"),
            ),
          listAuthoredPaths: () => Effect.succeed(null),
        }),
      ),
    ),
    Layer.provideMerge(layerFileSystem),
  );
  const refAt = (ordinalWithinScope: number) => (name: string) =>
    CheckpointService.checkpointRefForScopeOrdinal({
      scopeId: baselineScope(name, "").id,
      ordinalWithinScope,
    }).pipe(Effect.provide(NodeServices.layer));
  const refOf = refAt(0);
  const awaitJoined = (starts: number) =>
    Queue.takeN(joined, starts).pipe(Effect.andThen(Effect.yieldNow));
  const fileSystem = yield* FileSystem.FileSystem;
  const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-baseline-" });
  return {
    begun,
    stored,
    taken,
    interrupted,
    lookups,
    layer,
    refOf,
    refAt,
    awaitJoined,
    folder,
    listing,
    listed,
  };
});

/** Asks for a chat's first baseline and checks its own ref exists the moment it is answered. */
const askBaseline = (
  stored: ReadonlySet<CheckpointRef>,
  ref: CheckpointRef,
  name: string,
  cwd: string,
) =>
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    yield* checkpoints.captureBaseline({ scope: baselineScope(name, cwd), ordinalWithinScope: 0 });
    assert.isTrue(stored.has(ref), `${name} was answered before its baseline existed`);
  });

it.effect("starts waiting in one folder share the next snapshot, never the running one", () =>
  Effect.gen(function* () {
    const { begun, stored, taken, lookups, layer, refOf, awaitJoined, folder } =
      yield* makeBaselineHarness;
    const names = ["first", "second", "third", "fourth"];
    const refs = yield* Effect.forEach(names, refOf);
    yield* Effect.gen(function* () {
      const ask = (index: number) =>
        askBaseline(stored, refs[index]!, names[index]!, folder).pipe(Effect.forkChild);
      const first = yield* ask(0);
      const running = yield* Queue.take(begun);
      assert.deepStrictEqual(running.refs, refs.slice(0, 1));

      // These ask while a snapshot is under way: it may have read their files already.
      const later = [yield* ask(1), yield* ask(2), yield* ask(3)];
      yield* awaitJoined(4);
      assert.strictEqual(taken.length, 1);
      yield* Deferred.succeed(running.finish, undefined);
      yield* Fiber.join(first);

      const next = yield* Queue.take(begun);
      assert.sameMembers([...next.refs], refs.slice(1));
      assert.isFalse(refs.slice(1).some((ref) => stored.has(ref)));
      yield* Deferred.succeed(next.finish, undefined);
      yield* Effect.forEach(later, Fiber.join);
      assert.strictEqual(taken.length, 2);
      assert.strictEqual(lookups.length, 1);

      // A start whose baseline exists already takes no snapshot and overwrites nothing.
      yield* askBaseline(stored, refs[2]!, names[2]!, folder);
      assert.strictEqual(taken.length, 2);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("agents that finish together in one folder share a snapshot and list files at once", () =>
  Effect.gen(function* () {
    const harness = yield* makeBaselineHarness;
    const { begun, stored, taken, layer, awaitJoined, folder, listing, listed } = harness;
    const { refAt, refOf } = harness;
    const names = ["first", "second", "third"];
    const refs = yield* Effect.forEach(names, refAt(1));
    for (const name of names) stored.add(yield* refOf(name));
    // A retried capture replaces what an earlier try left.
    stored.add(refs[2]!);
    const starting = yield* refOf("starting");
    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const finish = (name: string) => {
        const scope = baselineScope(name, folder);
        return checkpoints
          .capture({
            scope,
            runId: scope.runId,
            nodeId: scope.nodeId,
            ordinalWithinScope: 1,
            appRunOrdinal: 1,
            capturedAt: scope.createdAt,
          })
          .pipe(Effect.forkChild);
      };
      const first = yield* finish("first");
      const running = yield* Queue.take(begun);
      const later = [yield* finish("second"), yield* finish("third")];
      const start = yield* askBaseline(stored, starting, "starting", folder).pipe(Effect.forkChild);
      yield* awaitJoined(4);
      yield* Deferred.succeed(running.finish, undefined);
      // The next snapshot does not wait for the first agent's file list.
      const then: Array<ReadonlyArray<CheckpointRef>> = [];
      for (let index = 0; index < 2; index++) {
        const next = yield* Queue.take(begun);
        then.push(next.refs);
        yield* Deferred.succeed(next.finish, undefined);
      }
      // Turns that end share one snapshot, whichever asked first, and one that starts takes its own.
      assert.sameDeepMembers(
        then.map((taken) => taken.toSorted()),
        [[refs[1]!, refs[2]!].toSorted(), [starting]],
      );
      yield* Fiber.join(start);
      assert.sameMembers(yield* Queue.takeN(listing, 3), refs);
      yield* Deferred.succeed(listed, undefined);
      for (const [index, fiber] of [first, ...later].entries()) {
        const checkpoint = yield* Fiber.join(fiber);
        assert.strictEqual(checkpoint.status, "ready");
        assert.strictEqual(checkpoint.ref, refs[index]);
        assert.deepStrictEqual(checkpoint.files, [
          { path: "file.txt", kind: "modified", additions: 1, deletions: 2 },
        ]);
      }
      assert.strictEqual(taken.length, 3);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a stopped start leaves the shared snapshot running for the others", () =>
  Effect.gen(function* () {
    const { begun, stored, taken, interrupted, layer, refOf, awaitJoined, folder } =
      yield* makeBaselineHarness;
    const names = ["running", "stopped-early", "stopped-late", "stays", "after"];
    const refs = yield* Effect.forEach(names, refOf);
    yield* Effect.gen(function* () {
      const ask = (index: number) =>
        askBaseline(stored, refs[index]!, names[index]!, folder).pipe(Effect.forkChild);
      const first = yield* ask(0);
      const running = yield* Queue.take(begun);
      const [early, late, stays] = [yield* ask(1), yield* ask(2), yield* ask(3)];
      yield* awaitJoined(4);
      yield* Fiber.interrupt(early);
      yield* Deferred.succeed(running.finish, undefined);
      yield* Fiber.join(first);

      const shared = yield* Queue.take(begun);
      assert.sameMembers([...shared.refs], [refs[2], refs[3]]);
      yield* Fiber.interrupt(late);
      assert.deepStrictEqual(interrupted, []);
      yield* Deferred.succeed(shared.finish, undefined);
      yield* Fiber.join(stays);
      assert.strictEqual(taken.length, 2);

      // Nobody waits any more: the snapshot ends and the folder is free for the next start.
      const alone = yield* ask(4);
      const abandoned = yield* Queue.take(begun);
      yield* Fiber.interrupt(alone);
      assert.deepStrictEqual(interrupted, [abandoned.refs]);
      const again = yield* ask(4);
      yield* Deferred.succeed((yield* Queue.take(begun)).finish, undefined);
      yield* Fiber.join(again);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a failed shared snapshot falls back to one per start, each with its own outcome", () =>
  Effect.gen(function* () {
    const { begun, stored, taken, layer, refOf, awaitJoined, folder } = yield* makeBaselineHarness;
    const names = ["running", "good", "bad", "also-good"];
    const refs = yield* Effect.forEach(names, refOf);
    yield* Effect.gen(function* () {
      const ask = (index: number) =>
        askBaseline(stored, refs[index]!, names[index]!, folder).pipe(
          Effect.exit,
          Effect.forkChild,
        );
      const first = yield* ask(0);
      const running = yield* Queue.take(begun);
      const others = [yield* ask(1), yield* ask(2), yield* ask(3)];
      yield* awaitJoined(4);
      // On its own a failure is that start's own, and is not tried a second time.
      yield* Deferred.fail(running.finish, timeoutError(folder));
      assert.isTrue(Exit.isFailure(yield* Fiber.join(first)));

      const shared = yield* Queue.take(begun);
      assert.strictEqual(shared.refs.length, 3);
      yield* Deferred.fail(shared.finish, timeoutError(folder));
      for (let index = 0; index < 3; index += 1) {
        const own = yield* Queue.take(begun);
        assert.strictEqual(own.refs.length, 1);
        yield* own.refs[0] === refs[2]
          ? Deferred.fail(own.finish, timeoutError(folder))
          : Deferred.succeed(own.finish, undefined);
      }
      const [good, bad, alsoGood] = yield* Effect.forEach(others, Fiber.join);
      assert.isTrue(Exit.isSuccess(good!));
      assert.isTrue(Exit.isFailure(bad!));
      assert.isTrue(Exit.isSuccess(alsoGood!));
      assert.strictEqual(taken.length, 5);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("only starts in the same real folder share a snapshot", () =>
  Effect.gen(function* () {
    const { begun, stored, layer, refOf, awaitJoined, folder: root } = yield* makeBaselineHarness;
    const names = ["blocker", "one", "two", "other-folder", "retargeted"];
    const refs = yield* Effect.forEach(names, refOf);
    yield* Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const [left, right, link] = ["left", "right", "link"].map((name) => path.join(root, name));
      yield* fileSystem.makeDirectory(left!);
      yield* fileSystem.makeDirectory(right!);
      yield* fileSystem.symlink(left!, link!);
      const ask = (index: number, cwd: string) =>
        askBaseline(stored, refs[index]!, names[index]!, cwd).pipe(Effect.forkChild);

      const blocker = yield* ask(0, link!);
      const running = yield* Queue.take(begun);
      const waiting = [yield* ask(1, link!), yield* ask(2, link!)];
      // Another folder has its own lock and starts at once.
      const other = yield* ask(3, right!);
      const inOther = yield* Queue.take(begun);
      assert.deepStrictEqual([inOther.cwd, inOther.refs], [right, [refs[3]]]);
      yield* awaitJoined(4);
      // The same path now means another folder, so this start is not one of those waiting.
      yield* fileSystem.remove(link!);
      yield* fileSystem.symlink(right!, link!);
      const retargeted = yield* ask(4, link!);
      yield* awaitJoined(1);

      yield* Deferred.succeed(running.finish, undefined);
      yield* Deferred.succeed(inOther.finish, undefined);
      const together = yield* Queue.take(begun);
      assert.sameMembers([...together.refs], [refs[1], refs[2]]);
      yield* Deferred.succeed(together.finish, undefined);
      const own = yield* Queue.take(begun);
      assert.deepStrictEqual(own.refs, refs.slice(4));
      yield* Deferred.succeed(own.finish, undefined);
      yield* Effect.forEach([blocker, ...waiting, other, retargeted], Fiber.join);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

/** Ends a chat's first turn: its checkpoint, whose ref exists the moment it is answered. */
const askCapture = (stored: ReadonlySet<CheckpointRef>, name: string, cwd: string) =>
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const scope = baselineScope(name, cwd);
    const checkpoint = yield* checkpoints.capture({
      scope,
      runId: scope.runId!,
      nodeId: scope.nodeId!,
      ordinalWithinScope: 1,
      appRunOrdinal: 1,
      capturedAt: scope.createdAt,
    });
    assert.strictEqual(checkpoint.threadId, scope.threadId);
    assert.strictEqual(stored.has(checkpoint.ref), checkpoint.status === "ready");
    return checkpoint;
  });

it.effect(
  "turns that end in one folder share the next snapshot, each with its own checkpoint",
  () =>
    Effect.gen(function* () {
      const { begun, stored, taken, layer, awaitJoined, folder } = yield* makeBaselineHarness;
      yield* Effect.gen(function* () {
        const ask = (name: string) => askCapture(stored, name, folder).pipe(Effect.forkChild);
        const first = yield* ask("first");
        const running = yield* Queue.take(begun);
        const later = yield* Effect.forEach(["second", "third", "fourth"], ask);
        yield* awaitJoined(4);
        yield* Deferred.succeed(running.finish, undefined);
        assert.deepStrictEqual(running.refs, [(yield* Fiber.join(first)).ref]);

        const next = yield* Queue.take(begun);
        yield* Deferred.succeed(next.finish, undefined);
        const checkpoints = yield* Effect.forEach(later, Fiber.join);
        assert.sameMembers(
          [...next.refs],
          checkpoints.map(({ ref }) => ref),
        );
        assert.deepStrictEqual(
          checkpoints.map(({ status }) => status),
          ["ready", "ready", "ready"],
        );
        assert.strictEqual(taken.length, 2);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a failed shared snapshot costs no other turn its checkpoint", () =>
  Effect.gen(function* () {
    const { begun, stored, layer, awaitJoined, folder } = yield* makeBaselineHarness;
    yield* Effect.gen(function* () {
      const ask = (name: string) => askCapture(stored, name, folder).pipe(Effect.forkChild);
      const first = yield* ask("first");
      const running = yield* Queue.take(begun);
      const later = yield* Effect.forEach(["good", "bad"], ask);
      yield* awaitJoined(3);
      yield* Deferred.succeed(running.finish, undefined);
      yield* Fiber.join(first);

      yield* Deferred.fail((yield* Queue.take(begun)).finish, timeoutError(folder));
      yield* Deferred.succeed((yield* Queue.take(begun)).finish, undefined);
      yield* Deferred.fail((yield* Queue.take(begun)).finish, timeoutError(folder));
      const checkpoints = yield* Effect.forEach(later, Fiber.join);
      assert.sameMembers(
        checkpoints.map(({ status }) => status),
        ["ready", "error"],
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("gives up on the snapshot of a folder that never answers", () =>
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const scope = baselineScope("hung-folder", "/hung");
    const baseline = yield* checkpoints
      .captureBaseline({ scope, ordinalWithinScope: 0 })
      .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
    const captured = yield* checkpoints
      .capture({
        scope,
        ordinalWithinScope: 1,
        runId: scope.runId!,
        nodeId: scope.nodeId!,
        appRunOrdinal: 1,
        capturedAt: scope.createdAt,
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("30 seconds");
    assert.equal((yield* Fiber.join(baseline))._tag, "CheckpointBaselineCaptureError");
    assert.equal((yield* Fiber.join(captured)).status, "missing");
  }).pipe(
    Effect.provide(
      CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            Layer.mock(CheckpointStore.CheckpointStore)({ isGitRepository: () => Effect.never }),
            FileSystem.layerNoop({ access: () => Effect.never }),
          ),
        ),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("a slow answer from Git does not cost a turn its snapshot", () => {
  let asked = 0;
  return Effect.gen(function* () {
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const scope = baselineScope("slow-git", "/slow");
    const captured = yield* checkpoints.capture({
      scope,
      ordinalWithinScope: 1,
      runId: scope.runId!,
      nodeId: scope.nodeId!,
      appRunOrdinal: 1,
      capturedAt: scope.createdAt,
    });
    assert.equal(captured.status, "ready");
    assert.equal(asked, 2);
  }).pipe(
    Effect.provide(
      CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            Layer.mock(CheckpointStore.CheckpointStore)({
              isGitRepository: (cwd) =>
                Effect.suspend(() =>
                  ++asked === 1
                    ? Effect.fail(
                        new VcsProcessTimeoutError({
                          operation: "test.isGitRepository",
                          command: "git",
                          cwd,
                          timeoutMs: 5000,
                        }),
                      )
                    : Effect.succeed(true),
                ),
              captureCheckpoint: () => Effect.void,
              hasCheckpointRef: () => Effect.succeed(false),
            }),
          ),
        ),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
});

const layerRealGit = CheckpointService.layer.pipe(
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(CheckpointStore.layer),
  Layer.provideMerge(VcsDriverRegistry.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-checkpoint-service-" })),
  Layer.provideMerge(NodeServices.layer),
);

it.effect("reverting files keeps a copy of what was there, the user's own edits included", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const cwd = path.join(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-before-rewind-" }),
      "fix login.v2",
    );
    yield* fileSystem.makeDirectory(cwd);
    const git = (...args: ReadonlyArray<string>) =>
      vcsProcess
        .run({ operation: "test.git", command: "git", cwd, args, timeoutMs: 10_000 })
        .pipe(Effect.map(({ stdout }) => stdout.trim()));
    const file = path.join(cwd, "notes.txt");
    yield* git("init");
    yield* fileSystem.writeFileString(file, "start");
    yield* git("add", ".");
    yield* git("-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "start");
    const scope = baselineScope("before-rewind", cwd);
    const checkpoint = yield* checkpoints.capture({
      scope,
      ordinalWithinScope: 1,
      runId: scope.runId!,
      nodeId: scope.nodeId!,
      appRunOrdinal: 1,
      capturedAt: scope.createdAt,
    });

    yield* fileSystem.writeFileString(file, "written by hand");
    yield* fileSystem.writeFileString(path.join(cwd, "new.txt"), "also by hand");
    const putBack = yield* checkpoints.restore({ scope, checkpoint });

    assert.equal(yield* fileSystem.readFileString(file), "start");
    assert.isFalse(yield* fileSystem.exists(path.join(cwd, "new.txt")));
    const kept = yield* git("for-each-ref", "--format=%(refname)", "refs/t3/before-rewind");
    assert.match(kept, /^refs\/t3\/before-rewind\/fix-login-v2-[0-9a-f]{8}$/);
    assert.equal(yield* git("show", `${kept}:notes.txt`), "written by hand");
    assert.equal(yield* git("show", `${kept}:new.txt`), "also by hand");

    // For a provider that then refuses to rewind the conversation.
    yield* putBack!;
    assert.equal(yield* fileSystem.readFileString(file), "written by hand");
    assert.equal(yield* fileSystem.readFileString(path.join(cwd, "new.txt")), "also by hand");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "a long project name still lets a failed rewind put back the user's edits",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-long-name-" });
      const cwd = path.join(root, "a".repeat(250));
      yield* fileSystem.makeDirectory(cwd);
      yield* vcsProcess.run({
        operation: "test.git",
        command: "git",
        cwd,
        args: ["init"],
        timeoutMs: 10_000,
      });
      const file = path.join(cwd, "notes.txt");
      yield* fileSystem.writeFileString(file, "start");
      const scope = baselineScope("long-name", cwd);
      const checkpoint = yield* checkpoints.capture({
        scope,
        ordinalWithinScope: 1,
        runId: scope.runId!,
        nodeId: scope.nodeId!,
        appRunOrdinal: 1,
        capturedAt: scope.createdAt,
      });
      yield* fileSystem.writeFileString(file, "written by hand");
      const putBack = yield* checkpoints.restore({ scope, checkpoint });
      assert.equal(yield* fileSystem.readFileString(file), "start");
      assert.isNotNull(putBack);
      yield* putBack!;
      assert.equal(yield* fileSystem.readFileString(file), "written by hand");
    }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
  "a file nobody can read does not cost the copy of the other files",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-unreadable-" });
      const git = (...args: ReadonlyArray<string>) =>
        vcsProcess
          .run({ operation: "test.git", command: "git", cwd, args, timeoutMs: 10_000 })
          .pipe(Effect.map(({ stdout }) => stdout.trim()));
      const file = path.join(cwd, "notes.txt");
      yield* git("init");
      yield* fileSystem.writeFileString(file, "start");
      const scope = baselineScope("unreadable", cwd);
      const checkpoint = yield* checkpoints.capture({
        scope,
        ordinalWithinScope: 1,
        runId: scope.runId!,
        nodeId: scope.nodeId!,
        appRunOrdinal: 1,
        capturedAt: scope.createdAt,
      });

      yield* fileSystem.writeFileString(file, "written by hand");
      yield* fileSystem.writeFileString(path.join(cwd, "locked.pem"), "private");
      yield* fileSystem.chmod(path.join(cwd, "locked.pem"), 0o000);
      const putBack = yield* checkpoints.restore({ scope, checkpoint });

      assert.equal(yield* fileSystem.readFileString(file), "start");
      const kept = yield* git("for-each-ref", "--format=%(refname)", "refs/t3/before-rewind");
      assert.equal(yield* git("show", `${kept}:notes.txt`), "written by hand");
      // For a provider that then refuses to rewind the conversation.
      yield* putBack!;
      assert.equal(yield* fileSystem.readFileString(file), "written by hand");
    }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect.each(["nothing committed", "a committed file"] as const)(
  "a project folder its repository ignores, with %s in it, still lets a chat be rewound",
  (inFolder) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const repository = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ignored-cwd-" });
      const cwd = path.join(repository, "scratch", "app");
      const git = (...args: ReadonlyArray<string>) =>
        vcsProcess.run({ operation: "test.git", command: "git", cwd: repository, args });
      const file = path.join(cwd, "notes.txt");
      yield* git("init");
      yield* fileSystem.makeDirectory(cwd, { recursive: true });
      yield* fileSystem.writeFileString(path.join(repository, ".gitignore"), "scratch/\n");
      yield* fileSystem.writeFileString(file, "start");
      yield* git("add", ".");
      const committed = inFolder === "a committed file";
      if (committed) yield* git("add", "--force", "scratch/app/notes.txt");
      yield* git("-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "start");
      const scope = baselineScope("ignored-cwd", cwd);
      const checkpoint = yield* checkpoints.capture({
        scope,
        ordinalWithinScope: 1,
        runId: scope.runId!,
        nodeId: scope.nodeId!,
        appRunOrdinal: 1,
        capturedAt: scope.createdAt,
      });

      // As in a folder without Git: the chat can go back, its files stay as they are.
      assert.equal(checkpoint.status, committed ? "ready" : "missing");
      if (!committed) return;

      yield* fileSystem.writeFileString(file, "later");
      yield* fileSystem.writeFileString(path.join(cwd, "ignored.txt"), "kept");
      yield* checkpoints.restore({ scope, checkpoint });
      assert.equal(yield* fileSystem.readFileString(file), "start");
      assert.equal(yield* fileSystem.readFileString(path.join(cwd, "ignored.txt")), "kept");
    }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("a chat that moved to another worktree never brings the old folder's files along", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-moved-chat-" });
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
    const write = (file: string) => fileSystem.writeFileString(file, "text\n");
    yield* git("init");
    yield* git("commit", "--allow-empty", "-m", "start");
    yield* git("worktree", "add", "-b", "other", worktree);
    const turn = (ordinal: number, cwd: string) =>
      Effect.gen(function* () {
        const scope = { ...baselineScope("moved", cwd), id: CheckpointScopeId.make("scope:moved") };
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: ordinal - 1 });
        yield* write(path.join(cwd, `turn-${ordinal}`));
        const capture = checkpoints.capture({
          scope,
          ordinalWithinScope: ordinal,
          runId: scope.runId!,
          nodeId: scope.nodeId!,
          appRunOrdinal: ordinal,
          capturedAt: scope.createdAt,
        });
        const checkpoint = yield* capture;
        // A capture whose result could not be saved runs again.
        assert.deepEqual((yield* capture).files, checkpoint.files);
        return { scope, checkpoint };
      });

    yield* write(path.join(project, "unsaved-work"));
    const first = yield* turn(1, project);
    const second = yield* turn(2, project);
    yield* write(path.join(worktree, "draft"));
    const third = yield* turn(3, worktree);
    assert.deepEqual(
      third.checkpoint.files.map((file) => file.path),
      ["turn-3"],
    );

    // Before the third turn the chat already was in the worktree.
    yield* checkpoints.restore({ scope: third.scope, checkpoint: second.checkpoint });
    const inWorktree = Effect.map(fileSystem.readDirectory(worktree), (names) =>
      names.filter((name) => name !== ".git").toSorted(),
    );
    assert.deepEqual(yield* inWorktree, ["draft"]);
    // Before the second one it was not, and there are no files of then to go back to.
    const refused = yield* Effect.flip(
      checkpoints.restore({ scope: third.scope, checkpoint: first.checkpoint }).pipe(Effect.asVoid),
    );
    assert.equal(refused._tag, "CheckpointRestoreError");
    assert.equal(
      "cause" in refused ? refused.cause : undefined,
      CheckpointService.OTHER_FOLDER_RESTORE_MESSAGE,
    );
    assert.deepEqual(yield* inWorktree, ["draft"]);
    const marker = CheckpointService.movedStartRef(second.checkpoint.ref);
    // A second rewind can follow a message that failed before starting its turn.
    yield* checkpoints.deleteStaleRefs({
      scope: third.scope,
      keptRef: second.checkpoint.ref,
      filesKept: false,
      checkpoints: [third.checkpoint],
    });
    // Even a capture finishing after the rewind may only discard its own refs.
    yield* checkpoints.deleteStaleRefs({ scope: third.scope, checkpoints: [third.checkpoint] });
    yield* checkpoints.restore({ scope: third.scope, checkpoint: second.checkpoint });
    assert.deepEqual(yield* inWorktree, ["draft"]);
    // Keeping the files instead invalidates the starting point even for a stopped turn.
    yield* checkpoints.deleteStaleRefs({
      scope: third.scope,
      keptRef: second.checkpoint.ref,
      filesKept: true,
      checkpoints: [],
    });
    assert.equal((yield* git("for-each-ref", "--format=%(refname)", marker)).stdout, "");
    // A stopped turn can leave only the starting point, before its own capture finishes.
    yield* checkpoints.captureBaseline({ scope: third.scope, ordinalWithinScope: 2 });
    assert.equal((yield* git("for-each-ref", "--format=%(refname)", marker)).stdout.trim(), marker);
    yield* checkpoints.deleteStaleRefs({
      scope: third.scope,
      keptRef: second.checkpoint.ref,
      filesKept: false,
      checkpoints: [],
    });
    // The next turn in a different worktree must replace the retained marker.
    const elsewhere = path.join(root, "elsewhere");
    yield* git("worktree", "add", "-b", "elsewhere", elsewhere);
    yield* write(path.join(elsewhere, "another draft"));
    const replacement = yield* turn(3, elsewhere);
    assert.deepEqual(
      replacement.checkpoint.files.map((file) => file.path),
      ["turn-3"],
    );
    yield* checkpoints.restore({ scope: replacement.scope, checkpoint: second.checkpoint });
    assert.isTrue(yield* fileSystem.exists(path.join(elsewhere, "another draft")));
    yield* checkpoints.deleteStaleRefs({
      scope: replacement.scope,
      keptRef: second.checkpoint.ref,
      filesKept: false,
      checkpoints: [replacement.checkpoint],
    });
    // Back in the project folder its own snapshots count again.
    const back = yield* turn(3, project);
    assert.deepEqual(
      back.checkpoint.files.map((file) => file.path),
      ["turn-3"],
    );
    yield* checkpoints.restore({ scope: first.scope, checkpoint: first.checkpoint });
    assert.isTrue(yield* fileSystem.exists(path.join(project, "unsaved-work")));
    assert.isFalse(yield* fileSystem.exists(path.join(project, "turn-2")));
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("says so when a rewound snapshot could not be deleted", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-stale-refs-" });
    const git = (...args: ReadonlyArray<string>) =>
      vcsProcess
        .run({ operation: "test.git", command: "git", cwd, args, timeoutMs: 10_000 })
        .pipe(Effect.map(({ stdout }) => stdout.trim()));
    yield* git("init");
    const scope = baselineScope("stale-refs", cwd);
    const checkpoint = yield* checkpoints.capture({
      scope,
      ordinalWithinScope: 1,
      runId: scope.runId!,
      nodeId: scope.nodeId!,
      appRunOrdinal: 1,
      capturedAt: scope.createdAt,
    });
    const neverMade = {
      ...checkpoint,
      ref: yield* CheckpointService.checkpointRefForScopeOrdinal({
        scopeId: scope.id,
        ordinalWithinScope: 2,
      }),
    };
    const rewound = { scope, checkpoints: [checkpoint, neverMade] };

    // Git packs refs, or was killed while it did.
    const lock = path.join(cwd, ".git", "packed-refs.lock");
    yield* fileSystem.writeFileString(lock, "");
    const error = yield* Effect.flip(checkpoints.deleteStaleRefs(rewound));
    assert.equal(error._tag, "CheckpointDeleteStaleRefsError");

    yield* fileSystem.remove(lock);
    yield* checkpoints.deleteStaleRefs(rewound);
    assert.equal(yield* git("for-each-ref"), "");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);

it.effect("folders of one name in a repository keep their own copy from before a rewind", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-same-name-" });
    const project = path.join(root, "project");
    yield* fileSystem.makeDirectory(project);
    const git = (...args: ReadonlyArray<string>) =>
      vcsProcess
        .run({ operation: "test.git", command: "git", cwd: project, args, timeoutMs: 10_000 })
        .pipe(Effect.map(({ stdout }) => stdout.trim()));
    yield* git("init");
    const author = ["-c", "user.name=Test", "-c", "user.email=test@test.com"];
    yield* git(...author, "commit", "--allow-empty", "-m", "start");
    const rewind = Effect.fnUntraced(function* (parent: string) {
      const cwd = path.join(root, parent, "login");
      yield* git("worktree", "add", "-b", parent, cwd);
      const file = path.join(cwd, "notes.txt");
      const scope = baselineScope(parent, cwd);
      const checkpoint = yield* checkpoints.capture({
        scope,
        ordinalWithinScope: 1,
        runId: scope.runId!,
        nodeId: scope.nodeId!,
        appRunOrdinal: 1,
        capturedAt: scope.createdAt,
      });
      yield* fileSystem.writeFileString(file, `by hand in ${parent}`);
      const putBack = yield* checkpoints.restore({ scope, checkpoint });
      assert.isFalse(yield* fileSystem.exists(file));
      return { file, putBack: putBack! };
    });
    const first = yield* rewind("one");
    const second = yield* rewind("two");

    // The provider of the first chat refuses to rewind only now.
    yield* first.putBack;
    assert.equal(yield* fileSystem.readFileString(first.file), "by hand in one");
    yield* second.putBack;
    assert.equal(yield* fileSystem.readFileString(second.file), "by hand in two");
  }).pipe(Effect.scoped, Effect.provide(layerRealGit)),
);
