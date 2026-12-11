import { omittedShellDecorationSequence } from "./shellReducer.ts";
import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2SubscribeShellInput,
  ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RpcSession from "../rpc/session.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import {
  type EnvironmentShellState,
  makeEnvironmentShellState,
  environmentShellStateChanges,
} from "./shell.ts";
import * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";
import { v2Project, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};

const LIVE_SHELL_SNAPSHOT: OrchestrationV2ShellSnapshot = {
  ...v2ShellSnapshot,
  snapshotSequence: 1,
};

function session(client: WsRpcProtocolClient, completionMarker = true): RpcSession.RpcSession {
  return {
    client,
    initialConfig: Effect.succeed({ shellResumeCompletionMarker: completionMarker } as never),
    subscribeServerConfig: (input) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  };
}

describe("environment shell synchronization", () => {
  it.effect("publishes a preview before full decoding but resumes only the complete cache", () =>
    Effect.gen(function* () {
      const painted = yield* Deferred.make<void>();
      const previewSeen = yield* Deferred.make<OrchestrationV2ShellSnapshot>();
      const fullRead = yield* Deferred.make<void>();
      const fullData = yield* Deferred.make<OrchestrationV2ShellSnapshot>();
      const subscribeInput = yield* Deferred.make<unknown>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
          Stream.fromEffect(Deferred.succeed(subscribeInput, input)).pipe(
            Stream.drain,
            Stream.concat(Stream.never),
          ),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const full = { ...v2ShellSnapshot, snapshotSequence: 9 };
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShellPreview: () => Effect.succeedSome({ ...full, snapshotSequence: 77, threads: [] }),
        yieldAfterShellPreview: Deferred.await(painted),
        loadShell: () =>
          Deferred.succeed(fullRead, undefined).pipe(
            Effect.andThen(Deferred.await(fullData)),
            Effect.asSome,
          ),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const seen = yield* Ref.make<EnvironmentShellState[]>([]);
      yield* environmentShellStateChanges((value) => {
        if (Option.isSome(value)) Deferred.doneUnsafe(previewSeen, Effect.succeed(value.value));
      }).pipe(
        Stream.runForEach((state) => Ref.update(seen, (values) => [...values, state])),
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, {
          resumeCachedSnapshot: true,
          load: () => Effect.die("A complete cache should resume without HTTP"),
        }),
        Effect.forkScoped,
      );
      const preview = yield* Deferred.await(previewSeen);
      expect(preview.snapshotSequence).toBe(77);
      expect(yield* Ref.get(seen)).toEqual([]);
      expect(yield* Deferred.isDone(fullRead)).toBe(false);
      expect(yield* Deferred.isDone(subscribeInput)).toBe(false);
      yield* Deferred.succeed(painted, undefined);
      yield* Deferred.await(fullRead);
      expect(yield* Deferred.isDone(subscribeInput)).toBe(false);
      yield* Deferred.succeed(fullData, full);
      expect(yield* Deferred.await(subscribeInput)).toMatchObject({ afterSequence: 9 });
      const snapshots = (yield* Ref.get(seen)).flatMap((state) => Option.toArray(state.snapshot));
      expect(snapshots.at(-1)).toEqual(full);
      expect(snapshots.at(-1)?.threads).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
  it.effect("publishes live state before persistence and preserves it when ready", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.none()),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      // Cold cache with no HTTP snapshot available → falls back to the
      // socket-embedded snapshot.
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () => Effect.succeedNone,
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );

      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connecting",
        stage: "synchronizing",
        attempt: 1,
        generation: 0,
        lastFailure: null,
        routeFailures: new Map(),
        activeRouteId: null,
        retryAt: null,
      });
      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: LIVE_SHELL_SNAPSHOT,
      });
      const synchronizing = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "synchronizing" && Option.isSome(state.snapshot)),
        Stream.runHead,
      );
      expect(Option.getOrThrow(Option.getOrThrow(synchronizing).snapshot)).toEqual(
        LIVE_SHELL_SNAPSHOT,
      );

      yield* Queue.offer(events, { kind: "synchronized" });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "live"),
        Stream.runHead,
      );

      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connected",
        stage: null,
        attempt: 1,
        generation: 1,
        lastFailure: null,
        routeFailures: new Map(),
        activeRouteId: null,
        retryAt: null,
      });
      for (let index = 0; index < 10; index += 1) {
        yield* Effect.yieldNow;
      }

      const state = yield* SubscriptionRef.get(shellState);
      expect(state.status).toBe("live");
      expect(Option.getOrThrow(state.snapshot)).toEqual(LIVE_SHELL_SNAPSHOT);
    }),
  );

  it.effect(
    "leaves Working when the server resends the chat list after the client fell behind",
    () =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const subscriptions = yield* Ref.make(0);
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
            Stream.unwrap(
              Ref.update(subscriptions, (count) => count + 1).pipe(
                Effect.as(Stream.fromQueue(events)),
              ),
            ),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
            Option.some(session(client)),
          ),
          prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const cache = Persistence.EnvironmentCacheStore.of({
          loadShell: () => Effect.succeed(Option.none()),
          saveShell: () => Effect.void,
          loadThread: () => Effect.succeed(Option.none()),
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeedNone,
          saveServerConfig: () => Effect.void,
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: () => Effect.void,
        });
        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(
            ShellSnapshotLoader.ShellSnapshotLoader,
            ShellSnapshotLoader.ShellSnapshotLoader.of({ load: () => Effect.succeedNone }),
          ),
        );
        const awaitShell = (matches: (snapshot: OrchestrationV2ShellSnapshot) => boolean) =>
          SubscriptionRef.changes(shellState).pipe(
            Stream.filter(
              (state) => Option.isSome(state.snapshot) && matches(state.snapshot.value),
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        const working = { ...v2ThreadShell, status: "running" as const };

        yield* Queue.offerAll(events, [
          { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, threads: [working] } },
          { kind: "synchronized" },
        ]);
        yield* awaitShell((snapshot) => snapshot.threads[0]?.status === "running");

        // The server dropped the tail it could not deliver (the run's end among it) and
        // resent the list on the same subscription, then kept streaming.
        yield* Queue.offerAll(events, [
          {
            kind: "snapshot",
            snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 1_500, threads: [v2ThreadShell] },
          },
          {
            kind: "thread.updated",
            sequence: 1_501,
            location: "active",
            thread: { ...v2ThreadShell, title: "Live again" },
          },
        ]);
        const caughtUp = yield* awaitShell((snapshot) => snapshot.snapshotSequence === 1_501);

        expect(caughtUp.status).toBe("live");
        expect(Option.isNone(caughtUp.error)).toBe(true);
        expect(Option.getOrThrow(caughtUp.snapshot).threads).toEqual([
          { ...v2ThreadShell, title: "Live again" },
        ]);
        expect(yield* Ref.get(subscriptions)).toBe(1);
      }),
  );

  it.effect("keeps syncing row status after a shell stream defect", () =>
    Effect.gen(function* () {
      const subscriptions = yield* Queue.unbounded<{
        readonly input: unknown;
        readonly events: Queue.Queue<OrchestrationV2ShellStreamItem>;
      }>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
              yield* Queue.offer(subscriptions, { input, events });
              return Stream.fromQueue(events);
            }),
          ),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.some(session(client)),
        ),
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.none()),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeed(Option.none()),
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeed(Option.none()),
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(
          ShellSnapshotLoader.ShellSnapshotLoader,
          ShellSnapshotLoader.ShellSnapshotLoader.of({ load: () => Effect.succeedNone }),
        ),
      );
      const liveAt = (sequence: number) =>
        SubscriptionRef.changes(shellState).pipe(
          Stream.filter(
            (state) =>
              state.status === "live" &&
              Option.exists(state.snapshot, (snapshot) => snapshot.snapshotSequence === sequence),
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );

      const first = yield* Queue.take(subscriptions);
      const monitored = {
        ...v2ThreadShell,
        longRunningWork: { monitorCount: 1, backgroundTaskCount: 0, runningSubagentCount: 0 },
      };
      yield* Queue.offerAll(first.events, [
        { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, threads: [monitored] } },
        { kind: "synchronized" },
      ] as const);
      yield* liveAt(1);

      yield* Queue.failCause(first.events, Cause.die(new Error("shell invariant failed")));
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) =>
          Option.exists(
            state.error,
            (error) => error === "Could not synchronize environment data.",
          ),
        ),
        Stream.runHead,
      );

      // Without a reconnect or wakeup, the stream resubscribes once the backoff passes.
      yield* TestClock.adjust("250 millis");
      const retried = yield* Queue.take(subscriptions);
      expect(retried.input).toMatchObject({
        afterSequence: 1,
        refreshMonitorThreadIds: [monitored.id],
      });
      yield* Queue.offerAll(retried.events, [
        {
          kind: "snapshot",
          snapshot: { ...LIVE_SHELL_SNAPSHOT, projects: [], threads: [v2ThreadShell] },
          resolvedRepositoryIdentityRoots: [],
        },
        { kind: "synchronized" },
      ] as const);
      const resumed = yield* liveAt(1);
      expect(resumed.error).toEqual(Option.none());
      expect(Option.getOrThrow(resumed.snapshot).threads[0]?.longRunningWork).toBeUndefined();
    }),
  );

  it.live.each([
    { bufferSize: Infinity, expectedSequences: [51] },
    // RpcClient defaults to a 16-event buffer, which splits larger server chunks.
    { bufferSize: 16, expectedSequences: [17, 33, 49, 51] },
  ])("batches live events with a $bufferSize event buffer", ({ bufferSize, expectedSequences }) =>
    Effect.gen(function* () {
      const events = yield* Queue.bounded<OrchestrationV2ShellStreamItem>(bufferSize);
      const batchSnapshot = { ...LIVE_SHELL_SNAPSHOT, threads: [] };
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.none()),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeed(Option.none()),
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeed(Option.none()),
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(
          ShellSnapshotLoader.ShellSnapshotLoader,
          ShellSnapshotLoader.ShellSnapshotLoader.of({ load: () => Effect.succeed(Option.none()) }),
        ),
      );
      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connected",
        stage: null,
        attempt: 1,
        generation: 1,
        lastFailure: null,
        routeFailures: new Map(),
        activeRouteId: null,
        retryAt: null,
      });
      yield* Queue.offer(events, { kind: "snapshot", snapshot: batchSnapshot });
      yield* Queue.offer(events, { kind: "synchronized" });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "live"),
        Stream.runHead,
      );

      // Observe before publishing so no batch can arrive before the subscription.
      const observed = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.drop(1),
        Stream.takeUntil(
          (state) => Option.isSome(state.snapshot) && state.snapshot.value.threads.length === 50,
        ),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.offerAll(
        events,
        Array.from({ length: 50 }, (_, index) => ({
          kind: "thread.updated" as const,
          sequence: 2 + index,
          location: "active" as const,
          thread: { ...v2ShellSnapshot.threads[0]!, id: `thread-${index}` } as never,
        })),
      );
      const states = yield* Fiber.join(observed);
      const snapshots = states.map((state) => Option.getOrThrow(state.snapshot));
      expect(snapshots.map((snapshot) => snapshot.snapshotSequence)).toEqual(expectedSequences);
      expect(snapshots.at(-1)!.threads.map((thread) => thread.id)).toEqual(
        Array.from({ length: 50 }, (_, index) => `thread-${index}`),
      );
    }).pipe(Effect.scoped),
  );

  it.effect.each([true, false])(
    "refreshes a warm shell cache when replay is disabled or unsupported (%s)",
    (completionMarker) =>
      Effect.gen(function* () {
        const cachedSnapshot: OrchestrationV2ShellSnapshot = {
          ...v2ShellSnapshot,
          snapshotSequence: 5,
        };
        const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const capturedAfterSequence = yield* SubscriptionRef.make<number | undefined>(undefined);
        const capturedCompletionMarker = yield* Ref.make(false);
        const loaderCalls = yield* SubscriptionRef.make(0);
        const httpSnapshot: OrchestrationV2ShellSnapshot = {
          ...v2ShellSnapshot,
          snapshotSequence: 9,
        };
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: {
            readonly afterSequence?: number;
            readonly requestCompletionMarker?: true;
          }) =>
            Stream.unwrap(
              Effect.all([
                Ref.set(capturedCompletionMarker, input.requestCompletionMarker === true),
                SubscriptionRef.set(capturedAfterSequence, input.afterSequence),
              ]).pipe(Effect.as(Stream.fromQueue(events))),
            ),
        } as unknown as WsRpcProtocolClient;
        const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
        const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.some(session(client, completionMarker)),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: supervisorState,
          session: activeSession,
          prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const cache = Persistence.EnvironmentCacheStore.of({
          loadShell: () => Effect.succeedSome(cachedSnapshot),
          saveShell: () => Effect.void,
          loadThread: () => Effect.succeedNone,
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeedNone,
          saveServerConfig: () => Effect.void,
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: () => Effect.void,
        });
        const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
          resumeCachedSnapshot: !completionMarker,
          load: () =>
            SubscriptionRef.update(loaderCalls, (count) => count + 1).pipe(
              Effect.as(Option.some(httpSnapshot)),
            ),
        });
        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
        );

        // Wait until the subscription is established from the warm cache.
        yield* SubscriptionRef.changes(capturedAfterSequence).pipe(
          Stream.filter((value) => value !== undefined),
          Stream.runHead,
        );

        expect(yield* SubscriptionRef.get(capturedAfterSequence)).toBe(9);
        expect(yield* Ref.get(capturedCompletionMarker)).toBe(completionMarker);
        expect(yield* SubscriptionRef.get(loaderCalls)).toBe(1);
        const synchronizing = yield* SubscriptionRef.get(shellState);
        expect(synchronizing.status).toBe(completionMarker ? "synchronizing" : "live");
        expect(Option.getOrThrow(synchronizing.snapshot)).toEqual(httpSnapshot);

        yield* Queue.offer(events, { kind: "synchronized" });
        yield* SubscriptionRef.changes(shellState).pipe(
          Stream.filter((value) => value.status === "live"),
          Stream.runHead,
        );
      }),
  );

  it.effect.each([
    ["delta", false, false, false, false],
    ["ahead cursor", false, false, false, false],
    ["expired cursor", false, false, false, false],
    ["delta", true, true, false, false],
    ["delta", false, true, false, false],
    ["delta", true, false, false, false],
    ["delta", true, true, false, true],
    ["delta", true, true, true, true],
    ["delta", true, true, true, false],
  ] as const)(
    "resumes %s with cached omission %s, server families %s, cached wider omission %s and server wider omission %s",
    ([response, cachedOmitted, serverFamilies, cachedWide, serverWide]) =>
      Effect.gen(function* () {
        const cachedSnapshot = {
          ...v2ShellSnapshot,
          ...(cachedOmitted ? { idleSubagentsOmitted: true as const } : {}),
          ...(cachedWide ? { idleAppOwnedSubagentsOmitted: true as const } : {}),
          snapshotSequence: response === "ahead cursor" ? 20 : 5,
        };
        const serverThread = { ...v2ThreadShell, title: "Updated while the phone was closed" };
        const serverSequence = response === "ahead cursor" ? 4 : 9;
        const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const subscribed = yield* Deferred.make<number | undefined>();
        let httpLoads = 0;
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: {
            readonly afterSequence?: number;
          }) =>
            Stream.unwrap(
              Deferred.succeed(subscribed, input.afterSequence).pipe(
                Effect.as(Stream.fromQueue(events)),
              ),
            ),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
            Option.some({
              ...session(client),
              initialConfig: Effect.succeed({
                shellResumeCompletionMarker: true,
                shellThreadFamilies: serverFamilies,
                shellAppOwnedSubagentOmission: serverWide,
              } as never),
            }),
          ),
          prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const cache = Persistence.EnvironmentCacheStore.of({
          loadShell: () => Effect.succeedSome(cachedSnapshot),
          saveShell: () => Effect.void,
          loadThread: () => Effect.succeedNone,
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeedNone,
          saveServerConfig: () => Effect.void,
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: () => Effect.void,
        });
        const shell = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, {
            resumeCachedSnapshot: true,
            load: (_prepared, options) =>
              Effect.sync(() => {
                httpLoads += 1;
                return Option.some({
                  ...v2ShellSnapshot,
                  snapshotSequence: 6,
                  ...(options?.omitIdleSubagents === true
                    ? { idleSubagentsOmitted: true as const }
                    : {}),
                  ...(options?.omitIdleAppOwnedSubagents === true
                    ? { idleAppOwnedSubagentsOmitted: true as const }
                    : {}),
                });
              }),
          }),
        );

        const selectionChanged = cachedOmitted !== serverFamilies || cachedWide !== serverWide;
        expect(yield* Deferred.await(subscribed)).toBe(
          selectionChanged ? 6 : cachedSnapshot.snapshotSequence,
        );
        expect(httpLoads).toBe(selectionChanged ? 1 : 0);
        expect((yield* SubscriptionRef.get(shell)).status).toBe("synchronizing");
        expect((yield* SubscriptionRef.get(shell)).generation > 0).toBe(selectionChanged);

        yield* Queue.offer(
          events,
          response === "delta"
            ? {
                kind: "thread.updated",
                sequence: serverSequence,
                location: "active",
                thread: serverThread,
              }
            : {
                kind: "snapshot",
                snapshot: {
                  ...v2ShellSnapshot,
                  snapshotSequence: serverSequence,
                  threads: [serverThread],
                },
              },
        );
        yield* Queue.offer(events, { kind: "synchronized" });
        const live = Option.getOrThrow(
          yield* SubscriptionRef.changes(shell).pipe(
            Stream.filter((state) => state.status === "live"),
            Stream.runHead,
          ),
        );
        expect(Option.getOrThrow(live.snapshot).snapshotSequence).toBe(serverSequence);
        expect(Option.getOrThrow(live.snapshot).threads).toEqual([serverThread]);
        expect(httpLoads).toBe(selectionChanged ? 1 : 0);
        expect(live.generation).toBeGreaterThan(0);
        // Switching builds must also refresh a synchronized in-memory shell.
        const reconnected = yield* Deferred.make<{ readonly afterSequence?: number }>();
        const replacementClient = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: {
            readonly afterSequence?: number;
          }) => Stream.unwrap(Deferred.succeed(reconnected, input).pipe(Effect.as(Stream.never))),
        } as unknown as WsRpcProtocolClient;
        yield* SubscriptionRef.set(
          supervisor.session,
          Option.some({
            ...session(replacementClient),
            initialConfig: Effect.succeed({
              shellResumeCompletionMarker: true,
              shellThreadFamilies: !serverFamilies,
            } as never),
          }),
        );
        expect((yield* Deferred.await(reconnected)).afterSequence).toBe(6);
        expect(httpLoads).toBe((selectionChanged ? 1 : 0) + 1);
        expect(
          Option.getOrThrow((yield* SubscriptionRef.get(shell)).snapshot).idleSubagentsOmitted ===
            true,
        ).toBe(!serverFamilies);
      }),
  );

  it.effect("resumes the synchronized shell cursor on foreground and socket reconnect", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
      const loaderCalls = yield* Ref.make(0);
      const inputs = yield* Queue.unbounded<OrchestrationV2SubscribeShellInput>();
      const decorationCursor = (revision: number) => ({ epoch: "server-epoch", revision });
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: OrchestrationV2SubscribeShellInput) =>
          Stream.unwrap(Queue.offer(inputs, input).pipe(Effect.as(Stream.fromQueue(events)))),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedSome(LIVE_SHELL_SNAPSHOT),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () =>
          Ref.updateAndGet(loaderCalls, (count) => count + 1).pipe(
            Effect.map((count) =>
              Option.some({
                ...LIVE_SHELL_SNAPSHOT,
                snapshotSequence: count * 10,
                decorationCursor: decorationCursor(count),
              }),
            ),
          ),
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
        Effect.provideService(
          ConnectionWakeups.ConnectionWakeups,
          ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
        ),
      );

      // A new session starts from an authoritative HTTP snapshot.
      expect(yield* Queue.take(inputs)).toMatchObject({
        afterSequence: 10,
        decorationCursor: decorationCursor(1),
      });
      yield* Queue.offer(events, { kind: "synchronized" });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((value) => value.status === "live"),
        Stream.runHead,
      );

      // A newer snapshot arrives on the stream and advances the cursor.
      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: {
          ...LIVE_SHELL_SNAPSHOT,
          snapshotSequence: 40,
          decorationCursor: decorationCursor(3),
        },
      });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter(
          (value) => Option.isSome(value.snapshot) && value.snapshot.value.snapshotSequence === 40,
        ),
        Stream.runHead,
      );

      yield* TestClock.adjust("3 seconds");
      yield* Queue.offer(wakeups, "application-active");
      expect(yield* Queue.take(inputs)).toMatchObject({
        afterSequence: 40,
        decorationCursor: decorationCursor(3),
      });
      // Replay contained only events that were filtered out of the shell.
      yield* Queue.offer(events, {
        kind: "synchronized",
        decorationCursor: decorationCursor(4),
        throughSequence: 44,
      });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter(
          (value) => Option.getOrNull(value.snapshot)?.decorationCursor?.revision === 4,
        ),
        Stream.runHead,
      );

      yield* TestClock.adjust("3 seconds");
      yield* Queue.offer(wakeups, "network-changed");
      expect(yield* Queue.take(inputs)).toMatchObject({
        afterSequence: 44,
        decorationCursor: decorationCursor(4),
      });

      // A long resume keeps a session that answers its probe, so the shell
      // catches up on it from the in-memory cursor without an HTTP refresh.
      yield* TestClock.adjust("3 seconds");
      yield* Queue.offer(wakeups, "application-active-reconnect");
      expect(yield* Queue.take(inputs)).toMatchObject({
        afterSequence: 44,
        decorationCursor: decorationCursor(4),
      });
      expect(yield* Ref.get(loaderCalls)).toBe(1);

      // A replacement socket resumes the synchronized snapshot from its
      // cursor too, instead of downloading the whole list again.
      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      expect(yield* Queue.take(inputs)).toMatchObject({
        afterSequence: 44,
        decorationCursor: decorationCursor(4),
      });
      expect(yield* Ref.get(loaderCalls)).toBe(1);
      yield* Queue.offer(events, {
        kind: "thread.updated",
        sequence: 45,
        location: "active",
        thread: { ...v2ThreadShell, title: "changed while disconnected" },
      });
      const updated = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((value) => Option.getOrNull(value.snapshot)?.snapshotSequence === 45),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(Option.getOrThrow(updated.snapshot).threads[0]?.title).toBe(
        "changed while disconnected",
      );

      // An older server without a completion marker keeps the authoritative refresh.
      yield* SubscriptionRef.set(activeSession, Option.some(session(client, false)));
      expect(yield* Queue.take(inputs)).toMatchObject({ afterSequence: 20 });
      expect(yield* Ref.get(loaderCalls)).toBe(2);
    }),
  );

  it.effect("throttles shell writes and flushes the latest snapshot on disconnect", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const saved = yield* Ref.make<ReadonlyArray<OrchestrationV2ShellSnapshot>>([]);
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.none()),
        saveShell: (_environmentId, snapshot) =>
          Ref.update(saved, (values) => [...values, snapshot]),
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeed(Option.none()),
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeed(Option.none()),
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () => Effect.succeed(Option.none()),
      });

      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );

      const sendUpdate = Effect.fn(function* (sequence: number) {
        yield* Queue.offer(
          events,
          sequence === 1
            ? { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: sequence } }
            : {
                kind: "thread.updated",
                location: "active",
                sequence,
                thread: { ...LIVE_SHELL_SNAPSHOT.threads[0]!, replyPreview: `Output ${sequence}` },
              },
        );
        yield* SubscriptionRef.changes(shellState).pipe(
          Stream.filter(
            (state) =>
              Option.isSome(state.snapshot) && state.snapshot.value.snapshotSequence === sequence,
          ),
          Stream.runHead,
        );
      });
      yield* sendUpdate(1);
      yield* TestClock.adjust("500 millis");
      for (let sequence = 2; sequence <= 10; sequence++) {
        yield* sendUpdate(sequence);
        yield* TestClock.adjust("1 second");
      }
      expect((yield* Ref.get(saved)).map((snapshot) => snapshot.snapshotSequence)).toEqual([1]);
      yield* TestClock.adjust("1 second");
      expect((yield* Ref.get(saved)).map((snapshot) => snapshot.snapshotSequence)).toEqual([1, 10]);
      yield* sendUpdate(11);
      yield* SubscriptionRef.set(supervisorState, {
        ...AVAILABLE_CONNECTION_STATE,
        desired: false,
      });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "cached"),
        Stream.runHead,
      );
      // The disconnect flush runs independently from the connection-state update.
      yield* TestClock.adjust("0 millis");
      expect((yield* Ref.get(saved)).map((snapshot) => snapshot.snapshotSequence)).toEqual([
        1, 10, 11,
      ]);
    }),
  );

  it.effect("flushes the latest live snapshot without blocking connection state updates", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const saved = yield* Ref.make<ReadonlyArray<OrchestrationV2ShellSnapshot>>([]);
      const saveStarted = yield* Deferred.make<void>();
      const releaseSave = yield* Deferred.make<void>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.none()),
        saveShell: (_environmentId, snapshot) =>
          Deferred.succeed(saveStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSave)),
            Effect.andThen(Ref.update(saved, (values) => [...values, snapshot])),
          ),
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeed(Option.none()),
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeed(Option.none()),
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () => Effect.succeed(Option.none()),
      });

      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );

      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connecting",
        stage: "synchronizing",
        attempt: 1,
        generation: 0,
        lastFailure: null,
        routeFailures: new Map(),
        activeRouteId: null,
        retryAt: null,
      });
      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: LIVE_SHELL_SNAPSHOT,
      });
      yield* Queue.offer(events, { kind: "synchronized" });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "live"),
        Stream.runHead,
      );

      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connecting",
        stage: "synchronizing",
        attempt: 2,
        generation: 1,
        lastFailure: null,
        routeFailures: new Map(),
        activeRouteId: null,
        retryAt: null,
      });
      yield* SubscriptionRef.set(supervisorState, {
        desired: false,
        network: "online",
        phase: "available",
        stage: null,
        attempt: 2,
        generation: 2,
        lastFailure: null,
        routeFailures: new Map(),
        activeRouteId: null,
        retryAt: null,
      });
      yield* Deferred.await(saveStarted);

      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connecting",
        stage: "synchronizing",
        attempt: 3,
        generation: 3,
        lastFailure: null,
        routeFailures: new Map(),
        activeRouteId: null,
        retryAt: null,
      });
      for (let index = 0; index < 100; index += 1) {
        if ((yield* SubscriptionRef.get(shellState)).status === "synchronizing") break;
        yield* Effect.yieldNow;
      }

      expect((yield* SubscriptionRef.get(shellState)).status).toBe("synchronizing");
      expect(yield* Ref.get(saved)).toEqual([]);

      yield* Deferred.succeed(releaseSave, undefined);
      for (let index = 0; index < 100; index += 1) {
        if ((yield* Ref.get(saved)).length > 0) break;
        yield* Effect.yieldNow;
      }

      expect(yield* Ref.get(saved)).toEqual([LIVE_SHELL_SNAPSHOT]);
    }),
  );

  it.effect("re-persists same-sequence enrichment when an older in-flight save completes", () =>
    Effect.gen(function* () {
      const repositoryIdentity = {
        canonicalKey: "github.com/example/repo",
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "https://github.com/example/repo.git",
        },
      };
      const unenrichedSnapshot: OrchestrationV2ShellSnapshot = {
        ...LIVE_SHELL_SNAPSHOT,
        snapshotSequence: 1,
        projects: [{ ...v2Project, repositoryIdentity: null }],
      };
      const enrichedSnapshot: OrchestrationV2ShellSnapshot = {
        ...LIVE_SHELL_SNAPSHOT,
        snapshotSequence: 1,
        projects: [{ ...v2Project, repositoryIdentity }],
      };

      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const saved = yield* Ref.make<ReadonlyArray<OrchestrationV2ShellSnapshot>>([]);
      const unenrichedSaveStarted = yield* Deferred.make<void>();
      const releaseUnenrichedSave = yield* Deferred.make<void>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.none()),
        saveShell: (_environmentId, snapshot) =>
          Effect.gen(function* () {
            if (snapshot.projects[0]?.repositoryIdentity == null) {
              yield* Deferred.succeed(unenrichedSaveStarted, undefined);
              yield* Deferred.await(releaseUnenrichedSave);
            }
            yield* Ref.update(saved, (values) => [...values, snapshot]);
          }),
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeed(Option.none()),
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeed(Option.none()),
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () => Effect.succeed(Option.none()),
      });

      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );

      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connecting",
        stage: "synchronizing",
        attempt: 1,
        generation: 0,
        lastFailure: null,
        routeFailures: new Map(),
        activeRouteId: null,
        retryAt: null,
      });
      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: unenrichedSnapshot,
      });
      yield* Queue.offer(events, { kind: "synchronized" });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "live"),
        Stream.runHead,
      );

      // Disconnect flush starts an immediate persist of the unenriched snapshot
      // (debounced path needs TestClock advancement; flush does not).
      yield* SubscriptionRef.set(supervisorState, {
        desired: false,
        network: "online",
        phase: "available",
        stage: null,
        attempt: 1,
        generation: 1,
        lastFailure: null,
        routeFailures: new Map(),
        activeRouteId: null,
        retryAt: null,
      });
      yield* Deferred.await(unenrichedSaveStarted);

      // Same sequence, different content. Session stays open so the stream can
      // still apply enrichment while the older save is in flight.
      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: enrichedSnapshot,
      });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter(
          (state) =>
            Option.isSome(state.snapshot) &&
            state.snapshot.value.projects[0]?.repositoryIdentity != null,
        ),
        Stream.runHead,
      );

      // Completing the older same-sequence save must re-persist the latest object.
      yield* Deferred.succeed(releaseUnenrichedSave, undefined);
      for (let index = 0; index < 100; index += 1) {
        const values = yield* Ref.get(saved);
        if (values.length > 0 && values.at(-1)?.projects[0]?.repositoryIdentity != null) {
          break;
        }
        yield* Effect.yieldNow;
      }

      const finalSaved = (yield* Ref.get(saved)).at(-1);
      expect(finalSaved?.snapshotSequence).toBe(1);
      expect(finalSaved?.projects[0]?.repositoryIdentity).toEqual(repositoryIdentity);
    }),
  );

  it.effect("scope teardown flush stays stable while a save is blocked", () =>
    Effect.gen(function* () {
      const lateSnapshot: OrchestrationV2ShellSnapshot = {
        ...LIVE_SHELL_SNAPSHOT,
        snapshotSequence: 2,
        projects: [{ ...v2Project, title: "Late stream event" }],
      };
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const saved = yield* Ref.make<ReadonlyArray<OrchestrationV2ShellSnapshot>>([]);
      const saveStarted = yield* Deferred.make<void>();
      const releaseSave = yield* Deferred.make<void>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.none()),
        saveShell: (_environmentId, snapshot) =>
          Deferred.succeed(saveStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSave)),
            Effect.andThen(Ref.update(saved, (values) => [...values, snapshot])),
          ),
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeed(Option.none()),
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeed(Option.none()),
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () => Effect.succeed(Option.none()),
      });

      const scope = yield* Scope.make();
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
        Scope.provide(scope),
      );

      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connecting",
        stage: "synchronizing",
        attempt: 1,
        generation: 0,
        lastFailure: null,
        routeFailures: new Map(),
        activeRouteId: null,
        retryAt: null,
      });
      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: LIVE_SHELL_SNAPSHOT,
      });
      yield* Queue.offer(events, { kind: "synchronized" });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "live"),
        Stream.runHead,
      );

      // Close scope so the finalizer flush blocks on save. Workers must be
      // interrupted before that flush; late stream events must not extend it.
      const closeFiber = yield* Effect.forkChild(Scope.close(scope, Exit.void));
      yield* Deferred.await(saveStarted);
      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: lateSnapshot,
      });
      for (let index = 0; index < 50; index += 1) {
        yield* Effect.yieldNow;
      }
      yield* Deferred.succeed(releaseSave, undefined);
      yield* Fiber.join(closeFiber);

      const values = yield* Ref.get(saved);
      expect(values.length).toBeGreaterThan(0);
      expect(values.every((snapshot) => snapshot.snapshotSequence === 1)).toBe(true);
      expect(values.every((snapshot) => snapshot.projects[0]?.title !== "Late stream event")).toBe(
        true,
      );
    }),
  );

  it.effect("applies authoritative lower-sequence HTTP resets over client-ahead cache", () =>
    Effect.gen(function* () {
      const cachedSnapshot: OrchestrationV2ShellSnapshot = {
        ...v2ShellSnapshot,
        snapshotSequence: 20,
        projects: [{ ...v2Project, title: "Client ahead" }],
      };
      const httpSnapshot: OrchestrationV2ShellSnapshot = {
        ...v2ShellSnapshot,
        snapshotSequence: 4,
        projects: [{ ...v2Project, title: "Server reset" }],
      };
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.some(cachedSnapshot)),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeed(Option.none()),
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeed(Option.none()),
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () => Effect.succeed(Option.some(httpSnapshot)),
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );

      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter(
          (state) => Option.isSome(state.snapshot) && state.snapshot.value.snapshotSequence === 4,
        ),
        Stream.runHead,
      );

      const state = yield* SubscriptionRef.get(shellState);
      expect(Option.getOrThrow(state.snapshot).snapshotSequence).toBe(4);
      expect(Option.getOrThrow(state.snapshot).projects[0]?.title).toBe("Server reset");
    }),
  );

  it.effect.each([false, true])(
    "matches HTTP and WebSocket omission and tracks removals with the wider rule set to %s",
    (wide) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const subscribeInput = yield* Deferred.make<unknown>();
        const loadOptions = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
            Stream.unwrap(
              Deferred.succeed(subscribeInput, input).pipe(Effect.as(Stream.fromQueue(events))),
            ),
        } as unknown as WsRpcProtocolClient;
        const familySession: RpcSession.RpcSession = {
          ...session(client),
          initialConfig: Effect.succeed({
            shellResumeCompletionMarker: true,
            shellThreadFamilies: true,
            shellAppOwnedSubagentOmission: wide,
          } as never),
        };
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(familySession)),
          prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const cache = Persistence.EnvironmentCacheStore.of({
          loadShell: () => Effect.succeed(Option.none()),
          saveShell: () => Effect.void,
          loadThread: () => Effect.succeed(Option.none()),
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeed(Option.none()),
          saveServerConfig: () => Effect.void,
          loadVcsRefs: () => Effect.succeed(Option.none()),
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: () => Effect.void,
        });
        const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
          load: (_prepared, options) =>
            Ref.update(loadOptions, (all) => [...all, options]).pipe(
              Effect.as(
                Option.some({
                  ...LIVE_SHELL_SNAPSHOT,
                  idleSubagentsOmitted: true as const,
                  ...(wide ? { idleAppOwnedSubagentsOmitted: true as const } : {}),
                }),
              ),
            ),
        });
        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
        );
        const stateWhere = (predicate: (state: EnvironmentShellState) => boolean) =>
          SubscriptionRef.changes(shellState).pipe(Stream.filter(predicate), Stream.runHead);

        // Both transports must omit, or omitted children would come back through the socket.
        const omission = {
          omitIdleSubagents: true,
          ...(wide ? { omitIdleAppOwnedSubagents: true } : {}),
        };
        expect(yield* Deferred.await(subscribeInput)).toEqual({
          afterSequence: 1,
          requestCompletionMarker: true,
          ...omission,
        });
        expect(yield* Ref.get(loadOptions)).toEqual([omission]);
        const loaded = Option.getOrThrow(yield* stateWhere((state) => state.generation > 0));
        expect(loaded.removedAt.size).toBe(0);

        const gone = ThreadId.make("thread-gone");
        const otherGone = ThreadId.make("other-gone");
        yield* Queue.offerAll(events, [
          {
            kind: "snapshot",
            snapshot: { ...LIVE_SHELL_SNAPSHOT, threads: [] },
            resolvedRepositoryIdentityRoots: [],
          },
          { kind: "thread.removed", sequence: 2, location: "active", threadId: gone },
          { kind: "project.updated", sequence: 3, project: v2Project },
          // The duplicate cursor must not overwrite the first removal's sequence.
          { kind: "thread.removed", sequence: 3, location: "active", threadId: gone },
          { kind: "thread.removed", sequence: 4, location: "active", threadId: otherGone },
          { kind: "synchronized" },
        ]);
        const removed = Option.getOrThrow(yield* stateWhere((state) => state.removedAt.size === 2));
        // An enrichment refresh is not authoritative.
        expect(removed.generation).toBe(loaded.generation);
        expect(removed.removedAt.get(gone)).toBe(2);
        expect(removed.removedAt.get(otherGone)).toBe(4);
        expect(Option.getOrThrow(removed.snapshot).snapshotSequence).toBe(4);

        yield* Queue.offerAll(events, [
          { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 5 } },
          { kind: "project.updated", sequence: 6, project: v2Project },
          { kind: "synchronized" },
        ]);
        const reset = Option.getOrThrow(
          yield* stateWhere((state) => state.generation > loaded.generation),
        );
        expect(reset.removedAt.size).toBe(0);
        expect(Option.getOrThrow(reset.snapshot).snapshotSequence).toBe(6);
      }),
  );

  it.effect("fills deferred cached pull request links without overwriting newer rows", () =>
    Effect.gen(function* () {
      const link = (number: number): ThreadPullRequestLink => ({
        host: "github.com",
        repository: "pingdotgg/t3code",
        number,
        url: `https://github.com/pingdotgg/t3code/pull/${number}`,
        source: "agent",
        linkedAt: "2026-06-20T00:00:00.000Z",
        snapshot: null,
        stack: null,
      });
      const otherThreadId = ThreadId.make("thread-other");
      const cachedSnapshot: OrchestrationV2ShellSnapshot = {
        ...v2ShellSnapshot,
        snapshotSequence: 5,
        threads: [v2ThreadShell, { ...v2ThreadShell, id: otherThreadId }],
      };
      const linksReady = yield* Deferred.make<void>();
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () =>
          Effect.succeedSome({
            ...cachedSnapshot,
            loadPullRequests: Deferred.await(linksReady).pipe(
              Effect.as(
                new Map([
                  [v2ThreadShell.id, [link(1)]],
                  [otherThreadId, [link(2)]],
                ]),
              ),
            ),
          }),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      // No HTTP snapshot, so the cached rows stay until the socket sends deltas.
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () => Effect.succeedNone,
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );

      const threadsOf = (state: {
        readonly snapshot: Option.Option<OrchestrationV2ShellSnapshot>;
      }) => Option.getOrThrow(state.snapshot).threads;
      expect(threadsOf(yield* SubscriptionRef.get(shellState))).toEqual(cachedSnapshot.threads);

      // The server updates one row before the cached links finish decoding.
      const serverRow = { ...v2ThreadShell, title: "From server", pullRequests: [link(9)] };
      yield* Queue.offer(events, {
        kind: "thread.updated",
        sequence: 6,
        location: "active",
        thread: serverRow,
      });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => threadsOf(state)[0]?.title === "From server"),
        Stream.runHead,
      );

      yield* Deferred.succeed(linksReady, undefined);
      const filled = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.map(threadsOf),
        Stream.filter((threads) => threads[1]?.pullRequests !== undefined),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(filled[0]).toBe(serverRow);
      expect(filled[1]?.pullRequests).toEqual([link(2)]);
    }),
  );

  it.effect("shows HTTP rows before their pull request links and saves them once filled", () =>
    Effect.gen(function* () {
      const link: ThreadPullRequestLink = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 7,
        url: "https://github.com/pingdotgg/t3code/pull/7",
        source: "agent",
        linkedAt: "2026-06-20T00:00:00.000Z",
        snapshot: null,
        stack: null,
      };
      const httpSnapshot: OrchestrationV2ShellSnapshot = {
        ...v2ShellSnapshot,
        snapshotSequence: 3,
      };
      const linksReady = yield* Deferred.make<void>();
      const saved = yield* Queue.unbounded<OrchestrationV2ShellSnapshot>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.never,
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: (_environmentId, snapshot) => Queue.offer(saved, snapshot),
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () =>
          Effect.succeedSome({
            ...httpSnapshot,
            loadPullRequests: Deferred.await(linksReady).pipe(
              Effect.as(new Map([[v2ThreadShell.id, [link]]])),
            ),
          }),
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );

      const rows = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => Option.isSome(state.snapshot)),
        Stream.runHead,
        Effect.map((state) => Option.getOrThrow(Option.getOrThrow(state).snapshot)),
      );
      expect(rows.threads[0]?.pullRequests).toBeUndefined();
      expect(rows).not.toHaveProperty("loadPullRequests");

      yield* Deferred.succeed(linksReady, undefined);
      const filled = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.map((state) => Option.getOrThrow(state.snapshot).threads[0]),
        Stream.filter((thread) => thread?.pullRequests !== undefined),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(filled?.pullRequests).toEqual([link]);

      // The cache must end up with the links: the last save carries them.
      yield* TestClock.adjust("30 seconds");
      const saves = yield* Queue.takeAll(saved);
      expect(saves.at(-1)?.threads[0]?.pullRequests).toEqual([link]);
    }),
  );

  it.effect("does not save rows whose deferred links are still pending", () =>
    Effect.gen(function* () {
      const link: ThreadPullRequestLink = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 8,
        url: "https://github.com/pingdotgg/t3code/pull/8",
        source: "agent",
        linkedAt: "2026-06-20T00:00:00.000Z",
        snapshot: null,
        stack: null,
      };
      const saved = yield* Ref.make<ReadonlyArray<OrchestrationV2ShellSnapshot>>([]);
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.never,
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: (_environmentId, snapshot) => Ref.update(saved, (all) => [...all, snapshot]),
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () =>
          Effect.succeedSome({
            ...v2ShellSnapshot,
            snapshotSequence: 3,
            // Links never finish decoding before the shell closes.
            loadPullRequests: Effect.never.pipe(Effect.as(new Map([[v2ThreadShell.id, [link]]]))),
          }),
      });
      const scope = yield* Scope.make();
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
        Scope.provide(scope),
      );
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => Option.isSome(state.snapshot)),
        Stream.runHead,
      );

      // Neither the throttled worker nor the closing flush may save the rows without links.
      yield* TestClock.adjust("30 seconds");
      yield* Scope.close(scope, Exit.void);
      expect(yield* Ref.get(saved)).toEqual([]);
    }),
  );

  it.effect("drops an older snapshot's links once a newer snapshot reuses its rows", () =>
    Effect.gen(function* () {
      const link = (number: number): ThreadPullRequestLink => ({
        host: "github.com",
        repository: "pingdotgg/t3code",
        number,
        url: `https://github.com/pingdotgg/t3code/pull/${number}`,
        source: "agent",
        linkedAt: "2026-06-20T00:00:00.000Z",
        snapshot: null,
        stack: null,
      });
      const firstLinks = yield* Deferred.make<void>();
      const secondLinks = yield* Deferred.make<void>();
      // Set once each snapshot's links start decoding, i.e. once its rows are applied.
      const firstFillStarted = yield* Deferred.make<void>();
      const loads = yield* Ref.make(0);
      const subscriptions = yield* Ref.make(0);
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
          Stream.unwrap(Ref.update(subscriptions, (n) => n + 1).pipe(Effect.as(Stream.never))),
      } as unknown as WsRpcProtocolClient;
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      // Both snapshots carry the same row; only its pull request links differ.
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () =>
          Ref.updateAndGet(loads, (n) => n + 1).pipe(
            Effect.map((n) =>
              Option.some({
                ...v2ShellSnapshot,
                snapshotSequence: n,
                loadPullRequests: (n === 1
                  ? Deferred.succeed(firstFillStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(firstLinks)),
                    )
                  : Deferred.await(secondLinks)
                ).pipe(Effect.as(new Map([[v2ThreadShell.id, [link(n)]]]))),
              }),
            ),
          ),
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );
      yield* Deferred.await(firstFillStarted);

      // A new session loads a second snapshot that reuses the bare row.
      yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter(
          (state) => Option.isSome(state.snapshot) && state.snapshot.value.snapshotSequence === 2,
        ),
        Stream.runHead,
      );

      // The superseded first fill finishes first, then the second.
      yield* Deferred.succeed(firstLinks, undefined);
      yield* Deferred.succeed(secondLinks, undefined);
      const filled = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.map((state) => Option.getOrThrow(state.snapshot).threads[0]?.pullRequests),
        Stream.filter((links) => links !== undefined),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(filled).toEqual([link(2)]);
    }),
  );

  it.effect(
    "preserves omitted decoration sequence across replay, cursor and deferred links, resets on full snapshot, and invalidates generation when a legacy server drops decorationCursor",
    () =>
      Effect.gen(function* () {
        const root = v2ThreadShell;
        const child = {
          ...root,
          id: ThreadId.make("omitted-child"),
          lineage: {
            ...root.lineage,
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent" as const,
          },
          boxName: "Updated child",
        };
        const cached: OrchestrationV2ShellSnapshot = {
          ...v2ShellSnapshot,
          threads: [root],
          snapshotSequence: 5,
          idleSubagentsOmitted: true,
          decorationCursor: { epoch: "e1", revision: 1 },
        };
        const link: ThreadPullRequestLink = {
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 4,
          url: "https://github.com/pingdotgg/t3code/pull/4",
          source: "agent",
          linkedAt: "2026-06-20T00:00:00.000Z",
          snapshot: null,
          stack: null,
        };
        const links = yield* Deferred.make<void>();
        const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const subscribeInputs = yield* Queue.unbounded<OrchestrationV2SubscribeShellInput>();
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (
            input: OrchestrationV2SubscribeShellInput,
          ) =>
            Stream.fromEffect(Queue.offer(subscribeInputs, input)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(events)),
            ),
        } as unknown as WsRpcProtocolClient;
        const familySession = (): RpcSession.RpcSession => ({
          ...session(client),
          initialConfig: Effect.succeed({
            shellResumeCompletionMarker: true,
            shellThreadFamilies: true,
          } as never),
        });
        const activeSession = yield* SubscriptionRef.make(Option.some(familySession()));
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: activeSession,
          prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const cache = Persistence.EnvironmentCacheStore.of({
          loadShell: () =>
            Effect.succeedSome({
              ...cached,
              loadPullRequests: Deferred.await(links).pipe(Effect.as(new Map([[root.id, [link]]]))),
            }),
          saveShell: () => Effect.void,
          loadThread: () => Effect.succeedNone,
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeedNone,
          saveServerConfig: () => Effect.void,
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: () => Effect.void,
        });
        const loader = ShellSnapshotLoader.ShellSnapshotLoader.of({
          load: () => Effect.succeedNone,
        });
        const state = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, loader),
        );
        const wait = (
          predicate: (snapshot: OrchestrationV2ShellSnapshot, generation: number) => boolean,
        ) =>
          SubscriptionRef.changes(state).pipe(
            Stream.filter(
              (next) =>
                Option.isSome(next.snapshot) && predicate(next.snapshot.value, next.generation),
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        yield* Queue.take(subscribeInputs);
        yield* Queue.offer(events, {
          kind: "snapshot",
          snapshot: { ...cached, threads: [child], projects: [] },
          resolvedRepositoryIdentityRoots: [],
        });
        const patched = yield* wait((s) => omittedShellDecorationSequence(s) > 0);
        const revision = omittedShellDecorationSequence(Option.getOrThrow(patched.snapshot));
        yield* Queue.offer(events, { kind: "project.updated", sequence: 6, project: v2Project });
        const advanced = yield* wait((s) => s.snapshotSequence === 6);
        expect(omittedShellDecorationSequence(Option.getOrThrow(advanced.snapshot))).toBe(revision);
        yield* Queue.offer(events, {
          kind: "synchronized",
          decorationCursor: { epoch: "e1", revision: 3 },
        });
        const synced = yield* wait((s) => s.decorationCursor?.revision === 3);
        expect(omittedShellDecorationSequence(Option.getOrThrow(synced.snapshot))).toBe(revision);
        yield* Deferred.succeed(links, undefined);
        const filled = yield* wait((s) => s.threads[0]?.pullRequests?.[0]?.number === 4);
        expect(omittedShellDecorationSequence(Option.getOrThrow(filled.snapshot))).toBe(revision);
        yield* Queue.offer(events, {
          kind: "snapshot",
          snapshot: { ...cached, snapshotSequence: 10 },
        });
        const reset = yield* wait(
          (s, generation) => s.snapshotSequence === 10 && generation > synced.generation,
        );
        expect(omittedShellDecorationSequence(Option.getOrThrow(reset.snapshot))).toBe(0);

        // Reconnect to an older server that resumes incrementally without returning decorationCursor.
        yield* SubscriptionRef.set(activeSession, Option.some(familySession()));
        const resumedInput = yield* Queue.take(subscribeInputs);
        expect(resumedInput.decorationCursor).toEqual(cached.decorationCursor);
        yield* Queue.offer(events, { kind: "synchronized" });
        const downgraded = yield* wait(
          (s, generation) => s.decorationCursor === undefined && generation > reset.generation,
        );
        expect(Option.getOrThrow(downgraded.snapshot).decorationCursor).toBeUndefined();
      }).pipe(Effect.scoped),
  );
});
