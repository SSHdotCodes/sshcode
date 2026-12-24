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
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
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
        }),
      ),
    ),
    Layer.provideMerge(layerFileSystem),
  );
  const refOf = (name: string) =>
    CheckpointService.checkpointRefForScopeOrdinal({
      scopeId: baselineScope(name, "").id,
      ordinalWithinScope: 0,
    }).pipe(Effect.provide(NodeServices.layer));
  const awaitJoined = (starts: number) =>
    Queue.takeN(joined, starts).pipe(Effect.andThen(Effect.yieldNow));
  const fileSystem = yield* FileSystem.FileSystem;
  const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-baseline-" });
  return { begun, stored, taken, interrupted, lookups, layer, refOf, awaitJoined, folder };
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
