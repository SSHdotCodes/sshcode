import { SourceControlProviderKind } from "@t3tools/contracts";
import { assert, it, describe } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type {
  BackgroundScope,
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
  VcsStatusResult,
  VcsStatusStreamEvent,
} from "@t3tools/contracts";
import { GitManagerError } from "@t3tools/contracts";

import * as VcsStatusBroadcaster from "./VcsStatusBroadcaster.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { applyGitStatusStreamEvent } from "@t3tools/shared/git";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

const baseLocalStatus: VcsStatusLocalResult = {
  isRepo: true,
  sourceControlProvider: {
    kind: SourceControlProviderKind.make("github"),
    name: "GitHub",
    baseUrl: "https://github.com",
  },
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "feature/status-broadcast",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
};

const baseRemoteStatus: VcsStatusRemoteResult = {
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
};

const remoteStatusWithPr: VcsStatusRemoteResult = {
  ...baseRemoteStatus,
  pr: {
    number: 2978,
    title: "[codex] Rewrite client connection architecture",
    url: "https://github.com/pingdotgg/t3code/pull/2978",
    baseRef: "main",
    headRef: "codex/connection-state-audit",
    state: "open",
  },
};

const baseStatus: VcsStatusResult = {
  ...baseLocalStatus,
  ...baseRemoteStatus,
};

function remoteFor(local: VcsStatusLocalResult, status: VcsStatusRemoteResult | null) {
  return status === null ? null : { branch: local.refName, status };
}

function layerTestFor(
  state: {
    currentLocalStatus: VcsStatusLocalResult;
    currentRemoteStatus: VcsStatusRemoteResult | null;
    localStatusCalls: number;
    remoteStatusCalls: number;
    localInvalidationCalls: number;
    remoteInvalidationCalls: number;
    remoteStatusRefreshUpstreamValues?: Array<boolean | undefined>;
    onPull?: () => void;
    backgroundWorkEnabled?: boolean;
    shouldRunScopeWork?: (scope: BackgroundScope) => boolean;
    /** Runs before each remote status read, e.g. to hold a fetch open. */
    beforeRemoteStatus?: Effect.Effect<void>;
    afterRemoteStatus?: Effect.Effect<void>;
    afterLocalStatus?: Effect.Effect<void>;
    automaticFetchInterval?: Effect.Effect<Duration.Duration>;
  },
  platform = NodeServices.layer,
) {
  return VcsStatusBroadcaster.layer.pipe(
    Layer.provideMerge(platform),
    Layer.provide(
      Layer.succeed(VcsStatusBroadcaster.VcsAutoPullPolicy, {
        isEnabled: () => Effect.succeed(state.onPull !== undefined),
      }),
    ),
    Layer.provide(
      state.automaticFetchInterval === undefined
        ? Layer.empty
        : Layer.succeed(
            VcsStatusBroadcaster.VcsAutomaticFetchInterval,
            state.automaticFetchInterval,
          ),
    ),
    Layer.provide(
      layerBackgroundPolicy(
        state.shouldRunScopeWork ?? (() => state.backgroundWorkEnabled !== false),
      ),
    ),
    Layer.provide(
      Layer.mock(GitWorkflowService.GitWorkflowService)({
        pullCurrentBranch: () =>
          Effect.sync(() => {
            state.onPull?.();
            return { status: "pulled" as const, refName: "main", upstreamRef: "origin/main" };
          }),
        localStatus: () =>
          Effect.sync(() => {
            state.localStatusCalls += 1;
            return state.currentLocalStatus;
          }).pipe(Effect.tap(() => state.afterLocalStatus ?? Effect.void)),
        remoteStatus: (_input, options) =>
          Effect.suspend(() => state.beforeRemoteStatus ?? Effect.void).pipe(
            Effect.andThen(
              Effect.sync(() => {
                state.remoteStatusCalls += 1;
                state.remoteStatusRefreshUpstreamValues?.push(options?.refreshUpstream);
                return remoteFor(state.currentLocalStatus, state.currentRemoteStatus);
              }),
            ),
            Effect.tap(() => state.afterRemoteStatus ?? Effect.void),
          ),
        invalidateLocalStatus: () =>
          Effect.sync(() => {
            state.localInvalidationCalls += 1;
          }),
        invalidateRemoteStatus: () =>
          Effect.sync(() => {
            state.remoteInvalidationCalls += 1;
          }),
        invalidateStatus: () =>
          Effect.sync(() => {
            state.localInvalidationCalls += 1;
            state.remoteInvalidationCalls += 1;
          }),
      }),
    ),
  );
}

function layerBackgroundPolicy(shouldRunScopeWork: (scope: BackgroundScope) => boolean) {
  return Layer.mock(BackgroundPolicy.BackgroundPolicy)({
    reportClientActivity: () => Effect.void,
    removeRpcClient: () => Effect.void,
    reportHostPowerState: () => Effect.void,
    snapshot: Effect.succeed({
      hostPower: {
        source: "unknown",
        idle: "unknown",
        idleSeconds: null,
        locked: "unknown",
        suspended: false,
        onBattery: "unknown",
        lowPowerMode: "unknown",
        thermalState: "unknown",
        stale: true,
        updatedAt: TEST_EPOCH,
      },
      leases: [],
      activeForegroundLeaseCount: 0,
      activeScopeKeys: [],
      shouldRunOpportunisticWork: false,
      updatedAt: TEST_EPOCH,
    }),
    streamChanges: Stream.empty,
    hasDemand: () => Effect.succeed(true),
    shouldRunScopeWork: (scope) => Effect.sync(() => shouldRunScopeWork(scope)),
    shouldRunOpportunisticWork: Effect.succeed(true),
  });
}

function checkoutState(interval = Duration.zero) {
  const state: Parameters<typeof layerTestFor>[0] = {
    currentLocalStatus: baseLocalStatus,
    currentRemoteStatus: baseRemoteStatus,
    localStatusCalls: 0,
    remoteStatusCalls: 0,
    localInvalidationCalls: 0,
    remoteInvalidationCalls: 0,
    remoteStatusRefreshUpstreamValues: [],
    automaticFetchInterval: Effect.succeed(interval),
  };
  const checkout = (refName: string, number: number | null, behindCount = 0) => {
    state.currentLocalStatus = { ...baseLocalStatus, refName, isDefaultRef: refName === "main" };
    state.currentRemoteStatus = {
      ...baseRemoteStatus,
      behindCount,
      pr:
        number === null
          ? null
          : {
              ...remoteStatusWithPr.pr!,
              number,
              url: `https://example.com/pull/${number}`,
              // A local branch can track a differently named branch on a fork.
              headRef: `fork/${refName}`,
            },
    };
  };
  return { state, checkout };
}

const followStatus = Effect.fnUntraced(function* (cwd: string) {
  const status = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  const opened = yield* Deferred.make<void>();
  const seen: VcsStatusResult[] = [];
  yield* status.streamStatus({ cwd }).pipe(
    Stream.runForEach((event) => {
      seen.push(applyGitStatusStreamEvent(seen.at(-1) ?? null, event));
      return Deferred.succeed(opened, undefined);
    }),
    Effect.forkScoped,
  );
  yield* Deferred.await(opened);
  return seen;
});

describe("VcsStatusBroadcaster", () => {
  it.effect("reports an editor save with the same line counts to interested windows only", () => {
    const { state } = checkoutState();
    state.currentLocalStatus = {
      ...baseLocalStatus,
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [{ path: "notes.txt", insertions: 1, deletions: 1 }],
        insertions: 1,
        deletions: 1,
      },
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const cwd = "/repo";
      const watch = Effect.fnUntraced(function* (includeFileSaves: boolean) {
        const seen: VcsStatusStreamEvent[] = [];
        const opened = yield* Deferred.make<void>();
        yield* broadcaster
          .streamStatus({
            cwd,
            includeRemote: false,
            ...(includeFileSaves ? { includeFileSaves } : {}),
          })
          .pipe(
            Stream.runForEach((event) => {
              seen.push(event);
              return Deferred.succeed(opened, undefined);
            }),
            Effect.forkScoped,
          );
        yield* Deferred.await(opened);
        return seen;
      });
      const watching = yield* watch(true);
      const older = yield* watch(false);
      yield* broadcaster.refreshLocalStatus(cwd, { filesSaved: true });
      yield* TestClock.adjust(0);
      assert.deepStrictEqual(watching.slice(1), [{ _tag: "filesSaved" }]);
      assert.lengthOf(older, 1);
      yield* broadcaster.refreshLocalStatus(cwd);
      state.currentLocalStatus = baseLocalStatus;
      yield* broadcaster.refreshLocalStatus(cwd, { filesSaved: true });
      yield* TestClock.adjust(0);
      assert.deepStrictEqual(watching.slice(2), [{ _tag: "localUpdated", local: baseLocalStatus }]);
      assert.deepStrictEqual(older.slice(1), watching.slice(2));
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect.each(["main", "feature"] as const)(
    "does not use another branch's behind count after refreshing on %s without a PR",
    (from) => {
      const { state, checkout } = checkoutState(Duration.minutes(1));
      let pulls = 0;
      state.onPull = () => {
        pulls++;
      };
      checkout(from, null, 3);
      return Effect.gen(function* () {
        const status = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const cwd = "/repo";
        yield* status.getStatus({ cwd });
        const seen = yield* followStatus(cwd);
        const to = from === "main" ? "feature" : "main";
        const pr = to === "main" ? null : 42;
        state.afterRemoteStatus = Effect.sync(() => checkout(to, pr));
        const result = yield* status.refreshStatus(cwd);
        yield* TestClock.adjust(0);
        assert.equal(pulls, 0);
        assert.equal(result.refName, to);
        assert.equal(result.behindCount, 0);
        assert.equal(result.pr?.number ?? null, pr);
        assert.deepStrictEqual(state.remoteStatusRefreshUpstreamValues, [true, true, false]);
        assert.isTrue(seen.every((item) => item.refName !== to || item.behindCount === 0));
        assert.equal(seen.at(-1)?.pr?.number ?? null, pr);
        assert.deepEqual(yield* status.getStatus({ cwd }), seen.at(-1));
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerTestFor(state), TestClock.layer())));
    },
  );

  it.effect("pairs a cold status with the branch read during the PR lookup", () => {
    const { state, checkout } = checkoutState();
    checkout("first", null);
    const localRead = Deferred.makeUnsafe<void>();
    state.afterLocalStatus = Deferred.succeed(localRead, undefined).pipe(Effect.asVoid);
    state.beforeRemoteStatus = Deferred.await(localRead).pipe(
      Effect.andThen(Effect.sync(() => checkout("second", 99))),
    );
    return Effect.gen(function* () {
      const status = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const result = yield* status.getStatus({ cwd: "/repo" });
      assert.equal(result.refName, "second");
      assert.equal(result.pr?.number, 99);
      assert.deepEqual(yield* status.getStatus({ cwd: "/repo" }), result);
      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.localStatusCalls, 2);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a save discovers a checkout and its PR even with automatic fetch off", () => {
    const { state, checkout } = checkoutState();
    checkout("first", 1);
    return Effect.gen(function* () {
      const status = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const cwd = "/repo";
      yield* status.getStatus({ cwd });
      const seen = yield* followStatus(cwd);
      checkout("second", 2);
      yield* status.refreshLocalStatus(cwd);
      yield* TestClock.adjust(0);
      assert.equal(seen.at(-1)?.refName, "second");
      assert.equal(seen.at(-1)?.pr?.number, 2);
      assert.equal(state.localStatusCalls, 2);
      yield* status.refreshLocalStatusIfLoaded(cwd);
      yield* TestClock.adjust(0);
      assert.deepEqual(state.remoteStatusRefreshUpstreamValues, [false, false]);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerTestFor(state), TestClock.layer())));
  });

  it.effect("settles on the last of three checkouts during PR reads with fetch off", () => {
    const { state, checkout } = checkoutState();
    checkout("first", 1);
    return Effect.gen(function* () {
      const status = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const cwd = "/repo";
      yield* status.getStatus({ cwd });
      const seen = yield* followStatus(cwd);
      const holdRead = Effect.fnUntraced(function* () {
        const release = yield* Deferred.make<void>();
        state.afterRemoteStatus = Deferred.await(release);
        return Deferred.succeed(release, undefined);
      });
      const releaseSecond = yield* holdRead();
      checkout("second", 2);
      yield* status.refreshLocalStatusIfLoaded(cwd);
      yield* TestClock.adjust(0);
      assert.equal(state.remoteStatusCalls, 2);
      const releaseThird = yield* holdRead();
      checkout("third", 3);
      yield* status.refreshLocalStatusIfLoaded(cwd);
      yield* releaseSecond;
      yield* TestClock.adjust(0);
      assert.equal(state.remoteStatusCalls, 3);
      checkout("last", 4);
      yield* status.refreshLocalStatusIfLoaded(cwd);
      yield* releaseThird;
      yield* TestClock.adjust(0);
      assert.equal(seen.at(-1)?.refName, "last");
      assert.equal(seen.at(-1)?.pr?.number, 4);
      assert.deepEqual(state.remoteStatusRefreshUpstreamValues, [false, false, false, false]);
      for (const item of seen) {
        if (item.pr) assert.equal(item.pr.headRef, `fork/${item.refName}`);
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerTestFor(state), TestClock.layer())));
  });

  it.effect.each([{ number: 2 }, { number: null }] as const)(
    "one poll publishes a checkout with unchanged counts and PR $number in one step",
    ({ number }) => {
      const { state, checkout } = checkoutState(Duration.minutes(1));
      checkout("first", 1);
      return Effect.gen(function* () {
        const status = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const cwd = "/repo";
        yield* status.getStatus({ cwd });
        const seen = yield* followStatus(cwd);
        checkout("second", number);
        yield* TestClock.adjust("1 minute");
        assert.deepStrictEqual(seen.slice(1), [
          { ...state.currentLocalStatus, ...state.currentRemoteStatus },
        ]);
        assert.equal(state.remoteStatusCalls, 2);
        assert.equal(state.localStatusCalls, 2);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerTestFor(state), TestClock.layer())));
    },
  );

  it.effect.each([0xdec26, 7, 81, 881, 3011, 12, 419, 38])(
    "keeps the visible branch, counts and PR together through overlapping work (seed %s)",
    (initialSeed) => {
      const { state, checkout } = checkoutState(Duration.seconds(1));
      // Drain every scheduled read and publication before comparing the stream to Git.
      const dispatcher = new Scheduler.MixedScheduler().makeDispatcher();
      const platform = Layer.merge(
        NodeServices.layer,
        FileSystem.layerNoop({ realPath: (cwd) => Effect.succeed(cwd) }),
      );
      let seed = initialSeed;
      const roll = (max: number) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor((seed / 2 ** 32) * max);
      };
      const pause = Effect.gen(function* () {
        for (let remaining = roll(4); remaining > 0; remaining--) yield* Effect.yieldNow;
      });
      const changeBranch = () => {
        const n = roll(4) + 1;
        checkout(`topic-${n}`, n === 1 ? null : n, n);
      };
      changeBranch();
      state.afterLocalStatus = pause;
      state.afterRemoteStatus = pause;

      return Effect.gen(function* () {
        const status = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const cwd = "/repo";
        yield* status.getStatus({ cwd });
        const seen = yield* followStatus(cwd);
        const direct: VcsStatusResult[] = [];
        const work = Effect.gen(function* () {
          yield* pause;
          switch (roll(6)) {
            case 0: // Terminal checkout.
              changeBranch();
              yield* status.refreshLocalStatusIfLoaded(cwd);
              break;
            case 1: // In-app checkout.
              changeBranch();
              yield* status.publishSwitchedRef(cwd);
              yield* status.refreshStatus(cwd);
              break;
            case 2: // Save.
              state.currentLocalStatus = {
                ...state.currentLocalStatus,
                hasWorkingTreeChanges: true,
              };
              yield* status.refreshLocalStatus(cwd);
              break;
            case 3: // Turn end.
              yield* status.refreshLocalStatusIfLoaded(cwd);
              yield* status.refreshPullRequestStatus(cwd);
              break;
            case 4:
              yield* status.refreshPullRequestStatus(cwd);
              break;
            default:
              direct.push(yield* status.getStatus({ cwd }));
          }
        });
        for (let round = 0; round < 32; round++) {
          const release = yield* Deferred.make<void>();
          if (roll(2)) {
            // Hold a periodic poll while another set of operations starts.
            state.afterRemoteStatus = Deferred.await(release);
            yield* TestClock.adjust("1 second");
            state.afterRemoteStatus = pause;
          }
          yield* Effect.all(
            [
              work,
              work,
              work,
              work,
              pause.pipe(Effect.andThen(Deferred.succeed(release, undefined))),
            ],
            {
              concurrency: "unbounded",
            },
          );
          dispatcher.flush();
          assert.deepStrictEqual(
            seen.at(-1),
            { ...state.currentLocalStatus, ...state.currentRemoteStatus },
            `round ${round}`,
          );
        }
        for (const item of [...seen, ...direct]) {
          const n = Number(item.refName?.slice("topic-".length));
          if (!item.hasUpstream) {
            assert.isNull(item.pr);
            assert.equal(item.behindCount, 0);
            continue;
          }
          assert.equal(item.behindCount, n);
          assert.equal(item.pr?.number ?? null, n === 1 ? null : n);
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(layerTestFor(state, platform), TestClock.layer())),
        Effect.provideService(Scheduler.Scheduler, {
          executionMode: "async",
          makeDispatcher: () => dispatcher,
          shouldYield: () => false,
        }),
      );
    },
  );

  it.effect("a slow first viewer never replays the second viewer's PR on the old branch", () => {
    const { state, checkout } = checkoutState();
    checkout("first", 1);
    return Effect.gen(function* () {
      const cwd = "/repo";
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.afterLocalStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const first = yield* followStatus(cwd).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      delete state.afterLocalStatus;
      checkout("second", 2);
      const second = yield* followStatus(cwd);
      yield* TestClock.adjust(0);
      assert.equal(second.at(-1)?.pr?.number, 2);
      yield* Deferred.succeed(release, undefined);
      const seen = yield* Fiber.join(first);
      yield* TestClock.adjust(0);
      assert.deepStrictEqual(seen, [second.at(-1)]);
      assert.equal(state.remoteStatusCalls, 1);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerTestFor(state), TestClock.layer())));
  });

  it.effect("invalidates unopened worktrees without running Git and refreshes once loaded", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    return Effect.gen(function* () {
      const status = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const cwd = "/worktree";
      assert.isNull(yield* status.refreshLocalStatusIfLoaded(cwd));
      assert.equal(state.localInvalidationCalls, 1);
      assert.equal(state.localStatusCalls, 0);
      state.currentLocalStatus = { ...baseLocalStatus, refName: "first" };
      assert.equal((yield* status.getStatus({ cwd })).refName, "first");
      state.currentLocalStatus = { ...baseLocalStatus, refName: "second" };
      yield* status.refreshLocalStatusIfLoaded(cwd);
      assert.equal((yield* status.getStatus({ cwd })).refName, "second");
      assert.equal(state.localStatusCalls, 2);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("defers work after the last viewer leaves and drops the old branch and PR", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    return Effect.gen(function* () {
      const status = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const cwd = "/worktree";
      yield* status.getStatus({ cwd });
      yield* Stream.runHead(status.streamStatus({ cwd }));
      state.currentLocalStatus = { ...baseLocalStatus, refName: "another" };
      state.currentRemoteStatus = baseRemoteStatus;
      for (let turn = 0; turn < 3; turn++) {
        yield* status.refreshLocalStatusIfLoaded(cwd);
      }
      assert.equal(state.localStatusCalls, 1);
      assert.equal(state.remoteStatusCalls, 1);
      const snapshot = yield* status
        .streamStatus({ cwd, includeRemote: false })
        .pipe(Stream.runHead);
      assert.deepStrictEqual(Option.getOrThrow(snapshot), {
        _tag: "snapshot",
        local: state.currentLocalStatus,
        remote: null,
      });
      assert.deepStrictEqual(yield* status.getStatus({ cwd }), {
        ...state.currentLocalStatus,
        ...baseRemoteStatus,
      });
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a reader who comes back during a branch switch gets the new branch's PR", () => {
    const invalidating = Deferred.makeUnsafe<void>();
    const goOn = Deferred.makeUnsafe<void>();
    const readerIn = Deferred.makeUnsafe<void>();
    let hold = false;
    let local = baseLocalStatus;
    let remote: VcsStatusRemoteResult = remoteStatusWithPr;
    const layer = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          localStatus: () => Effect.sync(() => local),
          remoteStatus: () => Effect.sync(() => remoteFor(local, remote)),
          invalidateLocalStatus: () => Effect.void,
          invalidateRemoteStatus: () =>
            hold
              ? Deferred.succeed(invalidating, undefined).pipe(Effect.andThen(Deferred.await(goOn)))
              : Effect.void,
        }),
      ),
    );
    return Effect.gen(function* () {
      const status = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const cwd = "/worktree";
      yield* status.getStatus({ cwd });
      hold = true;
      local = { ...baseLocalStatus, refName: "another" };
      remote = baseRemoteStatus;
      const turnEnded = yield* status.refreshLocalStatusIfLoaded(cwd).pipe(Effect.forkScoped);
      yield* Deferred.await(invalidating);
      const events = yield* status.streamStatus({ cwd, includeRemote: false }).pipe(
        Stream.tap(() => Deferred.succeed(readerIn, undefined)),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Deferred.await(readerIn);
      yield* Deferred.succeed(goOn, undefined);
      yield* Fiber.join(turnEnded);
      const seen = yield* Fiber.join(events);
      assert.deepStrictEqual(seen.at(-1), { _tag: "remoteUpdated", remote: baseRemoteStatus });
      assert.deepStrictEqual(yield* status.getStatus({ cwd }), { ...local, ...baseRemoteStatus });
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("does not lose a turn that finishes during the first local-only subscription", () => {
    const started = Deferred.makeUnsafe<void>();
    const finish = Deferred.makeUnsafe<void>();
    const changed = { ...baseLocalStatus, hasWorkingTreeChanges: true };
    let first = true;
    const layer = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          localStatus: () =>
            Effect.gen(function* () {
              if (!first) return changed;
              first = false;
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(finish);
              return baseLocalStatus;
            }),
          invalidateLocalStatus: () => Effect.void,
        }),
      ),
    );
    return Effect.gen(function* () {
      const status = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const cwd = "/worktree";
      const events = yield* status
        .streamStatus({ cwd, includeRemote: false })
        .pipe(Stream.runHead, Effect.forkScoped);
      yield* Deferred.await(started);
      assert.deepStrictEqual(yield* status.refreshLocalStatusIfLoaded(cwd), changed);
      yield* Deferred.succeed(finish, undefined);
      assert.deepStrictEqual(Option.getOrThrow(yield* Fiber.join(events)), {
        _tag: "snapshot",
        local: changed,
        remote: null,
      });
      const next = yield* status.streamStatus({ cwd, includeRemote: false }).pipe(Stream.runHead);
      assert.deepStrictEqual(Option.getOrThrow(next), {
        _tag: "snapshot",
        local: changed,
        remote: null,
      });
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect.skipIf(!symlinksSupported)(
    "automatically pulls an enabled clean default branch when status detects it is behind",
    () => {
      let remoteStatus: VcsStatusRemoteResult = { ...baseRemoteStatus, behindCount: 2 };
      let pullCalls = 0;
      let configuredWorkspaceRoot = "";
      const localStatus: VcsStatusLocalResult = {
        ...baseLocalStatus,
        isDefaultRef: true,
        refName: "main",
      };
      const layerTest = VcsStatusBroadcaster.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(layerBackgroundPolicy(() => true)),
        Layer.provide(
          Layer.succeed(VcsStatusBroadcaster.VcsAutoPullPolicy, {
            isEnabled: (cwd) => Effect.succeed(cwd === configuredWorkspaceRoot),
          }),
        ),
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            localStatus: () => Effect.succeed(localStatus),
            remoteStatus: () => Effect.succeed(remoteFor(localStatus, remoteStatus)),
            invalidateLocalStatus: () => Effect.void,
            invalidateRemoteStatus: () => Effect.void,
            invalidateStatus: () => Effect.void,
            pullCurrentBranch: () =>
              Effect.sync(() => {
                pullCalls += 1;
                remoteStatus = { ...remoteStatus, behindCount: 0 };
                return {
                  status: "pulled" as const,
                  refName: "main",
                  upstreamRef: "origin/main",
                };
              }),
          }),
        ),
      );

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const realDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-vcs-auto-pull-real-",
        });
        const linkParent = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-vcs-auto-pull-link-",
        });
        configuredWorkspaceRoot = path.join(linkParent, "repo-link");
        yield* fileSystem.symlink(realDir, configuredWorkspaceRoot);

        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const status = yield* broadcaster.refreshStatus(configuredWorkspaceRoot);

        assert.equal(pullCalls, 1);
        assert.equal(status.behindCount, 0);
      }).pipe(Effect.provide(layerTest));
    },
  );

  it.effect.each(["status refresh", "initial stream"] as const)(
    "%s updates local and PR status without fetching or pulling when the interval is zero",
    (entryPoint) => {
      let interval = Duration.zero;
      let pullCalls = 0;
      let invalidations = 0;
      const refreshUpstreamValues: Array<boolean | undefined> = [];
      const local: VcsStatusLocalResult = {
        ...baseLocalStatus,
        isDefaultRef: true,
        refName: "main",
      };
      const remote = { ...remoteStatusWithPr, behindCount: 2 };
      const testLayer = VcsStatusBroadcaster.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(
          Layer.succeed(
            VcsStatusBroadcaster.VcsAutomaticFetchInterval,
            Effect.sync(() => interval),
          ),
        ),
        Layer.provide(layerBackgroundPolicy(() => true)),
        Layer.provide(
          Layer.succeed(VcsStatusBroadcaster.VcsAutoPullPolicy, {
            isEnabled: () => Effect.succeed(true),
          }),
        ),
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            localStatus: () => Effect.succeed(local),
            remoteStatus: (_input, options) =>
              Effect.sync(() => {
                refreshUpstreamValues.push(options?.refreshUpstream);
                return remoteFor(local, remote);
              }),
            invalidateLocalStatus: () => Effect.void,
            invalidateRemoteStatus: () => Effect.void,
            invalidateStatus: () =>
              Effect.sync(() => {
                invalidations += 1;
              }),
            pullCurrentBranch: () =>
              Effect.sync(() => {
                pullCalls += 1;
                return { status: "pulled" as const, refName: "main", upstreamRef: "origin/main" };
              }),
          }),
        ),
      );

      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        if (entryPoint === "status refresh") {
          const status = yield* broadcaster.refreshStatus("/repo");
          assert.deepStrictEqual(status, { ...local, ...remote });
          assert.equal(invalidations, 1);
        } else {
          const update = yield* broadcaster.streamStatus({ cwd: "/repo" }).pipe(
            Stream.filter(
              (event) =>
                event._tag === "remoteUpdated" ||
                (event._tag === "snapshot" && event.remote !== null),
            ),
            Stream.runHead,
          );
          assert.deepStrictEqual(Option.getOrThrow(update), {
            _tag: "remoteUpdated",
            remote,
          });
          assert.deepStrictEqual(yield* broadcaster.getStatus({ cwd: "/repo" }), {
            ...local,
            ...remote,
          });
        }
        assert.deepStrictEqual(refreshUpstreamValues, [false]);
        assert.equal(pullCalls, 0);

        if (entryPoint === "status refresh") {
          interval = Duration.minutes(1);
          yield* broadcaster.refreshStatus("/repo");
          assert.deepStrictEqual(refreshUpstreamValues, [false, true, false]);
          assert.equal(pullCalls, 1);
        }
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect("reuses the cached VCS status across repeated reads", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;

      const first = yield* broadcaster.getStatus({ cwd: "/repo" });
      const second = yield* broadcaster.getStatus({ cwd: "/repo" });

      assert.deepStrictEqual(first, baseStatus);
      assert.deepStrictEqual(second, baseStatus);
      assert.equal(state.localStatusCalls, 1);
      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.localInvalidationCalls, 0);
      assert.equal(state.remoteInvalidationCalls, 0);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("forgets old folders nobody watches, and keeps watched ones", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/watched" });
      yield* broadcaster.getStatus({ cwd: "/finished" });
      const opened = yield* Deferred.make<void>();
      yield* Stream.runForEach(
        broadcaster.streamStatus({ cwd: "/watched", includeRemote: false }),
        () => Deferred.succeed(opened, undefined),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(opened);

      // Every agent that works in its own workspace leaves one folder behind.
      yield* Effect.forEach(
        Array.from({ length: 300 }, (_, index) => `/workspace-${index}`),
        (cwd) => broadcaster.refreshLocalStatus(cwd),
        { discard: true },
      );

      const reads = state.localStatusCalls;
      yield* broadcaster.getStatus({ cwd: "/watched" });
      assert.equal(state.localStatusCalls, reads);
      yield* broadcaster.getStatus({ cwd: "/finished" });
      assert.equal(state.localStatusCalls, reads + 1);
    }).pipe(Effect.scoped, Effect.provide(layerTestFor(state)));
  });

  it.effect("refreshes a loaded cwd without reusing a previous branch's PR", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;

      // Nobody loaded this cwd yet: no host request is spent.
      assert.isNull(yield* broadcaster.refreshPullRequestStatus("/repo"));
      assert.equal(state.remoteStatusCalls, 0);

      yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.equal(state.remoteStatusCalls, 1);

      // Loaded and no PR known: ask GitManager to retry the missing PR.
      state.currentRemoteStatus = remoteStatusWithPr;
      const refreshed = yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(refreshed, remoteStatusWithPr);
      assert.equal(state.remoteStatusCalls, 2);
      assert.equal(state.remoteInvalidationCalls, 0);

      // The agent switches branches. The previous branch's PR must not block a read.
      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next" };
      state.currentRemoteStatus = baseRemoteStatus;
      yield* broadcaster.refreshLocalStatus("/repo");
      const refreshedBranch = yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.deepStrictEqual(refreshedBranch, baseRemoteStatus);
      assert.equal(state.remoteStatusCalls, 3);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("a poll that started before the turn-end refresh cannot overwrite its PR", () => {
    const releaseFirstPoll = Deferred.makeUnsafe<void>();
    const firstPollStarted = Deferred.makeUnsafe<void>();
    let remoteReads = 0;
    const layer = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          localStatus: () => Effect.succeed(baseLocalStatus),
          remoteStatus: () =>
            Effect.gen(function* () {
              remoteReads += 1;
              if (remoteReads === 2) {
                // Hold an older empty response while the turn-end refresh queues.
                yield* Deferred.succeed(firstPollStarted, undefined);
                yield* Deferred.await(releaseFirstPoll);
                return remoteFor(baseLocalStatus, baseRemoteStatus);
              }
              return remoteFor(
                baseLocalStatus,
                remoteReads === 1 ? baseRemoteStatus : remoteStatusWithPr,
              );
            }),
          invalidateLocalStatus: () => Effect.void,
          invalidateRemoteStatus: () => Effect.void,
          invalidateStatus: () => Effect.void,
        }),
      ),
    );

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });

      const poll = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.await(firstPollStarted);
      const refresh = yield* broadcaster.refreshPullRequestStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.succeed(releaseFirstPoll, undefined);
      yield* Fiber.join(poll);
      const refreshed = yield* Fiber.join(refresh);

      assert.deepStrictEqual(refreshed, remoteStatusWithPr);
      const final = yield* broadcaster.getStatus({ cwd: "/repo" });
      assert.deepStrictEqual(final.pr, remoteStatusWithPr.pr);
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("an initial status read cannot overwrite an explicit refresh", () => {
    const firstReadStarted = Deferred.makeUnsafe<void>();
    const releaseFirstRead = Deferred.makeUnsafe<void>();
    let remoteReads = 0;
    const layer = VcsStatusBroadcaster.layer.pipe(
      Layer.provide(FileSystem.layerNoop({ realPath: (path) => Effect.succeed(path) })),
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          localStatus: () => Effect.succeed(baseLocalStatus),
          remoteStatus: () =>
            Effect.gen(function* () {
              remoteReads += 1;
              if (remoteReads === 1) {
                yield* Deferred.succeed(firstReadStarted, undefined);
                yield* Deferred.await(releaseFirstRead);
                return remoteFor(baseLocalStatus, baseRemoteStatus);
              }
              return remoteFor(baseLocalStatus, remoteStatusWithPr);
            }),
          invalidateLocalStatus: () => Effect.void,
          invalidateStatus: () => Effect.void,
        }),
      ),
    );
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const initial = yield* broadcaster.getStatus({ cwd: "/repo" }).pipe(Effect.forkScoped);
      yield* Deferred.await(firstReadStarted);
      const refresh = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
      // Run ready fibers before releasing the delayed first read.
      yield* TestClock.adjust(Duration.zero);
      yield* Deferred.succeed(releaseFirstRead, undefined);
      yield* Fiber.join(initial);
      yield* Fiber.join(refresh);
      assert.deepStrictEqual(
        (yield* broadcaster.getStatus({ cwd: "/repo" })).pr,
        remoteStatusWithPr.pr,
      );
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("agents that finish together in one folder share the reads that follow", () => {
    let local = baseLocalStatus;
    let remote = baseRemoteStatus;
    let localReads = 0;
    let remoteReads = 0;
    // A read answers with the state it began with, and lets the other callers in before it ends.
    const read = <A>(value: A) => Effect.as(Effect.yieldNow, value);
    const layer = VcsStatusBroadcaster.layer.pipe(
      Layer.provide(FileSystem.layerNoop({ realPath: (path) => Effect.succeed(path) })),
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          localStatus: () =>
            Effect.suspend(() => {
              localReads += 1;
              return read(local);
            }),
          remoteStatus: () =>
            Effect.suspend(() => {
              remoteReads += 1;
              return read(remoteFor(local, remote));
            }),
          invalidateLocalStatus: () => Effect.void,
          invalidateStatus: () => Effect.void,
        }),
      ),
    );
    const together = <A, E>(refresh: (cwd: string) => Effect.Effect<A, E>) =>
      Effect.all(
        Array.from({ length: 20 }, () => refresh("/repo")),
        { concurrency: "unbounded" },
      );
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      local = { ...baseLocalStatus, hasWorkingTreeChanges: true };
      remote = remoteStatusWithPr;

      localReads = 0;
      const locals = yield* together(broadcaster.refreshLocalStatus);
      assert.isTrue(locals.every((status) => status.hasWorkingTreeChanges));
      assert.equal(localReads, 2);

      remoteReads = 0;
      const remotes = yield* together(broadcaster.refreshPullRequestStatus);
      assert.isTrue(remotes.every((status) => status?.pr === remoteStatusWithPr.pr));
      assert.equal(remoteReads, 2);

      remoteReads = 0;
      yield* together(broadcaster.refreshStatus);
      assert.equal(remoteReads, 2);

      // One after the other each reads, as each may have changed something.
      localReads = 0;
      yield* broadcaster.refreshLocalStatus("/repo");
      yield* broadcaster.refreshLocalStatus("/repo");
      assert.equal(localReads, 2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("turn-end refresh skips a loaded cwd when background policy pauses it", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      backgroundWorkEnabled: false,
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      yield* broadcaster.refreshPullRequestStatus("/repo");
      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.remoteInvalidationCalls, 0);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("refreshes the cached snapshot after explicit invalidation", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const initial = yield* broadcaster.getStatus({ cwd: "/repo" });

      state.currentLocalStatus = {
        ...baseLocalStatus,
        refName: "feature/updated-status",
      };
      state.currentRemoteStatus = {
        ...baseRemoteStatus,
        aheadCount: 2,
      };
      const refreshed = yield* broadcaster.refreshStatus("/repo");
      const cached = yield* broadcaster.getStatus({ cwd: "/repo" });

      assert.deepStrictEqual(initial, baseStatus);
      assert.deepStrictEqual(refreshed, {
        ...state.currentLocalStatus,
        ...state.currentRemoteStatus,
      });
      assert.deepStrictEqual(cached, {
        ...state.currentLocalStatus,
        ...state.currentRemoteStatus,
      });
      assert.equal(state.localStatusCalls, 2);
      assert.equal(state.remoteStatusCalls, 2);
      // Before the fetch, and again after it.
      assert.equal(state.localInvalidationCalls, 2);
      assert.equal(state.remoteInvalidationCalls, 1);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("keeps the cached snapshot unchanged when a refresh branch fails", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      failRemoteStatus: false,
    };
    const layerTest = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          localStatus: () =>
            Effect.sync(() => {
              state.localStatusCalls += 1;
              return state.currentLocalStatus;
            }),
          remoteStatus: () =>
            Effect.suspend(() => {
              state.remoteStatusCalls += 1;
              return state.failRemoteStatus
                ? Effect.fail(
                    new GitManagerError({
                      operation: "VcsStatusBroadcaster.test",
                      cwd: "/repo",
                      detail: "remote status failed",
                    }),
                  )
                : Effect.succeed(remoteFor(state.currentLocalStatus, state.currentRemoteStatus));
            }),
          invalidateLocalStatus: () =>
            Effect.sync(() => {
              state.localInvalidationCalls += 1;
            }),
          invalidateRemoteStatus: () =>
            Effect.sync(() => {
              state.remoteInvalidationCalls += 1;
            }),
          invalidateStatus: () =>
            Effect.sync(() => {
              state.localInvalidationCalls += 1;
              state.remoteInvalidationCalls += 1;
            }),
        }),
      ),
    );

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });

      state.currentLocalStatus = {
        ...baseLocalStatus,
        refName: "feature/partial-refresh",
      };
      state.currentRemoteStatus = {
        ...baseRemoteStatus,
        aheadCount: 3,
      };
      state.failRemoteStatus = true;

      const refreshExit = yield* broadcaster.refreshStatus("/repo").pipe(Effect.exit);
      const cached = yield* broadcaster.getStatus({ cwd: "/repo" });

      assert.isTrue(Exit.isFailure(refreshExit));
      assert.deepStrictEqual(cached, baseStatus);
    }).pipe(Effect.provide(layerTest));
  });

  it.effect("a hidden checkout drops the whole stale remote without asking the host", () => {
    const { state, checkout } = checkoutState();
    state.backgroundWorkEnabled = false;
    checkout("first", 1, 3);
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const cwd = "/repo";
      yield* broadcaster.getStatus({ cwd });
      const seen = yield* followStatus(cwd);
      checkout("feature/local-only-refresh", 2);
      state.currentLocalStatus = { ...state.currentLocalStatus, hasWorkingTreeChanges: true };
      assert.deepStrictEqual(yield* broadcaster.refreshLocalStatus(cwd), state.currentLocalStatus);
      yield* TestClock.adjust(0);
      assert.deepStrictEqual(seen.at(-1), {
        ...state.currentLocalStatus,
        ...baseRemoteStatus,
        hasUpstream: false,
        aheadOfDefaultCount: 0,
      });
      const snapshot = yield* broadcaster
        .streamStatus({ cwd, includeRemote: false })
        .pipe(Stream.runHead);
      assert.deepStrictEqual(Option.getOrThrow(snapshot), {
        _tag: "snapshot",
        local: state.currentLocalStatus,
        remote: null,
      });
      assert.equal(state.localStatusCalls, 2);
      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.localInvalidationCalls, 1);
      assert.equal(state.remoteInvalidationCalls, 0);

      state.backgroundWorkEnabled = true;
      yield* broadcaster.checkVisible([{ type: "vcs-status", cwd }]);
      yield* TestClock.adjust(0);
      assert.equal(seen.at(-1)?.pr?.number, 2);
      assert.equal(state.remoteStatusCalls, 2);
      assert.equal(state.localStatusCalls, 2);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerTestFor(state), TestClock.layer())));
  });

  it.effect("refreshes only the cached local snapshot when requested", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const initial = yield* broadcaster.getStatus({ cwd: "/repo" });

      state.currentLocalStatus = {
        ...baseLocalStatus,
        hasWorkingTreeChanges: true,
      };

      const refreshedLocal = yield* broadcaster.refreshLocalStatus("/repo");
      const cached = yield* broadcaster.getStatus({ cwd: "/repo" });

      assert.deepStrictEqual(initial, baseStatus);
      assert.deepStrictEqual(refreshedLocal, state.currentLocalStatus);
      assert.deepStrictEqual(cached, {
        ...state.currentLocalStatus,
        ...baseRemoteStatus,
      });
      assert.equal(state.localStatusCalls, 2);
      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.localInvalidationCalls, 1);
      assert.equal(state.remoteInvalidationCalls, 0);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect.skipIf(!symlinksSupported)(
    "normalizes symlinked CWDs before cache lookup and workflow calls",
    () => {
      const seenCwds: string[] = [];
      const state = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: baseRemoteStatus,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };
      const layerTest = VcsStatusBroadcaster.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(layerBackgroundPolicy(() => true)),
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            localStatus: (input) =>
              Effect.sync(() => {
                seenCwds.push(input.cwd);
                state.localStatusCalls += 1;
                return state.currentLocalStatus;
              }),
            remoteStatus: (input) =>
              Effect.sync(() => {
                seenCwds.push(input.cwd);
                state.remoteStatusCalls += 1;
                return remoteFor(state.currentLocalStatus, state.currentRemoteStatus);
              }),
            invalidateLocalStatus: () =>
              Effect.sync(() => {
                state.localInvalidationCalls += 1;
              }),
            invalidateRemoteStatus: () =>
              Effect.sync(() => {
                state.remoteInvalidationCalls += 1;
              }),
          } satisfies Partial<GitWorkflowService.GitWorkflowService["Service"]>),
        ),
      );

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const realDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-vcs-status-real-",
        });
        const linkParent = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-vcs-status-link-",
        });
        const linkDir = path.join(linkParent, "repo-link");
        yield* fileSystem.symlink(realDir, linkDir);
        const realPath = yield* fileSystem.realPath(realDir);

        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* broadcaster.getStatus({ cwd: linkDir });
        yield* broadcaster.getStatus({ cwd: realDir });

        assert.deepStrictEqual(seenCwds, [realPath, realPath]);
        assert.equal(state.localStatusCalls, 1);
        assert.equal(state.remoteStatusCalls, 1);
      }).pipe(Effect.provide(layerTest));
    },
  );

  it.effect.skipIf(!symlinksSupported)(
    "looks up the checked-out branch for a window following a symlink",
    () => {
      let link = "";
      const state = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: baseRemoteStatus,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        automaticFetchInterval: Effect.succeed(Duration.zero),
        shouldRunScopeWork: (scope: BackgroundScope) =>
          scope.type === "vcs-status" && scope.cwd === link,
      };
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = yield* fs.makeTempDirectoryScoped();
        const repo = path.join(folder, "repo");
        link = path.join(folder, "link");
        yield* fs.makeDirectory(repo);
        yield* fs.symlink(repo, link);
        const status = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        yield* status.getStatus({ cwd: link });
        const shown = yield* Deferred.make<void>();
        const events: VcsStatusStreamEvent[] = [];
        yield* status.streamStatus({ cwd: link }).pipe(
          Stream.runForEach((event) => {
            events.push(event);
            return Deferred.succeed(shown, undefined);
          }),
          Effect.forkScoped,
        );
        yield* Deferred.await(shown);
        state.currentLocalStatus = { ...baseLocalStatus, refName: remoteStatusWithPr.pr!.headRef };
        state.currentRemoteStatus = remoteStatusWithPr;
        yield* status.refreshLocalStatusIfLoaded(repo);
        yield* TestClock.adjust(0);
        assert.deepStrictEqual(events.at(-1), {
          _tag: "remoteUpdated",
          remote: remoteStatusWithPr,
        });
        assert.equal(state.remoteStatusCalls, 2);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerTestFor(state), TestClock.layer())));
    },
  );

  it.effect("passive streams retain cached remote status", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const snapshotDeferred = yield* Deferred.make<VcsStatusStreamEvent>();
      const remoteUpdatedDeferred = yield* Deferred.make<VcsStatusStreamEvent>();
      yield* Stream.runForEach(
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
        (event) => {
          if (event._tag === "snapshot") {
            return Deferred.succeed(snapshotDeferred, event).pipe(Effect.ignore);
          }
          if (event._tag === "remoteUpdated") {
            return Deferred.succeed(remoteUpdatedDeferred, event).pipe(Effect.ignore);
          }
          return Effect.void;
        },
      ).pipe(Effect.forkScoped);

      const snapshot = yield* Deferred.await(snapshotDeferred);
      yield* TestClock.adjust("1 minute");
      assert.equal(state.remoteStatusCalls, 0);
      yield* broadcaster.getStatus({ cwd: "/repo" });
      state.currentRemoteStatus = remoteStatusWithPr;
      yield* broadcaster.refreshPullRequestStatus("/repo");
      const remoteUpdated = yield* Deferred.await(remoteUpdatedDeferred);

      assert.deepStrictEqual(snapshot, {
        _tag: "snapshot",
        local: baseLocalStatus,
        remote: null,
      } satisfies VcsStatusStreamEvent);
      assert.deepStrictEqual(remoteUpdated, {
        _tag: "remoteUpdated",
        remote: remoteStatusWithPr,
      } satisfies VcsStatusStreamEvent);
      const cachedSnapshot = yield* Stream.runHead(
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
      );
      assert.deepStrictEqual(Option.getOrThrow(cachedSnapshot), {
        _tag: "snapshot",
        local: baseLocalStatus,
        remote: remoteStatusWithPr,
      });
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("loads remote status once when periodic refreshes are disabled", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      automaticFetchInterval: Effect.succeed(Duration.zero),
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      remoteStatusRefreshUpstreamValues: [] as Array<boolean | undefined>,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const scope = yield* Scope.make();
      const snapshotDeferred = yield* Deferred.make<VcsStatusStreamEvent>();
      const remoteUpdatedDeferred = yield* Deferred.make<VcsStatusStreamEvent>();
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) => {
        if (event._tag === "snapshot") {
          return Deferred.succeed(snapshotDeferred, event).pipe(Effect.ignore);
        }
        if (event._tag === "remoteUpdated") {
          return Deferred.succeed(remoteUpdatedDeferred, event).pipe(Effect.ignore);
        }
        return Effect.void;
      }).pipe(Effect.forkIn(scope));

      const snapshot = yield* Deferred.await(snapshotDeferred);
      const remoteUpdated = yield* Deferred.await(remoteUpdatedDeferred);

      assert.deepStrictEqual(snapshot, {
        _tag: "snapshot",
        local: baseLocalStatus,
        remote: null,
      } satisfies VcsStatusStreamEvent);
      assert.deepStrictEqual(remoteUpdated, {
        _tag: "remoteUpdated",
        remote: remoteStatusWithPr,
      } satisfies VcsStatusStreamEvent);
      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.remoteInvalidationCalls, 0);
      assert.deepStrictEqual(state.remoteStatusRefreshUpstreamValues, [false]);

      yield* TestClock.adjust(Duration.minutes(2));
      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.remoteInvalidationCalls, 0);

      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(Layer.merge(layerTestFor(state), TestClock.layer())));
  });

  it.effect("retries the initial remote load when periodic refreshes are disabled", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
      remoteStatusRefreshUpstreamValues: [] as Array<boolean | undefined>,
    };
    const privateCwd = "/private/user/workspace/repo";
    const nestedCause = new Error("private nested VCS failure");
    const messages: Array<ReadonlyArray<unknown>> = [];
    const logger = Logger.make<unknown, void>(({ message }) => {
      messages.push(message as ReadonlyArray<unknown>);
    });
    let firstRemoteAttemptDeferred: Deferred.Deferred<void> | null = null;
    const layerTest = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(
        Layer.succeed(
          VcsStatusBroadcaster.VcsAutomaticFetchInterval,
          Effect.succeed(Duration.zero),
        ),
      ),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          localStatus: () =>
            Effect.sync(() => {
              state.localStatusCalls += 1;
              return state.currentLocalStatus;
            }),
          remoteStatus: (_input, options) =>
            Effect.suspend(() => {
              state.remoteStatusCalls += 1;
              state.remoteStatusRefreshUpstreamValues.push(options?.refreshUpstream);
              if (state.remoteStatusCalls === 1) {
                return Effect.fail(
                  new GitManagerError({
                    operation: "VcsStatusBroadcaster.test",
                    cwd: privateCwd,
                    detail: "private initial remote status failure",
                    cause: nestedCause,
                  }),
                ).pipe(
                  Effect.ensuring(
                    firstRemoteAttemptDeferred
                      ? Deferred.succeed(firstRemoteAttemptDeferred, undefined).pipe(Effect.ignore)
                      : Effect.void,
                  ),
                );
              }
              return Effect.succeed(remoteFor(baseLocalStatus, remoteStatusWithPr));
            }),
          invalidateLocalStatus: () =>
            Effect.sync(() => {
              state.localInvalidationCalls += 1;
            }),
          invalidateRemoteStatus: () =>
            Effect.sync(() => {
              state.remoteInvalidationCalls += 1;
            }),
        }),
      ),
    );

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const scope = yield* Scope.make();
      firstRemoteAttemptDeferred = yield* Deferred.make<void>();
      const remoteUpdatedDeferred = yield* Deferred.make<VcsStatusStreamEvent>();
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: privateCwd }), (event) =>
        event._tag === "remoteUpdated"
          ? Deferred.succeed(remoteUpdatedDeferred, event).pipe(Effect.ignore)
          : Effect.void,
      ).pipe(Effect.forkIn(scope));

      yield* Deferred.await(firstRemoteAttemptDeferred);
      yield* Effect.yieldNow;
      assert.equal(state.remoteStatusCalls, 1);
      assert.deepStrictEqual(
        messages.find((message) => message[0] === "VCS remote status refresh failed"),
        [
          "VCS remote status refresh failed",
          {
            cwdLength: privateCwd.length,
            reasonCount: 1,
            failureCount: 1,
            failureTags: ["GitManagerError"],
            failureOperations: ["VcsStatusBroadcaster.test"],
            defectCount: 0,
            defectTags: [],
            interruptionCount: 0,
            consecutiveFailures: 1,
            nextDelayMs: 30_000,
          },
        ],
      );

      yield* TestClock.adjust(Duration.seconds(30));
      const remoteUpdated = yield* Deferred.await(remoteUpdatedDeferred);

      assert.deepStrictEqual(remoteUpdated, {
        _tag: "remoteUpdated",
        remote: remoteStatusWithPr,
      } satisfies VcsStatusStreamEvent);
      assert.equal(state.remoteStatusCalls, 2);
      assert.equal(state.remoteInvalidationCalls, 0);
      assert.deepStrictEqual(state.remoteStatusRefreshUpstreamValues, [false, false]);

      yield* Scope.close(scope, Exit.void);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerTest,
          TestClock.layer(),
          Logger.layer([logger], { mergeWithExisting: false }),
        ),
      ),
    );
  });

  it.effect("delays automatic refresh when a cached remote snapshot is available", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      automaticFetchInterval: Effect.succeed(Duration.minutes(1)),
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const scope = yield* Scope.make();
      const snapshotDeferred = yield* Deferred.make<VcsStatusStreamEvent>();
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
        event._tag === "snapshot"
          ? Deferred.succeed(snapshotDeferred, event).pipe(Effect.ignore)
          : Effect.void,
      ).pipe(Effect.forkIn(scope));

      yield* Deferred.await(snapshotDeferred);
      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.remoteInvalidationCalls, 0);

      yield* TestClock.adjust(Duration.seconds(59));
      assert.equal(state.remoteStatusCalls, 1);

      yield* TestClock.adjust(Duration.seconds(1));
      yield* Effect.yieldNow;
      assert.equal(state.remoteStatusCalls, 2);
      assert.equal(state.remoteInvalidationCalls, 1);

      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(Layer.merge(layerTestFor(state), TestClock.layer())));
  });

  it.effect("brings a checkout up to date at once when a full follower comes back", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      automaticFetchInterval: Effect.succeed(Duration.minutes(1)),
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const follow = Effect.fnUntraced(function* (includeRemote: boolean) {
        const scope = yield* Scope.make();
        const following = yield* Deferred.make<void>();
        yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo", includeRemote }), () =>
          Deferred.succeed(following, undefined),
        ).pipe(Effect.forkIn(scope));
        yield* Deferred.await(following);
        return Scope.close(scope, Exit.void);
      });
      const seconds = Effect.fnUntraced(function* (count: number) {
        for (let second = 0; second < count; second++) yield* TestClock.adjust("1 second");
      });
      const leave = yield* follow(true);
      yield* seconds(121);
      assert.equal(state.remoteStatusCalls, 3);

      // The chat leaves the screen: it keeps hearing of local changes, and nothing is polled.
      const leaveHidden = yield* follow(false);
      yield* leave;
      yield* seconds(600);
      assert.equal(state.remoteStatusCalls, 3);

      const leaveAgain = yield* follow(true);
      yield* leaveHidden;
      yield* TestClock.adjust(0);
      assert.equal(state.remoteStatusCalls, 4);

      // A refresh follows the status anew. That neither polls more nor puts the poll off.
      yield* seconds(40);
      const leaveLast = yield* follow(true);
      yield* leaveAgain;
      yield* seconds(19);
      assert.equal(state.remoteStatusCalls, 4);
      yield* seconds(1);
      assert.equal(state.remoteStatusCalls, 5);
      yield* leaveLast;
    }).pipe(Effect.provide(Layer.merge(layerTestFor(state), TestClock.layer())));
  });

  it.effect("checks Changes only for the folder on screen, even with fetching off", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      automaticFetchInterval: Effect.succeed(Duration.zero),
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    return Effect.gen(function* () {
      const status = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const scope = yield* Scope.make();
      const visible = [{ type: "vcs-status", cwd: "/repo" }] as const;
      const check = () => status.checkVisible(visible);
      const shown = yield* Deferred.make<void>();
      const events: VcsStatusStreamEvent[] = [];
      yield* status.streamStatus({ cwd: "/repo" }).pipe(
        Stream.runForEach((event) => {
          events.push(event);
          return event._tag === "remoteUpdated" ? Deferred.succeed(shown, undefined) : Effect.void;
        }),
        Effect.forkIn(scope),
      );
      yield* Deferred.await(shown);
      const reads = state.localStatusCalls;
      yield* check();
      yield* TestClock.adjust("2 minutes");
      yield* status.checkVisible([{ type: "vcs-status", cwd: "/elsewhere" }]);
      assert.equal(state.localStatusCalls, reads);
      state.currentLocalStatus = {
        ...baseLocalStatus,
        branchChanges: { baseRef: "main", files: 1, insertions: 3, deletions: 0 },
      };
      yield* check();
      yield* TestClock.adjust(0);
      assert.deepStrictEqual(events.at(-1), {
        _tag: "localUpdated",
        local: state.currentLocalStatus,
      });
      yield* check();
      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust("2 minutes");
      yield* check();
      assert.equal(state.remoteStatusCalls, 1);
      assert.equal(state.localStatusCalls, reads + 1);
    }).pipe(Effect.provide(Layer.merge(layerTestFor(state), TestClock.layer())));
  });

  it.effect(
    "a terminal switching branches cannot show the last branch's PR with the new name",
    () => {
      const state = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: remoteStatusWithPr,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };
      return Effect.gen(function* () {
        const status = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const cwd = "/repo";
        yield* status.getStatus({ cwd });
        const shown = yield* Deferred.make<void>();
        const events = yield* status.streamStatus({ cwd }).pipe(
          Stream.tap(() => Deferred.succeed(shown, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* Deferred.await(shown);
        state.currentLocalStatus = { ...baseLocalStatus, refName: "new-branch" };
        state.currentRemoteStatus = baseRemoteStatus;
        yield* status.refreshLocalStatusIfLoaded(cwd);
        assert.deepStrictEqual((yield* Fiber.join(events)).at(-1), {
          _tag: "snapshot",
          local: state.currentLocalStatus,
          remote: null,
        });
      }).pipe(Effect.scoped, Effect.provide(layerTestFor(state)));
    },
  );

  it.effect(
    "an older refresh finishing after a terminal checkout cannot put the old PR back",
    () => {
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: baseLocalStatus,
        currentRemoteStatus: remoteStatusWithPr,
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
      };
      return Effect.gen(function* () {
        const status = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const cwd = "/repo";
        yield* status.getStatus({ cwd });
        const started = yield* Deferred.make<void>();
        const go = yield* Deferred.make<void>();
        state.afterLocalStatus = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(go)),
        );
        const old = yield* status.refreshStatus(cwd).pipe(Effect.forkScoped);
        yield* Deferred.await(started);
        delete state.afterLocalStatus;
        state.currentLocalStatus = { ...baseLocalStatus, refName: "another" };
        state.currentRemoteStatus = baseRemoteStatus;
        yield* status.refreshLocalStatusIfLoaded(cwd);
        yield* Deferred.succeed(go, undefined);
        const answer = yield* Fiber.join(old);
        assert.equal(answer.refName, "another");
        assert.isNull(answer.pr);
      }).pipe(Effect.scoped, Effect.provide(layerTestFor(state)));
    },
  );

  it.effect("a chat opened again shows files edited outside the app while nobody looked", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      automaticFetchInterval: Effect.succeed(Duration.minutes(1)),
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const follow = Effect.fnUntraced(function* () {
        const scope = yield* Scope.make();
        const events: Array<VcsStatusStreamEvent> = [];
        const following = yield* Deferred.make<void>();
        yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
          Effect.sync(() => void events.push(event)).pipe(
            Effect.andThen(Deferred.succeed(following, undefined)),
          ),
        ).pipe(Effect.forkIn(scope));
        yield* Deferred.await(following);
        return { events, leave: Scope.close(scope, Exit.void) };
      });
      const first = yield* follow();
      yield* TestClock.adjust(0);
      yield* first.leave;
      const reads = state.localStatusCalls;

      // Back a moment later: what was read then still counts.
      yield* TestClock.adjust("20 seconds");
      const second = yield* follow();
      yield* TestClock.adjust(0);
      yield* second.leave;
      assert.equal(state.localStatusCalls, reads);

      state.currentLocalStatus = {
        ...baseLocalStatus,
        hasWorkingTreeChanges: true,
        workingTree: {
          files: [{ path: "a.ts", insertions: 3, deletions: 0 }],
          insertions: 3,
          deletions: 0,
        },
      };
      yield* TestClock.adjust("2 minutes");
      const third = yield* follow();
      yield* TestClock.adjust(0);
      assert.deepEqual(
        third.events.filter((event) => event._tag === "localUpdated"),
        [{ _tag: "localUpdated", local: state.currentLocalStatus }],
      );
      assert.equal(state.localStatusCalls, reads + 1);
      yield* third.leave;
    }).pipe(Effect.provide(Layer.merge(layerTestFor(state), TestClock.layer())));
  });

  // A push from a terminal moves ahead; a PR merged on the host moves ahead-of-default.
  it.effect.each([
    ["a push", { ...baseRemoteStatus, aheadCount: 1, aheadOfDefaultCount: 0 }],
    ["a merged pull request", { ...baseRemoteStatus, aheadOfDefaultCount: 2 }],
  ] as const)("re-reads local status when a fetch reflects %s", ([, initialRemote]) => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: initialRemote as VcsStatusRemoteResult | null,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      automaticFetchInterval: Effect.succeed(Duration.minutes(1)),
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const scope = yield* Scope.make();
      const snapshotDeferred = yield* Deferred.make<VcsStatusStreamEvent>();
      const localUpdatedDeferred = yield* Deferred.make<VcsStatusStreamEvent>();
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
        event._tag === "snapshot"
          ? Deferred.succeed(snapshotDeferred, event).pipe(Effect.ignore)
          : event._tag === "localUpdated"
            ? Deferred.succeed(localUpdatedDeferred, event).pipe(Effect.ignore)
            : Effect.void,
      ).pipe(Effect.forkIn(scope));
      yield* Deferred.await(snapshotDeferred);

      // The next fetch moves the base, so the Changes totals shrink.
      const pushedLocal: VcsStatusLocalResult = {
        ...baseLocalStatus,
        branchChanges: { baseRef: "origin/main", insertions: 0, deletions: 0 },
      };
      state.currentLocalStatus = pushedLocal;
      state.currentRemoteStatus = { ...baseRemoteStatus, aheadOfDefaultCount: 0 };
      yield* TestClock.adjust(Duration.minutes(1));

      assert.deepStrictEqual(yield* Deferred.await(localUpdatedDeferred), {
        _tag: "localUpdated",
        local: pushedLocal,
      } satisfies VcsStatusStreamEvent);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(Layer.merge(layerTestFor(state), TestClock.layer())));
  });

  it.effect("tells an open chat that its folder is gone, and reads it once for that", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus as VcsStatusRemoteResult | null,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      automaticFetchInterval: Effect.succeed(Duration.minutes(1)),
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      // Deleted before the chat is opened again: what is remembered still names its branch.
      const gone: VcsStatusLocalResult = {
        isRepo: false,
        hasPrimaryRemote: false,
        isDefaultRef: false,
        refName: null,
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
      };
      state.currentLocalStatus = gone;
      state.currentRemoteStatus = null;
      const scope = yield* Scope.make();
      const opened = yield* Deferred.make<void>();
      const told = yield* Deferred.make<VcsStatusStreamEvent>();
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
        event._tag === "snapshot" && event.local.isRepo
          ? Deferred.succeed(opened, undefined)
          : Deferred.succeed(told, event),
      ).pipe(Effect.forkIn(scope));
      yield* Deferred.await(opened);
      yield* TestClock.adjust(Duration.minutes(1));
      assert.isTrue(yield* Deferred.isDone(told));
      assert.deepStrictEqual(yield* Deferred.await(told), {
        _tag: "snapshot",
        local: gone,
        remote: null,
      });

      const calls = state.localStatusCalls;
      yield* TestClock.adjust(Duration.minutes(5));
      assert.equal(state.localStatusCalls, calls);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(Layer.merge(layerTestFor(state), TestClock.layer())));
  });

  it.effect("publishes a switched branch without the previous branch's PR or a fetch", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: remoteStatusWithPr,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      yield* broadcaster.getStatus({ cwd: "/repo" });
      const started = yield* Deferred.make<void>();
      const events = yield* broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
        Stream.tap(() => Deferred.succeed(started, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Deferred.await(started);

      state.currentLocalStatus = { ...baseLocalStatus, refName: "feature/next" };
      yield* broadcaster.publishSwitchedRef("/repo");

      assert.deepStrictEqual(Array.from(yield* Fiber.join(events)).at(-1), {
        _tag: "snapshot",
        local: state.currentLocalStatus,
        remote: null,
      });
      assert.equal(state.remoteStatusCalls, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTestFor(state)));
  });

  it.effect("a poll that began before a branch switch never shows the old branch's PR", () =>
    Effect.gen(function* () {
      let local = baseLocalStatus;
      const other: VcsStatusRemoteResult = { ...baseRemoteStatus, aheadCount: 2 };
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let polls = 0;
      const layerTest = VcsStatusBroadcaster.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(layerBackgroundPolicy(() => true)),
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            localStatus: () => Effect.sync(() => local),
            remoteStatus: () =>
              Effect.suspend(() => {
                polls += 1;
                const status = remoteFor(
                  local,
                  local === baseLocalStatus ? remoteStatusWithPr : other,
                );
                return polls === 1
                  ? Deferred.succeed(started, undefined).pipe(
                      Effect.andThen(Deferred.await(finish)),
                      Effect.as(status),
                    )
                  : Effect.succeed(status);
              }),
            invalidateLocalStatus: () => Effect.void,
            invalidateRemoteStatus: () => Effect.void,
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const remotes: Array<VcsStatusRemoteResult | null> = [];
        const updated = yield* Deferred.make<void>();
        yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) => {
          if (!("remote" in event)) return Effect.void;
          remotes.push(event.remote);
          return event._tag === "remoteUpdated"
            ? Deferred.succeed(updated, undefined)
            : Effect.void;
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(started);
        local = { ...baseLocalStatus, refName: "feature/other" };
        yield* broadcaster.publishSwitchedRef("/repo");
        yield* Deferred.succeed(finish, undefined);
        yield* Deferred.await(updated);
        assert.deepEqual(remotes, [null, null, other]);
      }).pipe(Effect.provide(layerTest));
    }).pipe(Effect.scoped),
  );

  it.effect.each(["poll", "refresh", "file save"] as const)(
    "never pairs an earlier PR with a branch checked out during a %s",
    (trigger) => {
      const previous = { ...baseLocalStatus, refName: "first" };
      const next = { ...baseLocalStatus, refName: "second" };
      const pr = (refName: string, number: number) => ({
        ...baseRemoteStatus,
        pr: { ...remoteStatusWithPr.pr!, headRef: refName, number },
      });
      const state: Parameters<typeof layerTestFor>[0] = {
        currentLocalStatus: previous,
        currentRemoteStatus: pr(previous.refName, 1),
        localStatusCalls: 0,
        remoteStatusCalls: 0,
        localInvalidationCalls: 0,
        remoteInvalidationCalls: 0,
        automaticFetchInterval: Effect.succeed(Duration.minutes(1)),
      };
      return Effect.gen(function* () {
        const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const cwd = "/repo";
        yield* broadcaster.getStatus({ cwd });
        const shown = yield* Deferred.make<void>();
        const seen: VcsStatusResult[] = [];
        yield* broadcaster.streamStatus({ cwd }).pipe(
          Stream.runForEach((event) => {
            seen.push(applyGitStatusStreamEvent(seen.at(-1) ?? null, event));
            return Deferred.succeed(shown, undefined);
          }),
          Effect.forkScoped,
        );
        yield* Deferred.await(shown);
        const checkout = Effect.sync(() => {
          state.currentLocalStatus = next;
          state.currentRemoteStatus = pr(next.refName, 2);
        });
        if (trigger === "file save") {
          yield* checkout;
          yield* broadcaster.refreshLocalStatus(cwd);
        } else {
          // The fetch moved the comparison base. A terminal checks out another branch
          // between the PR lookup and Git's local read of the new Changes totals.
          state.currentRemoteStatus = { ...pr(previous.refName, 1), aheadCount: 1 };
          state.afterRemoteStatus = checkout;
          if (trigger === "poll") yield* TestClock.adjust("1 minute");
          else yield* broadcaster.refreshStatus(cwd);
        }
        yield* TestClock.adjust(0);
        const cached = yield* broadcaster.getStatus({ cwd });
        assert.equal(cached.refName, "second");
        for (const status of [...seen, cached]) {
          if (status.pr) assert.equal(status.pr.headRef, status.refName);
        }
        assert.equal(cached.pr?.number, 2);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerTestFor(state), TestClock.layer())));
    },
  );

  it.effect("checks a local-only snapshot before adding the first PR after a checkout", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const cwd = "/repo";
      yield* Stream.runHead(broadcaster.streamStatus({ cwd, includeRemote: false }));
      state.currentLocalStatus = { ...baseLocalStatus, refName: remoteStatusWithPr.pr!.headRef };
      state.currentRemoteStatus = remoteStatusWithPr;
      const status = yield* broadcaster.getStatus({ cwd });
      assert.equal(status.refName, state.currentLocalStatus.refName);
      assert.deepStrictEqual(status.pr, remoteStatusWithPr.pr);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect("discards a PR read between two checkouts even when back on the first branch", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const cwd = "/repo";
      yield* broadcaster.getStatus({ cwd });
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(finish)),
      );
      const refresh = yield* broadcaster.refreshPullRequestStatus(cwd).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      state.currentLocalStatus = { ...baseLocalStatus, refName: remoteStatusWithPr.pr!.headRef };
      state.currentRemoteStatus = remoteStatusWithPr;
      yield* broadcaster.publishSwitchedRef(cwd);
      const read = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.afterRemoteStatus = Deferred.succeed(read, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      yield* Deferred.succeed(finish, undefined);
      yield* Deferred.await(read);
      state.currentLocalStatus = baseLocalStatus;
      state.currentRemoteStatus = baseRemoteStatus;
      yield* broadcaster.publishSwitchedRef(cwd);
      yield* Deferred.succeed(release, undefined);
      assert.isNull((yield* Fiber.join(refresh))?.pr);
      assert.isNull((yield* broadcaster.getStatus({ cwd })).pr);
    }).pipe(Effect.scoped, Effect.provide(layerTestFor(state)));
  });

  it.effect("an explicit refresh reads local totals after the fetch", () => {
    const state: Parameters<typeof layerTestFor>[0] = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const fetchStarted = yield* Deferred.make<void>();
      const finishFetch = yield* Deferred.make<void>();
      state.beforeRemoteStatus = Deferred.succeed(fetchStarted, undefined).pipe(
        Effect.andThen(Deferred.await(finishFetch)),
      );
      const refresh = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
      yield* Deferred.await(fetchStarted);

      // The fetch moves the base while it runs, so totals read before it ends would be stale.
      const fetchedLocal: VcsStatusLocalResult = {
        ...baseLocalStatus,
        branchChanges: { baseRef: "origin/main", insertions: 0, deletions: 0 },
      };
      state.currentLocalStatus = fetchedLocal;
      yield* Deferred.succeed(finishFetch, undefined);

      const status = yield* Fiber.join(refresh);
      assert.deepStrictEqual(status.branchChanges, fetchedLocal.branchChanges);
    }).pipe(Effect.provide(layerTestFor(state)));
  });

  it.effect.each(["an explicit refresh", "a branch switch"] as const)(
    "%s that read the files before an agent's last edit does not hide that edit",
    (reader) =>
      Effect.gen(function* () {
        const changed = (insertions: number): VcsStatusLocalResult => ({
          ...baseLocalStatus,
          hasWorkingTreeChanges: insertions > 0,
          workingTree: { files: [], insertions, deletions: 0 },
        });
        const slowStarted = yield* Deferred.make<void>();
        const finishSlow = yield* Deferred.make<void>();
        let insertions = 0;
        let holdNext = false;
        const layerTest = VcsStatusBroadcaster.layer.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provide(layerBackgroundPolicy(() => true)),
          Layer.provide(
            Layer.mock(GitWorkflowService.GitWorkflowService)({
              localStatus: () =>
                Effect.suspend(() => {
                  const status = changed(insertions);
                  if (!holdNext) return Effect.succeed(status);
                  holdNext = false;
                  return Deferred.succeed(slowStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(finishSlow)),
                    Effect.as(status),
                  );
                }),
              remoteStatus: () => Effect.succeed(remoteFor(baseLocalStatus, baseRemoteStatus)),
              invalidateLocalStatus: () => Effect.void,
              invalidateRemoteStatus: () => Effect.void,
              invalidateStatus: () => Effect.void,
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
          const shown = broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }).pipe(
            Stream.runHead,
            Effect.map((event) =>
              Option.isSome(event) && event.value._tag === "snapshot"
                ? event.value.local.workingTree.insertions
                : undefined,
            ),
          );
          assert.equal(yield* shown, 0);
          holdNext = true;
          const slow = yield* (
            reader === "a branch switch"
              ? broadcaster.publishSwitchedRef("/repo")
              : broadcaster.refreshStatus("/repo")
          ).pipe(Effect.forkScoped);
          yield* Deferred.await(slowStarted);
          insertions = 7;
          yield* broadcaster.refreshLocalStatus("/repo");
          assert.equal(yield* shown, 7);
          yield* Deferred.succeed(finishSlow, undefined);
          yield* Fiber.join(slow);
          assert.equal(yield* shown, 7);
        }).pipe(Effect.provide(layerTest));
      }).pipe(Effect.scoped),
  );

  it("backs off remote refresh failures exponentially and honors larger configured intervals", () => {
    assert.equal(
      Duration.toMillis(VcsStatusBroadcaster.remoteRefreshFailureDelay(1, Duration.seconds(1))),
      30_000,
    );
    assert.equal(
      Duration.toMillis(VcsStatusBroadcaster.remoteRefreshFailureDelay(2, Duration.seconds(1))),
      60_000,
    );
    assert.equal(
      Duration.toMillis(VcsStatusBroadcaster.remoteRefreshFailureDelay(3, Duration.seconds(1))),
      120_000,
    );
    assert.equal(
      Duration.toMillis(VcsStatusBroadcaster.remoteRefreshFailureDelay(1, Duration.minutes(5))),
      300_000,
    );
    assert.equal(
      Duration.toMillis(VcsStatusBroadcaster.remoteRefreshFailureDelay(20, Duration.seconds(1))),
      900_000,
    );
  });

  it("summarizes refresh causes without exposing nested failure details", () => {
    const nestedCause = new Error("private nested failure detail");
    const failure = new GitManagerError({
      operation: "VcsStatusBroadcaster.remoteStatus",
      cwd: "/private/user/workspace/repo",
      detail: "private Git failure detail",
      cause: nestedCause,
    });
    const cause = Cause.combine(Cause.fail(failure), Cause.die(new TypeError("private defect")));

    assert.deepStrictEqual(VcsStatusBroadcaster.remoteRefreshFailureDiagnostics(cause), {
      reasonCount: 2,
      failureCount: 1,
      failureTags: ["GitManagerError"],
      failureOperations: ["VcsStatusBroadcaster.remoteStatus"],
      defectCount: 1,
      defectTags: ["TypeError"],
      interruptionCount: 0,
    });
  });

  it.effect(
    "an explicit refresh does not take totals an agent's turn end read during the fetch",
    () =>
      Effect.gen(function* () {
        const fetchStarted = yield* Deferred.make<void>();
        const finishFetch = yield* Deferred.make<void>();
        const beforeFetch: VcsStatusLocalResult = {
          ...baseLocalStatus,
          branchChanges: { baseRef: "origin/main", insertions: 7, deletions: 0 },
        };
        const afterFetch: VcsStatusLocalResult = {
          ...baseLocalStatus,
          branchChanges: { baseRef: "origin/main", insertions: 0, deletions: 0 },
        };
        let current = beforeFetch;
        // Git status answers are kept for a second.
        let kept: VcsStatusLocalResult | undefined;
        const forget = Effect.sync(() => {
          kept = undefined;
        });
        const layerTest = VcsStatusBroadcaster.layer.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provide(layerBackgroundPolicy(() => true)),
          Layer.provide(
            Layer.mock(GitWorkflowService.GitWorkflowService)({
              localStatus: () => Effect.sync(() => (kept ??= current)),
              remoteStatus: () =>
                Deferred.succeed(fetchStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(finishFetch)),
                  Effect.as(remoteFor(baseLocalStatus, baseRemoteStatus)),
                ),
              invalidateLocalStatus: () => forget,
              invalidateStatus: () => forget,
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
          const refresh = yield* broadcaster.refreshStatus("/repo").pipe(Effect.forkScoped);
          yield* Deferred.await(fetchStarted);
          yield* broadcaster.refreshLocalStatus("/repo");
          current = afterFetch;
          yield* Deferred.succeed(finishFetch, undefined);
          assert.deepEqual((yield* Fiber.join(refresh)).branchChanges, afterFetch.branchChanges);
        }).pipe(Effect.provide(layerTest));
      }).pipe(Effect.scoped),
  );

  it.effect("does not start automatic remote refreshes without foreground client demand", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    const layerTest = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(
        Layer.succeed(
          VcsStatusBroadcaster.VcsAutomaticFetchInterval,
          Effect.succeed(Duration.seconds(1)),
        ),
      ),
      Layer.provide(layerBackgroundPolicy(() => false)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          localStatus: () =>
            Effect.sync(() => {
              state.localStatusCalls += 1;
              return state.currentLocalStatus;
            }),
          remoteStatus: () =>
            Effect.sync(() => {
              state.remoteStatusCalls += 1;
              return remoteFor(state.currentLocalStatus, state.currentRemoteStatus);
            }),
          invalidateLocalStatus: () =>
            Effect.sync(() => {
              state.localInvalidationCalls += 1;
            }),
          invalidateRemoteStatus: () =>
            Effect.sync(() => {
              state.remoteInvalidationCalls += 1;
            }),
        } satisfies Partial<GitWorkflowService.GitWorkflowService["Service"]>),
      ),
    );

    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const snapshot = yield* Stream.runHead(broadcaster.streamStatus({ cwd: "/repo" }));

      assert.isTrue(Option.isSome(snapshot));
      assert.equal(state.remoteStatusCalls, 0);
      assert.equal(state.remoteInvalidationCalls, 0);
    }).pipe(Effect.provide(layerTest));
  });

  it.effect("releases remote demand while passive observers remain", () => {
    const state = {
      currentLocalStatus: baseLocalStatus,
      currentRemoteStatus: baseRemoteStatus,
      localStatusCalls: 0,
      remoteStatusCalls: 0,
      automaticFetchInterval: Effect.succeed(Duration.minutes(1)),
      localInvalidationCalls: 0,
      remoteInvalidationCalls: 0,
    };
    let remoteInterruptedDeferred: Deferred.Deferred<void, never> | null = null;
    let remoteStartedDeferred: Deferred.Deferred<void, never> | null = null;
    const layerTest = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          localStatus: () =>
            Effect.sync(() => {
              state.localStatusCalls += 1;
              return state.currentLocalStatus;
            }),
          remoteStatus: () =>
            Effect.sync(() => {
              state.remoteStatusCalls += 1;
            }).pipe(
              Effect.andThen(
                remoteStartedDeferred
                  ? Deferred.succeed(remoteStartedDeferred, undefined).pipe(Effect.ignore)
                  : Effect.void,
              ),
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                remoteInterruptedDeferred
                  ? Deferred.succeed(remoteInterruptedDeferred, undefined).pipe(Effect.ignore)
                  : Effect.void,
              ),
            ),
          invalidateLocalStatus: () =>
            Effect.sync(() => {
              state.localInvalidationCalls += 1;
            }),
          invalidateRemoteStatus: () =>
            Effect.sync(() => {
              state.remoteInvalidationCalls += 1;
            }),
        } satisfies Partial<GitWorkflowService.GitWorkflowService["Service"]>),
      ),
    );

    return Effect.gen(function* () {
      const remoteInterrupted = yield* Deferred.make<void>();
      const remoteStarted = yield* Deferred.make<void>();
      remoteInterruptedDeferred = remoteInterrupted;
      remoteStartedDeferred = remoteStarted;

      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const firstSnapshot = yield* Deferred.make<VcsStatusStreamEvent>();
      const secondSnapshot = yield* Deferred.make<VcsStatusStreamEvent>();
      const firstScope = yield* Scope.make();
      const secondScope = yield* Scope.make();
      const passiveSnapshot = yield* Deferred.make<VcsStatusStreamEvent>();
      yield* Stream.runForEach(
        broadcaster.streamStatus({ cwd: "/repo", includeRemote: false }),
        (event) =>
          event._tag === "snapshot"
            ? Deferred.succeed(passiveSnapshot, event).pipe(Effect.ignore)
            : Effect.void,
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(passiveSnapshot);
      assert.equal(state.remoteStatusCalls, 0);
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
        event._tag === "snapshot"
          ? Deferred.succeed(firstSnapshot, event).pipe(Effect.ignore)
          : Effect.void,
      ).pipe(Effect.forkIn(firstScope));
      yield* Stream.runForEach(broadcaster.streamStatus({ cwd: "/repo" }), (event) =>
        event._tag === "snapshot"
          ? Deferred.succeed(secondSnapshot, event).pipe(Effect.ignore)
          : Effect.void,
      ).pipe(Effect.forkIn(secondScope));

      yield* Deferred.await(firstSnapshot);
      yield* Deferred.await(secondSnapshot);
      yield* Deferred.await(remoteStarted);

      assert.equal(state.remoteStatusCalls, 1);

      yield* Scope.close(firstScope, Exit.void);
      assert.isTrue(Option.isNone(yield* Deferred.poll(remoteInterrupted)));

      yield* Scope.close(secondScope, Exit.void).pipe(Effect.forkScoped);
      yield* Deferred.await(remoteInterrupted);
      assert.isTrue(Option.isSome(yield* Deferred.poll(remoteInterrupted)));
    }).pipe(Effect.provide(layerTest));
  });

  it.effect("routes updates only to subscribers of the changed cwd and cleans up on close", () => {
    const localByCwd = new Map<string, VcsStatusLocalResult>([
      ["/repo-a", { ...baseLocalStatus, refName: "branch-a-1" }],
      ["/repo-b", { ...baseLocalStatus, refName: "branch-b-1" }],
    ]);
    const layer = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(layerBackgroundPolicy(() => true)),
      Layer.provide(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          localStatus: ({ cwd }) =>
            Effect.sync(() => localByCwd.get(cwd) ?? { ...baseLocalStatus, refName: "other" }),
          remoteStatus: ({ cwd }) =>
            Effect.succeed(remoteFor(localByCwd.get(cwd) ?? baseLocalStatus, baseRemoteStatus)),
          invalidateLocalStatus: () => Effect.void,
          invalidateRemoteStatus: () => Effect.void,
        }),
      ),
    );
    return Effect.gen(function* () {
      const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const scopeA = yield* Scope.make();
      const scopeB = yield* Scope.make();
      const snapshotA = yield* Deferred.make<void>();
      const snapshotB = yield* Deferred.make<void>();
      const updatedA = yield* Deferred.make<VcsStatusStreamEvent>();
      const eventsB: Array<VcsStatusStreamEvent> = [];

      yield* Stream.runForEach(
        broadcaster.streamStatus({ cwd: "/repo-a", includeRemote: false }),
        (event) =>
          event._tag === "snapshot" && event.local.refName === "branch-a-1"
            ? Deferred.succeed(snapshotA, undefined)
            : Deferred.succeed(updatedA, event),
      ).pipe(Effect.forkIn(scopeA));
      yield* Stream.runForEach(
        broadcaster.streamStatus({ cwd: "/repo-b", includeRemote: false }),
        (event) =>
          Effect.sync(() => {
            eventsB.push(event);
          }).pipe(
            Effect.andThen(
              event._tag === "snapshot"
                ? Deferred.succeed(snapshotB, undefined).pipe(Effect.ignore)
                : Effect.void,
            ),
          ),
      ).pipe(Effect.forkIn(scopeB));

      yield* Deferred.await(snapshotA);
      yield* Deferred.await(snapshotB);

      const second = { ...baseLocalStatus, refName: "branch-a-2" };
      localByCwd.set("/repo-a", second);
      yield* broadcaster.refreshLocalStatus("/repo-a");
      assert.deepStrictEqual(yield* Deferred.await(updatedA), {
        _tag: "snapshot",
        local: second,
        remote: null,
      });
      assert.equal(eventsB.length, 1);

      // Closing and re-subscribing after cleanup still receives subsequent updates.
      yield* Scope.close(scopeA, Exit.void);
      const snapshotA2 = yield* Deferred.make<void>();
      const updatedA2 = yield* Deferred.make<VcsStatusStreamEvent>();
      yield* Stream.runForEach(
        broadcaster.streamStatus({ cwd: "/repo-a", includeRemote: false }),
        (event) =>
          event._tag === "snapshot" && event.local.refName === "branch-a-2"
            ? Deferred.succeed(snapshotA2, undefined)
            : Deferred.succeed(updatedA2, event),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(snapshotA2);

      const third = { ...baseLocalStatus, refName: "branch-a-3" };
      localByCwd.set("/repo-a", third);
      yield* broadcaster.refreshLocalStatus("/repo-a");
      assert.deepStrictEqual(yield* Deferred.await(updatedA2), {
        _tag: "snapshot",
        local: third,
        remote: null,
      });
      assert.equal(eventsB.length, 1);

      yield* Scope.close(scopeB, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });
});
