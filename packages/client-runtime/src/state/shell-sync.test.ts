import { omittedShellDecorationSequence } from "./shellReducer.ts";
import {
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2SubscribeShellInput,
  type ServerConfig,
  ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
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
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { environmentMismatchError } from "../connection/errors.ts";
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

  it.effect("keeps saying why the list is not live while its silent connection is checked", () =>
    Effect.gen(function* () {
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
          Stream.fail(
            new EnvironmentAuthorizationError({
              message: "This sign-in may not read chats.",
              requiredScope: AuthOrchestrationReadScope,
            }),
          ),
      } as unknown as WsRpcProtocolClient;
      const live = {
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase: "connected" as const,
        generation: 1,
      };
      const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>(live);
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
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
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => Option.isSome(state.error)),
        Stream.runHead,
      );
      const failed = yield* SubscriptionRef.get(shellState);
      for (const checking of [true, false]) {
        yield* SubscriptionRef.set(supervisorState, { ...live, checking });
        yield* TestClock.adjust("1 second");
        // Nothing asks again on this connection, so "syncing" would never end.
        expect(yield* SubscriptionRef.get(shellState)).toMatchObject({
          status: failed.status,
          error: failed.error,
        });
      }
      yield* SubscriptionRef.set(supervisorState, { ...live, generation: 2 });
      yield* TestClock.adjust("1 second");
      expect((yield* SubscriptionRef.get(shellState)).status).toBe("synchronizing");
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
          Option.exists(state.error, (error) => error === "Could not load this computer's chats."),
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
    // RpcClient defaults to a 16-event buffer, which splits larger server chunks:
    // leading edge applies the first chunk immediately, and the rest coalesce within one frame.
    { bufferSize: 16, expectedSequences: [17, 51] },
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

  it.effect(
    "applies the first shell delta immediately and coalesces follow-up bursts within one frame",
    () =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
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
            ShellSnapshotLoader.ShellSnapshotLoader.of({
              load: () => Effect.succeed(Option.none()),
            }),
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

        const sequences: number[] = [];
        const collector = yield* SubscriptionRef.changes(shellState).pipe(
          Stream.drop(1),
          Stream.runForEach((state) =>
            Effect.sync(() => {
              if (Option.isSome(state.snapshot)) {
                sequences.push(state.snapshot.value.snapshotSequence);
              }
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );

        // First delta arrives at t=0 -> must apply immediately without advancing TestClock.
        yield* Queue.offer(events, {
          kind: "thread.updated",
          sequence: 2,
          location: "active",
          thread: { ...v2ShellSnapshot.threads[0]!, id: ThreadId.make("burst-0") },
        });
        yield* SubscriptionRef.changes(shellState).pipe(
          Stream.filter(
            (state) => Option.isSome(state.snapshot) && state.snapshot.value.snapshotSequence === 2,
          ),
          Stream.runHead,
        );
        expect(sequences).toEqual([2]);

        // Follow-up burst arrives within the same 16 ms frame -> held until frame ends, then applied once.
        for (let i = 1; i <= 5; i++) {
          yield* Queue.offer(events, {
            kind: "thread.updated",
            sequence: 2 + i,
            location: "active",
            thread: { ...v2ShellSnapshot.threads[0]!, id: ThreadId.make(`burst-${i}`) },
          });
          yield* TestClock.adjust("2 millis");
        }
        // Only 10 ms elapsed since t=0: still coalescing.
        expect(sequences).toEqual([2]);

        yield* TestClock.adjust("6 millis");
        yield* SubscriptionRef.changes(shellState).pipe(
          Stream.filter(
            (state) => Option.isSome(state.snapshot) && state.snapshot.value.snapshotSequence === 7,
          ),
          Stream.runHead,
        );
        expect(sequences).toEqual([2, 7]);
        const latest = Option.getOrThrow((yield* SubscriptionRef.get(shellState)).snapshot);
        expect(latest.threads.map((t) => t.id)).toEqual([
          "burst-0",
          "burst-1",
          "burst-2",
          "burst-3",
          "burst-4",
          "burst-5",
        ]);
        yield* Fiber.interrupt(collector);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["leading", "trailing"] as const)(
    "resubscribes from the last applied sequence when a %s batch dies during apply",
    (phase) =>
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
        yield* Queue.offerAll(first.events, [
          { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, threads: [v2ThreadShell] } },
          { kind: "synchronized" },
        ] as const);
        yield* liveAt(1);

        // Apply seq 2 on the leading edge so the 16 ms coalescing window starts.
        yield* Queue.offer(first.events, {
          kind: "thread.updated",
          sequence: 2,
          location: "active",
          thread: { ...v2ThreadShell, title: "Applied before defect" },
        });
        yield* liveAt(2);

        if (phase === "leading") {
          // Advance past the coalescing window so seq 3 runs on the leading edge.
          yield* TestClock.adjust("20 millis");
        }

        const defectiveItem: OrchestrationV2ShellStreamItem = {
          kind: "thread.updated",
          sequence: 3,
          location: "active",
          get thread(): never {
            throw new Error(`simulated ${phase} apply defect`);
          },
        };
        yield* Queue.offer(first.events, defectiveItem);

        if (phase === "trailing") {
          // Flush the trailing coalescing timer so the defect occurs inside the trailing flush.
          yield* TestClock.adjust("16 millis");
        }

        yield* SubscriptionRef.changes(shellState).pipe(
          Stream.filter((state) =>
            Option.exists(
              state.error,
              (error) => error === "Could not load this computer's chats.",
            ),
          ),
          Stream.runHead,
        );

        // Backoff passes and the subscription restarts from the last APPLIED sequence (2).
        yield* TestClock.adjust("250 millis");
        const retried = yield* Queue.take(subscriptions);
        expect(retried.input).toMatchObject({ afterSequence: 2 });

        yield* Queue.offerAll(retried.events, [
          {
            kind: "thread.updated",
            sequence: 3,
            location: "active",
            thread: { ...v2ThreadShell, title: "Recovered after defect" },
          },
          { kind: "synchronized" },
        ] as const);
        const resumed = yield* liveAt(3);
        expect(resumed.error).toEqual(Option.none());
        expect(Option.getOrThrow(resumed.snapshot).threads[0]?.title).toBe(
          "Recovered after defect",
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "resubscribes from the last applied sequence when the stream fails with pending coalesced deltas",
    () =>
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
        yield* Queue.offerAll(first.events, [
          { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, threads: [v2ThreadShell] } },
          { kind: "synchronized" },
        ] as const);
        yield* liveAt(1);

        // Seq 2 applies immediately on the leading edge.
        yield* Queue.offer(first.events, {
          kind: "thread.updated",
          sequence: 2,
          location: "active",
          thread: { ...v2ThreadShell, title: "Seq 2 applied" },
        });
        yield* liveAt(2);

        // Seq 3 and 4 arrive within the 16 ms coalescing window and stay pending.
        yield* Queue.offer(first.events, {
          kind: "thread.updated",
          sequence: 3,
          location: "active",
          thread: { ...v2ThreadShell, title: "Seq 3 pending" },
        });
        yield* TestClock.adjust("2 millis");
        yield* Queue.offer(first.events, {
          kind: "thread.updated",
          sequence: 4,
          location: "active",
          thread: { ...v2ThreadShell, title: "Seq 4 pending" },
        });
        for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
        expect(
          Option.getOrThrow((yield* SubscriptionRef.get(shellState)).snapshot).snapshotSequence,
        ).toBe(2);

        // Stream fails before the trailing flush fires.
        yield* Queue.failCause(
          first.events,
          Cause.die(new Error("stream died with pending items")),
        );
        yield* SubscriptionRef.changes(shellState).pipe(
          Stream.filter((state) =>
            Option.exists(
              state.error,
              (error) => error === "Could not load this computer's chats.",
            ),
          ),
          Stream.runHead,
        );

        // Resubscribe must ask from afterSequence: 2 (the last applied sequence), not 4.
        yield* TestClock.adjust("250 millis");
        const retried = yield* Queue.take(subscriptions);
        expect(retried.input).toMatchObject({ afterSequence: 2 });

        yield* Queue.offerAll(retried.events, [
          {
            kind: "thread.updated",
            sequence: 3,
            location: "active",
            thread: { ...v2ThreadShell, title: "Seq 3 replayed" },
          },
          {
            kind: "thread.updated",
            sequence: 4,
            location: "active",
            thread: { ...v2ThreadShell, title: "Seq 4 replayed" },
          },
          { kind: "synchronized" },
        ] as const);
        const resumed = yield* liveAt(4);
        expect(resumed.error).toEqual(Option.none());
        expect(Option.getOrThrow(resumed.snapshot).threads[0]?.title).toBe("Seq 4 replayed");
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

  it.effect("asks for a project's repository again when the app closed before it was saved", () =>
    Effect.gen(function* () {
      const repositoryIdentity = {
        canonicalKey: "github.com/acme/app",
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "https://github.com/acme/app.git",
        },
      };
      interface Phone {
        shell: OrchestrationV2ShellSnapshot;
        cursor: Persistence.BootSyncCursor;
      }
      // The computer leaves the repositories out for an app that says it has them.
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: OrchestrationV2SubscribeShellInput) =>
          Stream.fromIterable<OrchestrationV2ShellStreamItem>([
            ...(input.knownProjectIdentities === "with-repository"
              ? []
              : [
                  {
                    kind: "snapshot" as const,
                    snapshot: {
                      ...LIVE_SHELL_SNAPSHOT,
                      projects: [{ ...v2Project, repositoryIdentity }],
                      threads: [],
                    },
                    resolvedRepositoryIdentityRoots: [v2Project.workspaceRoot],
                    projectIdentities: "with-repository",
                  },
                ]),
            { kind: "synchronized" },
          ]).pipe(Stream.concat(Stream.never)),
      } as unknown as WsRpcProtocolClient;
      const openApp = Effect.fnUntraced(function* (phone: Phone) {
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const shell = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(
            Persistence.EnvironmentCacheStore,
            Persistence.EnvironmentCacheStore.of({
              loadShell: () => Effect.succeedSome(phone.shell),
              saveShell: (_id, snapshot) =>
                Effect.sync(() => {
                  phone.shell = snapshot;
                }),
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
            }),
          ),
          Effect.provideService(Persistence.BootSyncCursorStore, {
            readSync: () => phone.cursor,
            save: (_id, patch) =>
              Effect.sync(() => {
                phone.cursor = { ...phone.cursor, ...patch };
              }),
          }),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, {
            resumeCachedSnapshot: true,
            load: () => Effect.die("The saved list is enough"),
          }),
        );
        const live = yield* SubscriptionRef.changes(shell).pipe(
          Stream.filter((value) => value.status === "live"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        return Option.getOrThrow(live.snapshot).projects[0]?.repositoryIdentity;
      });

      const phone: Phone = {
        shell: LIVE_SHELL_SNAPSHOT,
        cursor: { shellSequence: 1, knownProjectIdentities: "without-repository" },
      };
      expect(yield* openApp(phone)).toEqual(repositoryIdentity);
      // iOS ends the app before the list is written.
      const closed: Phone = { ...phone };
      expect(closed.shell.projects[0]?.repositoryIdentity).toBeNull();
      expect(yield* openApp(closed)).toEqual(repositoryIdentity);

      // Once the list is saved, the repositories need not be sent again.
      yield* TestClock.adjust("1 second");
      expect(closed.shell.projects[0]?.repositoryIdentity).toEqual(repositoryIdentity);
      expect(closed.cursor.knownProjectIdentities).toBe("with-repository");
      expect(yield* openApp({ ...closed })).toEqual(repositoryIdentity);
    }),
  );

  // An updated app does not read a list the one before it saved in another format, but still
  // has the position saved beside it.
  it.effect.each([
    ["nothing new", []],
    [
      "only its projects' repositories to tell",
      [
        {
          kind: "snapshot",
          snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 9, threads: [] },
          resolvedRepositoryIdentityRoots: [v2Project.workspaceRoot],
        },
      ],
    ],
  ] as ReadonlyArray<readonly [string, ReadonlyArray<OrchestrationV2ShellStreamItem>]>)(
    "loads every chat when only the position is left of the saved list, and the computer has %s",
    ([, news]) =>
      Effect.gen(function* () {
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
            Stream.fromIterable<OrchestrationV2ShellStreamItem>([
              ...news,
              { kind: "synchronized" },
            ]).pipe(Stream.concat(Stream.never)),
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
        const shell = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(
            Persistence.EnvironmentCacheStore,
            Persistence.EnvironmentCacheStore.of({
              loadShell: () => Effect.succeedNone.pipe(Effect.delay("100 millis")),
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
            }),
          ),
          Effect.provideService(Persistence.BootSyncCursorStore, {
            readSync: () => ({ shellSequence: 5 }),
            save: () => Effect.void,
          }),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, {
            resumeCachedSnapshot: true,
            load: () => Effect.succeedSome({ ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 9 }),
          }),
        );
        // The subscription goes out before the saved list is read.
        yield* Effect.repeat(TestClock.adjust("50 millis"), { times: 10 });
        const value = yield* SubscriptionRef.get(shell);
        expect(value.status).toBe("live");
        expect(Option.getOrThrow(value.snapshot).threads.map((thread) => thread.id)).toEqual([
          v2ThreadShell.id,
        ]);
      }),
  );

  it.effect("resumes the synchronized shell cursor on foreground and socket reconnect", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(600_000);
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
      yield* Queue.offer(events, {
        kind: "synchronized",
        serverTimeMs: (yield* Clock.currentTimeMillis) + 90_000,
      });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((value) => value.status === "live"),
        Stream.runHead,
      );
      expect((yield* SubscriptionRef.get(shellState)).serverClockOffsetMs).toBe(90_000);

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
        serverTimeMs: (yield* Clock.currentTimeMillis) - 60_000,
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
      expect(updated.serverClockOffsetMs).toBe(-60_000);
      expect(Option.getOrThrow(updated.snapshot).threads[0]?.title).toBe(
        "changed while disconnected",
      );

      // A server from before the clock sample still sends a completion marker.
      yield* Queue.offer(events, { kind: "synchronized", throughSequence: 46 });
      const legacy = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((value) => Option.getOrNull(value.snapshot)?.snapshotSequence === 46),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(legacy.serverClockOffsetMs).toBeUndefined();

      // Seconds apart are the time the list took to arrive, not a clock that is off.
      yield* Queue.offer(events, {
        kind: "synchronized",
        serverTimeMs: (yield* Clock.currentTimeMillis) - 9_000,
      });
      const late = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((value) => value.serverClockOffsetMs !== undefined),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(late.serverClockOffsetMs).toBe(0);

      // An older server without a completion marker keeps the authoritative refresh.
      yield* SubscriptionRef.set(activeSession, Option.some(session(client, false)));
      expect(yield* Queue.take(inputs)).toMatchObject({ afterSequence: 20 });
      expect(yield* Ref.get(loaderCalls)).toBe(2);
    }),
  );

  it.effect("drops the saved messages of a deleted chat, but not of an archived one", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const forgotten = yield* Queue.unbounded<ThreadId>();
      const ownedForgotten = yield* Queue.unbounded<ReadonlyArray<ThreadId>>();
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
        removeThread: (_environmentId, threadId) => Queue.offer(forgotten, threadId),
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

      yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
        Effect.provideService(Persistence.EnvironmentOwnedDataCleanup, {
          clear: () => Effect.void,
          forgetThreads: (_environmentId, threadIds) => Queue.offer(ownedForgotten, threadIds),
        }),
      );

      const archivedId = ThreadId.make("archived-chat");
      const deletedId = ThreadId.make("deleted-chat");
      const removed = { kind: "thread.removed", location: "active" } as const;
      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 1 },
      });
      yield* Queue.offer(events, { ...removed, sequence: 2, threadId: archivedId });
      yield* Queue.offer(events, { ...removed, sequence: 3, threadId: deletedId, deleted: true });
      expect(yield* Queue.take(forgotten)).toBe(deletedId);
      expect(yield* Queue.take(ownedForgotten)).toEqual([deletedId]);
    }),
  );

  // The phone asks with its saved sequence before its saved list has loaded.
  it.effect.each([{ savedList: "loaded" }, { savedList: "still loading" }])(
    "drops the saved messages of a chat deleted while away, with its saved list $savedList",
    ({ savedList }) =>
      Effect.gen(function* () {
        const forgotten = yield* Queue.unbounded<ReadonlyArray<ThreadId>>();
        const deletedId = ThreadId.make("deleted-chat");
        const saved = { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 5 };
        // A server that no longer has the events in between names the deleted chats, then
        // sends the whole list.
        const items: ReadonlyArray<OrchestrationV2ShellStreamItem> = [
          {
            kind: "thread.removed",
            location: "active",
            sequence: 20,
            threadId: deletedId,
            deleted: true,
          },
          { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 30 } },
          { kind: "synchronized" },
        ];
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
            Stream.concat(Stream.fromIterable(items), Stream.never),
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
          loadShell: () =>
            savedList === "loaded" ? Effect.succeed(Option.some(saved)) : Effect.never,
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
          Effect.provideService(Persistence.BootSyncCursorStore, {
            readSync: () => (savedList === "loaded" ? undefined : { shellSequence: 5 }),
            save: () => Effect.void,
          }),
          Effect.provideService(
            ShellSnapshotLoader.ShellSnapshotLoader,
            ShellSnapshotLoader.ShellSnapshotLoader.of({
              resumeCachedSnapshot: true,
              load: () => Effect.succeed(Option.none()),
            }),
          ),
          Effect.provideService(Persistence.EnvironmentOwnedDataCleanup, {
            clear: () => Effect.void,
            forgetThreads: (_environmentId, threadIds) => Queue.offer(forgotten, threadIds),
          }),
        );

        yield* SubscriptionRef.changes(shellState).pipe(
          Stream.filter((value) => value.status === "live"),
          Stream.runHead,
        );
        expect(yield* Queue.take(forgotten)).toEqual([deletedId]);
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
        yield* TestClock.adjust("6 seconds");
      }
      expect((yield* Ref.get(saved)).map((snapshot) => snapshot.snapshotSequence)).toEqual([1]);
      yield* TestClock.adjust("6 seconds");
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
          {
            kind: "thread.removed",
            sequence: 4,
            location: "active",
            threadId: otherGone,
            deleted: true,
          },
          { kind: "synchronized" },
        ]);
        const removed = Option.getOrThrow(yield* stateWhere((state) => state.removedAt.size === 2));
        // An enrichment refresh is not authoritative.
        expect(removed.generation).toBe(loaded.generation);
        expect(removed.removedAt.get(gone)).toBe(2);
        expect(removed.removedAt.get(otherGone)).toBe(4);
        expect(removed.deletedIds).toEqual(new Set([otherGone]));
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
        expect(reset.deletedIds?.size ?? 0).toBe(0);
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
      const namedThreadId = ThreadId.make("thread-named");
      const cachedSnapshot: OrchestrationV2ShellSnapshot = {
        ...v2ShellSnapshot,
        snapshotSequence: 5,
        threads: [
          v2ThreadShell,
          { ...v2ThreadShell, id: otherThreadId },
          { ...v2ThreadShell, id: namedThreadId },
        ],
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
                  [namedThreadId, [link(3)]],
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
      // Another row only gets its name. That frame says nothing about links.
      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: {
          ...cachedSnapshot,
          projects: [],
          threads: [{ ...v2ThreadShell, id: namedThreadId, boxName: "Named" }],
        },
        resolvedRepositoryIdentityRoots: [],
      });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => threadsOf(state)[2]?.boxName === "Named"),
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
      expect(filled[2]).toMatchObject({ boxName: "Named", pullRequests: [link(3)] });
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

  it.effect(
    "pipelines cold subscribeShell on openingSession in parallel with initialConfig when resumeCachedSnapshot is enabled",
    () =>
      Effect.gen(function* () {
        const initialConfigGate = yield* Deferred.make<ServerConfig>();
        const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const subscribed = yield* Deferred.make<Record<string, unknown>>();
        let httpLoads = 0;
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: Record<string, unknown>) =>
            Stream.unwrap(
              Deferred.succeed(subscribed, input).pipe(Effect.as(Stream.fromQueue(events))),
            ),
        } as unknown as WsRpcProtocolClient;
        const opening = {
          client,
          initialConfig: Deferred.await(initialConfigGate),
          subscribeServerConfig: () => Stream.never,
          ready: Effect.void,
          probe: Effect.void,
          closed: Effect.never,
        } satisfies RpcSession.RpcSession;
        const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
        const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.none(),
        );
        const openingSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.some(opening),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: supervisorState,
          session: activeSession,
          openingSession,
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
        const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
          resumeCachedSnapshot: true,
          load: () =>
            Effect.sync(() => {
              httpLoads += 1;
              return Option.some(v2ShellSnapshot);
            }),
        });
        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
        );

        // Cold HTTP snapshot + subscribeShell must both run BEFORE initialConfig resolves (zero serial wait).
        const input = yield* Deferred.await(subscribed);
        expect(httpLoads).toBe(1);
        expect(input).toEqual({
          afterSequence: v2ShellSnapshot.snapshotSequence,
          omitIdleSubagents: true,
          omitIdleAppOwnedSubagents: true,
          requestCompletionMarker: true,
        });

        // Server streams synchronized before session publishes; holdUntilPublished
        // buffers it until supervisor.session publishes, then marks live immediately.
        yield* Queue.offer(events, { kind: "synchronized" });
        yield* Effect.yieldNow;
        expect((yield* SubscriptionRef.get(shellState)).status).not.toBe("live");

        yield* Deferred.succeed(initialConfigGate, {
          shellResumeCompletionMarker: true,
        } as unknown as ServerConfig);
        yield* SubscriptionRef.set(activeSession, Option.some(opening));
        yield* SubscriptionRef.set(openingSession, Option.none());
        yield* SubscriptionRef.changes(shellState).pipe(
          Stream.filter((value) => value.status === "live"),
          Stream.runHead,
        );
        expect(Option.getOrThrow((yield* SubscriptionRef.get(shellState)).snapshot)).toEqual(
          v2ShellSnapshot,
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "preserves the primary route's cold HTTP prefetch when a hedged route updates supervisor.prepared mid-race",
    () =>
      Effect.gen(function* () {
        const primaryPrepared: PreparedConnection = {
          ...PREPARED,
          httpBaseUrl: "https://primary.tail0000.ts.net:3773",
          socketUrl: "wss://primary.tail0000.ts.net:3773/ws",
        };
        const hedgePrepared: PreparedConnection = {
          ...PREPARED,
          httpBaseUrl: "https://hedge.t3coderelay.com",
          socketUrl: "wss://hedge.t3coderelay.com/ws",
        };
        const primaryHttpGate = yield* Deferred.make<void>();
        const primaryHttpStarted = yield* Deferred.make<void>();
        const hedgeHttpStarted = yield* Deferred.make<void>();
        const subscribed = yield* Deferred.make<unknown>();
        const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        let primaryLoads = 0;
        let hedgeLoads = 0;
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
            Stream.fromEffect(Deferred.succeed(subscribed, input)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(events)),
            ),
        } as unknown as WsRpcProtocolClient;
        const opening = {
          client,
          initialConfig: Effect.never,
          subscribeServerConfig: () => Stream.never,
          ready: Effect.void,
          probe: Effect.void,
          closed: Effect.never,
        } satisfies RpcSession.RpcSession;
        const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connecting",
          stage: "opening",
          generation: 0,
        });
        const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.none(),
        );
        const openingSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.none(),
        );
        const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
          Option.some(primaryPrepared),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: supervisorState,
          session: activeSession,
          openingSession,
          prepared: preparedRef,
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
        const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
          resumeCachedSnapshot: true,
          load: (prepared) =>
            prepared.httpBaseUrl === primaryPrepared.httpBaseUrl
              ? Effect.gen(function* () {
                  primaryLoads += 1;
                  yield* Deferred.succeed(primaryHttpStarted, undefined);
                  yield* Deferred.await(primaryHttpGate);
                  return Option.some(v2ShellSnapshot);
                })
              : Effect.gen(function* () {
                  hedgeLoads += 1;
                  yield* Deferred.succeed(hedgeHttpStarted, undefined);
                  return yield* Effect.never;
                }),
        });
        yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
        );

        // Primary route starts prefetching at stage="opening".
        yield* Deferred.await(primaryHttpStarted);
        expect(primaryLoads).toBe(1);

        // Hedged relay route updates supervisor.prepared mid-race; primary's prefetch must NOT be aborted.
        yield* SubscriptionRef.set(preparedRef, Option.some(hedgePrepared));
        yield* Effect.yieldNow;
        yield* Deferred.await(hedgeHttpStarted);
        expect(hedgeLoads).toBe(1);

        // Primary wins the race and enters synchronizing with a fresh PreparedConnection copy for the same URL.
        yield* SubscriptionRef.set(preparedRef, Option.some({ ...primaryPrepared }));
        yield* SubscriptionRef.set(openingSession, Option.some(opening));
        yield* Deferred.succeed(primaryHttpGate, undefined);

        // subscribeShell reuses the already-started primary HTTP prefetch (no second HTTP load).
        const input = yield* Deferred.await(subscribed);
        expect(primaryLoads).toBe(1);
        expect(input).toMatchObject({ afterSequence: v2ShellSnapshot.snapshotSequence });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "never applies or persists a cold HTTP shell prefetch before initialConfig proves environment identity (immediate or pending mismatch)",
    () =>
      Effect.gen(function* () {
        const unprovenPrepared: PreparedConnection = {
          environmentId: TARGET.environmentId,
          label: "Mac",
          httpBaseUrl: "https://mac.tailnet.ts.net:3773",
          socketUrl: "wss://mac.tailnet.ts.net:3773/ws",
          httpAuthorization: { _tag: "Bearer", token: "secret-for-environment-1" } as never,
          target: TARGET,
        };
        const foreignSnapshot: OrchestrationV2ShellSnapshot = {
          ...v2ShellSnapshot,
          snapshotSequence: 77,
        };
        const makeTestCache = (saved: OrchestrationV2ShellSnapshot[]) =>
          Persistence.EnvironmentCacheStore.of({
            loadShell: () => Effect.succeedNone,
            saveShell: (_id, snapshot) => Effect.sync(() => void saved.push(snapshot)),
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

        // Case 1: pending identity — HTTP prefetch finishes at 100ms, then initialConfig fails
        // with mismatch and openingSession is withdrawn. Nothing may be applied or persisted.
        const savedPending: OrchestrationV2ShellSnapshot[] = [];
        const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const identity = yield* Deferred.make<
          ServerConfig,
          ReturnType<typeof environmentMismatchError>
        >();
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
        } as unknown as WsRpcProtocolClient;
        const opening: RpcSession.RpcSession = {
          client,
          httpBaseUrl: unprovenPrepared.httpBaseUrl,
          initialConfig: Deferred.await(identity),
          subscribeServerConfig: () => Stream.never,
          ready: Effect.void,
          probe: Effect.void,
          closed: Effect.never,
        };
        const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connecting",
          stage: "opening",
          generation: 0,
        });
        const openingRef = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.some(opening),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: supervisorState,
          session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(Option.none()),
          openingSession: openingRef,
          prepared: yield* SubscriptionRef.make(Option.some(unprovenPrepared)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
          resumeCachedSnapshot: true,
          load: () => Effect.sleep("100 millis").pipe(Effect.as(Option.some(foreignSnapshot))),
        });
        const stateScope = yield* Scope.make();
        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, makeTestCache(savedPending)),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
          Scope.provide(stateScope),
        );
        for (let i = 0; i < 30; i++) yield* Effect.yieldNow;
        yield* TestClock.adjust("100 millis");
        for (let i = 0; i < 30; i++) yield* Effect.yieldNow;
        // Prefetch finished, but identity is still pending -> state must still have no snapshot.
        expect(Option.isNone((yield* SubscriptionRef.get(shellState)).snapshot)).toBe(true);

        yield* Deferred.fail(
          identity,
          environmentMismatchError({
            expected: TARGET.environmentId,
            actual: EnvironmentId.make("environment-2"),
          }),
        );
        yield* SubscriptionRef.set(openingRef, Option.none());
        yield* SubscriptionRef.set(supervisorState, {
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connecting",
          stage: "preparing",
          generation: 0,
        });
        for (let i = 0; i < 30; i++) yield* Effect.yieldNow;
        yield* Scope.close(stateScope, Exit.void);
        expect(savedPending).toEqual([]);

        // Case 2: fallback path (resumeCachedSnapshot: false) — initialConfig fails with
        // mismatch. Must stop before making a credentialed HTTP shell load.
        let fallbackHttpLoads = 0;
        const savedFallback: OrchestrationV2ShellSnapshot[] = [];
        const mismatchedSession: RpcSession.RpcSession = {
          client,
          httpBaseUrl: unprovenPrepared.httpBaseUrl,
          initialConfig: Effect.fail(
            environmentMismatchError({
              expected: TARGET.environmentId,
              actual: EnvironmentId.make("environment-2"),
            }),
          ),
          subscribeServerConfig: () => Stream.never,
          ready: Effect.void,
          probe: Effect.void,
          closed: Effect.never,
        };
        const fallbackSupervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(mismatchedSession)),
          prepared: yield* SubscriptionRef.make(Option.some(unprovenPrepared)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const fallbackLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
          load: () =>
            Effect.sync(() => {
              fallbackHttpLoads += 1;
              return Option.some(foreignSnapshot);
            }),
        });
        const fallbackScope = yield* Scope.make();
        const fallbackState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, fallbackSupervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, makeTestCache(savedFallback)),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, fallbackLoader),
          Scope.provide(fallbackScope),
        );
        for (let i = 0; i < 30; i++) yield* Effect.yieldNow;
        expect(fallbackHttpLoads).toBe(0);
        expect(Option.isNone((yield* SubscriptionRef.get(fallbackState)).snapshot)).toBe(true);
        yield* Scope.close(fallbackScope, Exit.void);
        expect(savedFallback).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "does not apply a hedge route's cold HTTP prefetch to the primary route's session (SH1)",
    () =>
      Effect.gen(function* () {
        const primaryPrepared: PreparedConnection = {
          ...PREPARED,
          httpBaseUrl: "https://primary.tail0000.ts.net:3773",
          socketUrl: "wss://primary.tail0000.ts.net:3773/ws",
        };
        const hedgePrepared: PreparedConnection = {
          ...PREPARED,
          httpBaseUrl: "https://hedge.t3coderelay.com",
          socketUrl: "wss://hedge.t3coderelay.com/ws",
        };
        const hedgeSnapshot: OrchestrationV2ShellSnapshot = {
          ...v2ShellSnapshot,
          snapshotSequence: 99,
        };
        const hedgeLoaded = yield* Deferred.make<void>();
        const subscribed = yield* Deferred.make<OrchestrationV2SubscribeShellInput>();
        const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (
            input: OrchestrationV2SubscribeShellInput,
          ) =>
            Stream.fromEffect(Deferred.succeed(subscribed, input)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(events)),
            ),
        } as unknown as WsRpcProtocolClient;
        const primarySession: RpcSession.RpcSession = {
          client,
          httpBaseUrl: primaryPrepared.httpBaseUrl,
          initialConfig: Effect.succeed({
            environment: { environmentId: TARGET.environmentId },
            shellResumeCompletionMarker: true,
          } as unknown as ServerConfig),
          subscribeServerConfig: () => Stream.never,
          ready: Effect.void,
          probe: Effect.void,
          closed: Effect.never,
        };
        const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connecting",
          stage: "opening",
          generation: 0,
        });
        const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.none(),
        );
        const openingSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.none(),
        );
        // Only the hedge route is in supervisor.prepared and prefetched; primary has no prefetch.
        const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
          Option.some(hedgePrepared),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: supervisorState,
          session: activeSession,
          openingSession,
          prepared: preparedRef,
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
        const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
          resumeCachedSnapshot: true,
          load: (prepared) =>
            prepared.httpBaseUrl === hedgePrepared.httpBaseUrl
              ? Deferred.succeed(hedgeLoaded, undefined).pipe(Effect.as(Option.some(hedgeSnapshot)))
              : Effect.succeedNone,
        });
        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
        );

        yield* Deferred.await(hedgeLoaded);
        // Primary session opens while supervisor.prepared still holds hedgePrepared.
        yield* SubscriptionRef.set(openingSession, Option.some(primarySession));
        const input = yield* Deferred.await(subscribed);
        // Must NOT claim or apply hedge's seq=99 snapshot for primary's session.
        expect(input.afterSequence).toBeUndefined();
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
        expect(Option.isNone((yield* SubscriptionRef.get(shellState)).snapshot)).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "interrupts an in-flight cold HTTP prefetch when supervisor state goes offline (SH2)",
    () =>
      Effect.gen(function* () {
        const prefetchStarted = yield* Deferred.make<void>();
        const prefetchInterrupted = yield* Deferred.make<void>();
        const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connecting",
          stage: "opening",
          generation: 0,
        });
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: supervisorState,
          session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(Option.none()),
          openingSession: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
            Option.none(),
          ),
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
        const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
          resumeCachedSnapshot: true,
          load: () =>
            Deferred.succeed(prefetchStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(prefetchInterrupted, undefined)),
            ),
        });
        yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
        );

        yield* Deferred.await(prefetchStarted);
        yield* SubscriptionRef.set(supervisorState, {
          ...AVAILABLE_CONNECTION_STATE,
          phase: "offline",
          network: "offline",
          stage: null,
          generation: 0,
        });
        yield* Deferred.await(prefetchInterrupted);
      }).pipe(Effect.scoped),
  );

  it.effect.each([true, false])(
    "keeps live shell status live when prewarming a speculative replacement and the live session wins (SH4/SH5, resumeCachedSnapshot=%s)",
    (resumeCachedSnapshot) =>
      Effect.gen(function* () {
        const liveEvents = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const prewarmEvents = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const prewarmSubscribed = yield* Deferred.make<void>();
        const liveClient = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(liveEvents),
        } as unknown as WsRpcProtocolClient;
        const spareClient = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
            Stream.fromEffect(Deferred.succeed(prewarmSubscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(prewarmEvents)),
            ),
        } as unknown as WsRpcProtocolClient;
        const liveSession = session(liveClient, true);
        const spareSession = session(spareClient, true);
        const activeRef = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.some(liveSession),
        );
        const openingRef = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.none(),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: activeRef,
          openingSession: openingRef,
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
        const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
          resumeCachedSnapshot,
          load: () => Effect.succeedSome({ ...v2ShellSnapshot, snapshotSequence: 5 }),
        });
        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
        );

        yield* Queue.offer(liveEvents, { kind: "synchronized" });
        yield* SubscriptionRef.changes(shellState).pipe(
          Stream.filter((value) => value.status === "live"),
          Stream.runHead,
        );

        const statuses: string[] = [];
        yield* SubscriptionRef.changes(shellState).pipe(
          Stream.runForEach((value) => Effect.sync(() => void statuses.push(value.status))),
          Effect.forkScoped({ startImmediately: true }),
        );

        // Speculative replacement prewarms while liveSession is still active.
        yield* SubscriptionRef.set(openingRef, Option.some(spareSession));
        yield* Deferred.await(prewarmSubscribed);
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
        // Live probe wins -> openingSession clears; shell must never have flipped to synchronizing.
        yield* SubscriptionRef.set(openingRef, Option.none());
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;

        expect(statuses.every((status) => status === "live")).toBe(true);
        expect((yield* SubscriptionRef.get(shellState)).status).toBe("live");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "does not overwrite activeSubscriptionSession during prewarm so live snapshots stay authoritative for the live session (SH4)",
    () =>
      Effect.gen(function* () {
        const liveEvents = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const prewarmEvents = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const prewarmSubscribed = yield* Deferred.make<void>();
        const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
        const subscribeInputs: Array<OrchestrationV2SubscribeShellInput> = [];
        let httpLoads = 0;
        const liveClient = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (
            input: OrchestrationV2SubscribeShellInput,
          ) => {
            subscribeInputs.push(input);
            return Stream.fromQueue(liveEvents);
          },
        } as unknown as WsRpcProtocolClient;
        const spareClient = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
            Stream.fromEffect(Deferred.succeed(prewarmSubscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(prewarmEvents)),
            ),
        } as unknown as WsRpcProtocolClient;
        // Legacy server without completion marker: resuming on the same session relies on
        // `lastAuthoritativeSession === session` (recorded from `activeSubscriptionSession`).
        const liveSession = session(liveClient, false);
        const spareSession = session(spareClient, false);
        const activeRef = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.some(liveSession),
        );
        const openingRef = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.none(),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: activeRef,
          openingSession: openingRef,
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
        const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
          load: () =>
            Effect.sync(() => {
              httpLoads += 1;
              return Option.some(v2ShellSnapshot);
            }),
        });
        yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
          Effect.provideService(
            ConnectionWakeups.ConnectionWakeups,
            ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
          ),
        );
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
        expect(httpLoads).toBe(1);
        expect(subscribeInputs.length).toBe(1);

        // Speculative replacement prewarms, then live session delivers a fresh snapshot and wins.
        yield* SubscriptionRef.set(openingRef, Option.some(spareSession));
        yield* Deferred.await(prewarmSubscribed);
        yield* Queue.offer(liveEvents, {
          kind: "snapshot",
          snapshot: { ...v2ShellSnapshot, snapshotSequence: 5 },
        });
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
        yield* SubscriptionRef.set(openingRef, Option.none());

        // Foreground resubscribe on liveSession must still recognize liveSession as authoritative
        // (no redundant HTTP reload, resumes from afterSequence: 5).
        yield* TestClock.adjust("3 seconds");
        yield* Queue.offer(wakeups, "application-active");
        for (let i = 0; i < 40; i++) yield* Effect.yieldNow;
        expect(subscribeInputs.length).toBe(2);
        expect(subscribeInputs[1]?.afterSequence).toBe(5);
        expect(httpLoads).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "interrupts the cold initialConfig waiter fiber when a losing opening session is withdrawn",
    () =>
      Effect.gen(function* () {
        let started = 0;
        let interrupted = 0;
        const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
        } as unknown as WsRpcProtocolClient;
        const hangingConfig = Effect.suspend(() => {
          started += 1;
          return Effect.never;
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted += 1;
            }),
          ),
        );
        const loser: RpcSession.RpcSession = {
          client,
          httpBaseUrl: PREPARED.httpBaseUrl,
          initialConfig: hangingConfig as never,
          subscribeServerConfig: () => Stream.never,
          ready: Effect.void,
          probe: Effect.void,
          closed: Effect.never,
        };
        const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connecting",
          stage: "opening",
          generation: 0,
        });
        const openingRef = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.none(),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: supervisorState,
          session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(Option.none()),
          openingSession: openingRef,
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
        const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
          resumeCachedSnapshot: true,
          load: () => Effect.succeedSome({ ...v2ShellSnapshot, snapshotSequence: 77 }),
        });
        const stateScope = yield* Scope.make();
        yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
          Scope.provide(stateScope),
        );

        yield* SubscriptionRef.set(openingRef, Option.some(loser));
        for (let i = 0; i < 40; i++) yield* Effect.yieldNow;
        expect(started).toBe(1);
        expect(interrupted).toBe(0);

        // Losing route is withdrawn: waiter must be interrupted immediately before stateScope closes.
        yield* SubscriptionRef.set(openingRef, Option.none());
        for (let i = 0; i < 40; i++) yield* Effect.yieldNow;
        expect(interrupted).toBe(1);
        yield* Scope.close(stateScope, Exit.void);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "uses the session's own prepared route instead of supervisor.prepared on the web/desktop fallback HTTP load",
    () =>
      Effect.gen(function* () {
        const ownPrepared: PreparedConnection = {
          ...PREPARED,
          httpBaseUrl: "https://session-own.example.test",
          socketUrl: "wss://session-own.example.test/ws",
        };
        const competingPrepared: PreparedConnection = {
          ...PREPARED,
          httpBaseUrl: "https://competing-route.example.test",
          socketUrl: "wss://competing-route.example.test/ws",
        };
        const loadedUrls: Array<string> = [];
        const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
        } as unknown as WsRpcProtocolClient;
        const ownSession: RpcSession.RpcSession = {
          client,
          httpBaseUrl: ownPrepared.httpBaseUrl,
          prepared: ownPrepared,
          initialConfig: Effect.succeed({ shellResumeCompletionMarker: true } as never),
          subscribeServerConfig: () => Stream.never,
          ready: Effect.void,
          probe: Effect.void,
          closed: Effect.never,
        };
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make<SupervisorConnectionState>(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
            Option.some(ownSession),
          ),
          openingSession: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
            Option.none(),
          ),
          // supervisor.prepared holds a competing route, not ownSession's route.
          prepared: yield* SubscriptionRef.make(Option.some(competingPrepared)),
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
        const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
          // Web/desktop fallback path (resumeCachedSnapshot omitted / false).
          load: (loaded) =>
            Effect.sync(() => {
              loadedUrls.push(loaded.httpBaseUrl);
              return Option.some({ ...v2ShellSnapshot, snapshotSequence: 12 });
            }),
        });
        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
        );

        for (let i = 0; i < 40; i++) yield* Effect.yieldNow;
        expect(loadedUrls).toEqual(["https://session-own.example.test"]);
        expect(
          Option.getOrThrow((yield* SubscriptionRef.get(shellState)).snapshot).snapshotSequence,
        ).toBe(12);
      }).pipe(Effect.scoped),
  );
});
