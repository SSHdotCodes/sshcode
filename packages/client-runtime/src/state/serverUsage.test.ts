import {
  AuthDiagnosticsReadScope,
  AuthSettingsWriteScope,
  AuthOrchestrationReadScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  UsageDay,
  UsageReadError,
  USAGE_CONTRACT_VERSION,
  WS_METHODS,
  type AuthSessionState,
  type AuthEnvironmentScope,
  type UsageContributors,
  type UsageContributorsInput,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerSettings,
  type ThreadUsage,
  type ThreadUsageInput,
  type UsageSource,
  type UsageSummary,
  type UsageSummaryInput,
  type WrappedYear,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { atomWhileHidden } from "./runtime.ts";
import { createServerEnvironmentAtoms } from "./server.ts";
import { createWrappedAtoms, wrappedKey } from "./wrapped.ts";
import { refreshUsage } from "./usage.ts";
import { createPlanActivityAtom, planActivity } from "./usageContributors.ts";

// Only the login is simulated. Exercise the real query and the RPC dispatch guard.
vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom }),
}));
const sessionStateAtom = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, never>>(AsyncResult.initial()),
);
const grant = (...scopes: AuthEnvironmentScope[]) =>
  AsyncResult.success<AuthSessionState>({
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
    scopes,
    permissions: scopes,
  });

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("usage-environment"),
  label: "Usage environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const INPUT: UsageSummaryInput = {
  sinceDay: UsageDay.make("2026-09-01"),
  untilDay: UsageDay.make("2026-09-04"),
  timeZone: "UTC",
};

const CONFIG = {
  settings: DEFAULT_SERVER_SETTINGS,
  providers: [],
  environment: { serverVersion: "0.0.1", capabilities: { usageContributors: true } },
} as unknown as ServerConfig;

const PRICING = { status: "unavailable" as const, source: "test", fetchedAt: null, knownModels: 0 };

const cursorSource = (refreshing: boolean): UsageSource => ({
  fingerprint: {
    hostId: "cursor.com",
    provider: "cursor",
    resolvedHomePath: "cursor-account:abc",
    volumeId: "abc",
  },
  status: "ok",
  scannedFiles: 1,
  skippedFiles: 0,
  malformedRecords: 0,
  distinctSessions: 1,
  message: null,
  ...(refreshing ? { refreshing: true as const } : {}),
});

const makeHarness = Effect.fn("ServerUsageTest.makeHarness")(function* (
  beforeRead: (
    request: number,
    input: UsageSummaryInput,
  ) => Effect.Effect<void, UsageReadError> = () => Effect.void,
  sources: (input: UsageSummaryInput) => readonly UsageSource[] = () => [],
  onThreadUsage?: (input: ThreadUsageInput) => Effect.Effect<ThreadUsage, UsageReadError>,
  registryOptions?: Parameters<typeof AtomRegistry.make>[0],
) {
  const events = yield* Queue.unbounded<ServerConfigStreamEvent>();
  let settings = DEFAULT_SERVER_SETTINGS;
  let requests = 0;
  const inputs: UsageSummaryInput[] = [];
  const contributorInputs: UsageContributorsInput[] = [];
  const keyReads = vi.fn(() => Effect.succeed([]));
  const countYear = vi.fn<() => Effect.Effect<WrappedYear>>();
  const client = {
    [WS_METHODS.wrappedRead]: countYear,
    [WS_METHODS.apiKeysManage]: keyReads,
    [WS_METHODS.serverGetUsageContributors]: (input: UsageContributorsInput) => {
      contributorInputs.push(input);
      const readAt = "2026-09-04T12:00:00.000Z";
      return Effect.succeed({
        readAt,
        totalTokens: 160,
        cachedTokens: 80,
        subagentTokens: 0,
        incompleteTurns: 0,
        chats: [
          {
            threadId: ThreadId.make("active"),
            title: "Browser training",
            tokens: 160,
            subagent: false,
            lastAt: readAt,
          },
        ],
      } satisfies UsageContributors);
    },
    [WS_METHODS.serverRefreshUsageRates]: () => Effect.succeed(PRICING),
    [WS_METHODS.subscribeServerConfig]: () =>
      Stream.concat(
        Stream.make({ version: 1 as const, type: "snapshot" as const, config: CONFIG }),
        Stream.fromQueue(events),
      ),
    [WS_METHODS.serverGetUsageSummary]: (input: UsageSummaryInput) =>
      Effect.gen(function* () {
        requests += 1;
        inputs.push(input);
        const price = settings.usagePriceOverrides["custom-model"]?.inputCostPerMillionTokens ?? 0;
        yield* beforeRead(requests, input);
        return {
          contractVersion: USAGE_CONTRACT_VERSION,
          readAt: "2026-09-04T12:00:00Z",
          ...input,
          buckets: [
            {
              day: input.sinceDay,
              provider: "codex",
              model: "custom-model",
              totals: {
                uncachedInputTokens: 1_000_000,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                outputTokens: 0,
                reasoningTokens: 0,
              },
              costUsd: price,
              cacheSavingsUsd: 0,
              costSource: price === 0 ? "unpriced" : "modelPriced",
              records: 1,
              unpricedRecords: price === 0 ? 1 : 0,
              sessions: 1,
            },
          ],
          sources: sources(input),
          pricing: PRICING,
          scanDurationMs: 0,
        } satisfies UsageSummary;
      }),
    [WS_METHODS.serverGetThreadUsage]: (input: ThreadUsageInput) =>
      onThreadUsage ? onThreadUsage(input) : Effect.die("unexpected serverGetThreadUsage call"),
  } as unknown as WsRpcProtocolClient;
  const session: RpcSession = {
    client,
    initialConfig: Effect.succeed(CONFIG),
    subscribeServerConfig: (input) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected",
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const environments = EnvironmentRegistry.EnvironmentRegistry.of({
    run: (_environmentId, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    followStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
  } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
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
  const runtime = Atom.runtime(
    Layer.merge(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
      Layer.succeed(Persistence.EnvironmentCacheStore, cache),
    ),
  );
  const initialConfigValueAtom = Atom.make(CONFIG);
  const atoms = createServerEnvironmentAtoms(runtime, {
    initialConfigValueAtom: () => initialConfigValueAtom,
  });
  const registry = yield* Effect.acquireRelease(
    Effect.sync(() => AtomRegistry.make(registryOptions)),
    (registry) => Effect.sync(() => registry.dispose()),
  );
  const updateSettings = Effect.fn("ServerUsageTest.updateSettings")(function* (
    next: ServerSettings,
  ) {
    settings = next;
    yield* Queue.offer(events, {
      version: 1,
      type: "settingsUpdated",
      payload: { settings },
    });
    yield* AtomRegistry.toStream(
      registry,
      atoms.configProjection({ environmentId: TARGET.environmentId, input: {} }),
    ).pipe(
      Stream.filter(
        (current) =>
          AsyncResult.isSuccess(current) &&
          current.value.latestEvent.type === "settingsUpdated" &&
          current.value.latestEvent.payload.settings === next,
      ),
      Stream.runHead,
    );
  });
  return {
    registry,
    atoms,
    contributorInputs,
    keyReads,
    countYear,
    requests: () => requests,
    inputs: () => inputs,
    updateSettings,
    summary: (input = INPUT) => atoms.usageSummary({ environmentId: TARGET.environmentId, input }),
  };
});

it.effect("shows the saved annual report immediately and recounts on a stale reopening", () =>
  Effect.scoped(
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      const { registry, atoms, countYear } = yield* makeHarness();
      const { environmentId } = TARGET;
      const session = sessionStateAtom(environmentId);
      registry.mount(session);
      registry.set(session, grant(AuthDiagnosticsReadScope, AuthSettingsWriteScope));
      const presentation = {
        entry: { target: TARGET },
        connection: { phase: "connected" },
        serverConfig: {
          ...CONFIG,
          environment: { platform: { os: "linux" }, capabilities: { wrapped: true } },
        },
      } as EnvironmentPresentation;
      const current = Atom.make(presentation);
      const view = createWrappedAtoms(
        atoms,
        {
          presentationAtom: () => current,
          presentationsAtom: Atom.make(new Map([[environmentId, presentation]])),
        },
        { sessionStateAtom },
      ).viewAtom(wrappedKey(2026, "UTC"));
      const year = (chats: number): WrappedYear => ({
        year: 2026,
        timeZone: "UTC",
        firstDay: "2026-12-01",
        days: [{ date: "2026-12-01", prompts: 1, turns: 1, subagents: 0, tokens: 0, peak: 1 }],
        hours: Array.from({ length: 24 }, () => 0),
        fromPhone: 0,
        chats,
        models: [],
        outputTokens: 0,
        agentHours: 1,
        peak: null,
        longest: null,
      });
      const second = yield* Deferred.make<WrappedYear>();
      countYear
        .mockReturnValueOnce(Effect.succeed(year(1)))
        .mockReturnValueOnce(Deferred.await(second));
      const settled = AtomRegistry.toStream(registry, view).pipe(
        Stream.filter((value) => !value.loading),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      const leave = registry.mount(view);
      expect((yield* settled).report?.chats).toBe(1);
      leave();
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(60_000));
      const leaveAgain = registry.mount(view);
      expect(registry.get(view).report?.chats).toBe(1);
      leaveAgain();
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(600_000));
      expect(countYear).toHaveBeenCalledTimes(1);
      registry.set(current, {
        ...presentation,
        connection: { phase: "offline", error: null, traceId: null },
      });
      const close = registry.mount(view);
      expect(registry.get(view)).toMatchObject({
        report: { chats: 1 },
        computers: [{ state: "away", counted: true }],
      });
      expect(countYear).toHaveBeenCalledTimes(1);
      registry.set(current, presentation);
      expect(registry.get(view).report?.chats).toBe(1);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
      expect(countYear).toHaveBeenCalledTimes(2);
      yield* Deferred.succeed(second, year(2));
      expect((yield* settled).report?.chats).toBe(2);
      close();
    }),
  ),
);

it.effect("uses the destination session for the guarded Settings key list", () =>
  Effect.gen(function* () {
    for (const allow of [true, false]) {
      const { registry, atoms, keyReads } = yield* makeHarness();
      const environmentId = TARGET.environmentId;
      registry.set(sessionStateAtom(EnvironmentId.make("another")), grant(AuthSettingsWriteScope));
      registry.set(
        sessionStateAtom(environmentId),
        grant(allow ? AuthSettingsWriteScope : AuthOrchestrationReadScope),
      );
      const query = atoms.apiKeys({ environmentId, input: { action: "list" } });
      const read = AtomRegistry.getResult(registry, query);
      if (allow) {
        expect(yield* read).toEqual([]);
        expect(keyReads).toHaveBeenCalledWith({ action: "list" });
      } else {
        expect(yield* read.pipe(Effect.flip)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
        });
        expect(keyReads).not.toHaveBeenCalled();
      }
    }
  }),
);
const contributorInput = {
  instanceIds: [ProviderInstanceId.make("codex_work")],
  since: "2026-09-03T22:00:00.000Z",
};

it.effect(
  "reads plan history through the connected session and hides it on loss of either grant",
  () =>
    Effect.gen(function* () {
      const { registry, atoms, contributorInputs } = yield* makeHarness();
      const environmentId = TARGET.environmentId;
      const session = sessionStateAtom(environmentId);
      const presentation = Atom.make({
        entry: { target: TARGET },
        connection: { phase: "connected" },
        serverConfig: CONFIG,
      } as EnvironmentPresentation | null);
      const activity = createPlanActivityAtom(
        atoms,
        { presentationAtom: () => presentation },
        { sessionStateAtom },
      )(
        JSON.stringify({
          since: contributorInput.since,
          sources: [{ environmentId, instanceIds: contributorInput.instanceIds }],
        }),
      );
      registry.mount(activity);
      expect(registry.get(activity).readings[0]?.result).toBe("loading");
      registry.set(session, grant(AuthDiagnosticsReadScope, AuthOrchestrationReadScope));
      const snapshot = yield* AtomRegistry.toStream(registry, activity).pipe(
        Stream.filter((s) => s.readings[0]?.result !== "loading"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(contributorInputs).toEqual([contributorInput]);
      expect(planActivity(snapshot, []).leaders[0]?.title).toBe("Browser training");
      for (const scope of [AuthOrchestrationReadScope, AuthDiagnosticsReadScope]) {
        registry.set(session, grant(scope));
        expect(registry.get(activity).readings[0]?.result).toBe("unavailable");
        expect(registry.get(activity).readings[0]?.issue).toBe("Requires chat and usage access");
        expect(planActivity(registry.get(activity), []).leaders).toEqual([]);
      }
      expect(contributorInputs).toHaveLength(1);
      registry.set(presentation, null);
      expect(registry.get(activity).readings[0]?.issue).toBe("Disconnected");
      expect(planActivity(registry.get(activity), []).leaders).toEqual([]);
    }),
);

it.effect("rejects a direct plan query when the destination lacks either read grant", () =>
  Effect.gen(function* () {
    for (const scope of [AuthOrchestrationReadScope, AuthDiagnosticsReadScope]) {
      const { registry, atoms, contributorInputs } = yield* makeHarness();
      const environmentId = TARGET.environmentId;
      registry.set(
        sessionStateAtom(EnvironmentId.make("another")),
        grant(AuthDiagnosticsReadScope, AuthOrchestrationReadScope),
      );
      registry.set(sessionStateAtom(environmentId), grant(scope));
      const query = atoms.usageContributors({ environmentId, input: contributorInput });
      const failure = yield* AtomRegistry.getResult(registry, query).pipe(Effect.flip);
      expect(failure).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        message: expect.stringContaining(
          scope === AuthDiagnosticsReadScope
            ? AuthOrchestrationReadScope
            : AuthDiagnosticsReadScope,
        ),
      });
      expect(contributorInputs).toHaveLength(0);
    }
  }),
);

function settledSummary<E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<UsageSummary, E>>,
) {
  return AtomRegistry.toStream(registry, atom).pipe(
    Stream.filterMap((result) =>
      AsyncResult.isSuccess(result) && !result.waiting
        ? Result.succeed(result.value)
        : Result.failVoid,
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

/** Answers with a refreshing Cursor source; the `awaitRefresh` request runs `followUp` first. */
const makeRefreshingHarness = Effect.fn("ServerUsageTest.makeRefreshingHarness")(function* (
  followUp: Effect.Effect<void, UsageReadError>,
) {
  const followUpStarted = yield* Deferred.make<void>();
  const harness = yield* makeHarness(
    (_request, input) =>
      input.awaitRefresh === true
        ? Deferred.succeed(followUpStarted, undefined).pipe(Effect.andThen(followUp))
        : Effect.void,
    (input) => [cursorSource(input.awaitRefresh !== true)],
  );
  return { ...harness, followUpStarted };
});

function waitForCost<E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<UsageSummary, E>>,
  cost: number,
) {
  return AtomRegistry.toStream(registry, atom).pipe(
    Stream.filter(
      (result) =>
        AsyncResult.isSuccess(result) &&
        !result.waiting &&
        result.value.buckets[0]?.costUsd === cost,
    ),
    Stream.runHead,
  );
}

it.effect("refreshes cached usage windows only when override prices change", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const current = harness.summary();
      const previous = harness.summary({ ...INPUT, sinceDay: UsageDay.make("2026-08-01") });
      const unmountCurrent = harness.registry.mount(current);
      const unmountPrevious = harness.registry.mount(previous);
      yield* waitForCost(harness.registry, current, 0);
      yield* waitForCost(harness.registry, previous, 0);
      unmountPrevious();
      expect(harness.requests()).toBe(2);

      const prices = {
        "custom-model": { inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 9 },
        "other-model": { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 },
      };
      yield* harness.updateSettings({ ...DEFAULT_SERVER_SETTINGS, usagePriceOverrides: prices });
      yield* waitForCost(harness.registry, current, 3);
      yield* waitForCost(harness.registry, previous, 3);
      expect(harness.requests()).toBe(4);

      yield* harness.updateSettings({
        ...DEFAULT_SERVER_SETTINGS,
        usagePriceOverrides: {
          "other-model": { outputCostPerMillionTokens: 2, inputCostPerMillionTokens: 1 },
          "custom-model": { outputCostPerMillionTokens: 9, inputCostPerMillionTokens: 3 },
        },
      });
      yield* harness.updateSettings({
        ...DEFAULT_SERVER_SETTINGS,
        usagePriceOverrides: prices,
        defaultTheme: "custom-theme",
      });
      yield* harness.updateSettings(DEFAULT_SERVER_SETTINGS);
      yield* waitForCost(harness.registry, current, 0);
      yield* waitForCost(harness.registry, previous, 0);
      expect(harness.requests()).toBe(6);
      unmountCurrent();
    }),
  ),
);

it.effect("restarts a pending usage read after a price change", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const harness = yield* makeHarness((request) =>
        request === 1
          ? Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            )
          : Effect.void,
      );
      const summary = harness.summary();
      const unmount = harness.registry.mount(summary);
      yield* Deferred.await(started);
      yield* harness.updateSettings({
        ...DEFAULT_SERVER_SETTINGS,
        usagePriceOverrides: {
          "custom-model": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 10 },
        },
      });
      yield* waitForCost(harness.registry, summary, 5);
      yield* Deferred.await(interrupted);
      expect(harness.requests()).toBe(2);
      unmount();
    }),
  ),
);

it.effect("settles after one usage read when no source is refreshing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const summary = harness.summary();
      const unmount = harness.registry.mount(summary);
      yield* settledSummary(harness.registry, summary);
      expect(harness.inputs()).toEqual([INPUT]);
      unmount();
    }),
  ),
);

it.effect("shows the cached usage summary until one awaited refresh replaces it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const refreshed = yield* Deferred.make<void>();
      const harness = yield* makeRefreshingHarness(Deferred.await(refreshed));
      const summary = harness.summary();
      const unmount = harness.registry.mount(summary);
      yield* Deferred.await(harness.followUpStarted);

      const provisional = harness.registry.get(summary);
      expect(AsyncResult.isSuccess(provisional) && provisional.waiting).toBe(true);
      expect(Option.getOrNull(AsyncResult.value(provisional))?.sources).toEqual([
        cursorSource(true),
      ]);
      expect(harness.inputs()).toEqual([INPUT, { ...INPUT, awaitRefresh: true }]);

      yield* Deferred.succeed(refreshed, undefined);
      expect((yield* settledSummary(harness.registry, summary)).sources).toEqual([
        cursorSource(false),
      ]);
      expect(harness.requests()).toBe(2);
      unmount();
    }),
  ),
);

it.effect("refreshes a visible summary without asking for the same cached figures again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeRefreshingHarness(Effect.void);
      const query = harness.summary();
      const unmount = harness.registry.mount(query);
      yield* settledSummary(harness.registry, query);
      harness.registry.refresh(query);
      yield* settledSummary(harness.registry, query);
      expect(harness.inputs()).toEqual([
        INPUT,
        { ...INPUT, awaitRefresh: true },
        { ...INPUT, awaitRefresh: true },
      ]);
      unmount();
    }),
  ),
);

it.effect("keeps the cached usage summary when the awaited refresh fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeRefreshingHarness(
        Effect.fail(new UsageReadError({ reason: "scanFailed", detail: "Cursor is down" })),
      );
      const summary = harness.summary();
      const unmount = harness.registry.mount(summary);
      expect((yield* settledSummary(harness.registry, summary)).sources).toEqual([
        cursorSource(true),
      ]);
      expect(AsyncResult.isSuccess(harness.registry.get(summary))).toBe(true);
      expect(harness.requests()).toBe(2);
      unmount();
    }),
  ),
);

it.effect("finishes a manual usage refresh only after the awaited refresh", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const refreshed = yield* Deferred.make<void>();
      const harness = yield* makeRefreshingHarness(Deferred.await(refreshed));
      const presentation = Atom.make({
        connection: { phase: "connected" },
      } as EnvironmentPresentation | null);
      let finished = false;
      const refreshing = refreshUsage({
        registry: harness.registry,
        server: harness.atoms,
        presentations: { presentationAtom: () => presentation },
        environmentIds: [TARGET.environmentId],
        input: INPUT,
      }).then(() => {
        finished = true;
      });
      yield* Deferred.await(harness.followUpStarted);
      expect(finished).toBe(false);
      yield* Deferred.succeed(refreshed, undefined);
      yield* Effect.promise(() => refreshing);
      expect(harness.requests()).toBe(2);
    }),
  ),
);

const baseTotals = (outputTokens: number) => ({
  tokens: {
    uncachedInputTokens: 100,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens,
    reasoningTokens: 0,
  },
  costUsd: outputTokens / 100,
  unpricedTokens: 0,
});

it.effect("shows cached threadUsage immediately and replaces it via awaitRefresh", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const followUpStarted = yield* Deferred.make<void>();
      const releaseFollowUp = yield* Deferred.make<void>();
      const threadInputs: ThreadUsageInput[] = [];
      const harness = yield* makeHarness(undefined, undefined, (input) =>
        Effect.gen(function* () {
          threadInputs.push(input);
          if (input.awaitRefresh === true) {
            yield* Deferred.succeed(followUpStarted, undefined);
            yield* Deferred.await(releaseFollowUp);
            return {
              readAt: "2026-09-04T12:00:05Z",
              allTime: baseTotals(250),
              today: baseTotals(250),
              compactions: { count: 0, summarizedTokens: 0, unknownSizes: 0, last: null },
              subagentRuns: 0,
              subagents: [],
              weeklyShare: null,
              notes: [],
            } satisfies ThreadUsage;
          }
          return {
            readAt: "2026-09-04T12:00:00Z",
            allTime: baseTotals(100),
            today: baseTotals(100),
            compactions: { count: 0, summarizedTokens: 0, unknownSizes: 0, last: null },
            subagentRuns: 0,
            subagents: [],
            weeklyShare: null,
            notes: [],
            refreshing: true,
          } satisfies ThreadUsage;
        }),
      );
      const threadInput = { threadId: ThreadId.make("t-1"), timeZone: "UTC" };
      const query = harness.atoms.threadUsage({
        environmentId: TARGET.environmentId,
        input: threadInput,
      });
      const unmount = harness.registry.mount(query);
      yield* Deferred.await(followUpStarted);

      const provisional = harness.registry.get(query);
      expect(AsyncResult.isSuccess(provisional) && provisional.waiting).toBe(true);
      expect(Option.getOrNull(AsyncResult.value(provisional))?.allTime.tokens.outputTokens).toBe(
        100,
      );
      expect(Option.getOrNull(AsyncResult.value(provisional))?.refreshing).toBe(true);
      expect(threadInputs).toEqual([threadInput, { ...threadInput, awaitRefresh: true }]);

      yield* Deferred.succeed(releaseFollowUp, undefined);
      const settled = yield* AtomRegistry.toStream(harness.registry, query).pipe(
        Stream.filterMap((result) =>
          AsyncResult.isSuccess(result) && !result.waiting
            ? Result.succeed(result.value)
            : Result.failVoid,
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(settled.allTime.tokens.outputTokens).toBe(250);
      expect(settled.refreshing).toBeUndefined();
      unmount();
    }),
  ),
);

it.effect("asks once per chat usage refresh and stops after the last reader leaves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      const requests: ThreadUsageInput[] = [];
      const harness = yield* makeHarness(
        undefined,
        undefined,
        (input) =>
          Effect.sync(() => {
            requests.push(input);
            const totals = baseTotals(input.awaitRefresh ? requests.length : 0);
            return {
              readAt: "2026-09-04T12:00:00Z",
              allTime: totals,
              today: totals,
              compactions: { count: 0, summarizedTokens: 0, unknownSizes: 0, last: null },
              subagentRuns: 0,
              subagents: [],
              weeklyShare: null,
              notes: [],
              ...(input.awaitRefresh ? {} : { refreshing: true as const }),
            };
          }),
        {
          scheduleTask: (task) => {
            let cancelled = false;
            queueMicrotask(() => {
              if (!cancelled) task();
            });
            return () => {
              cancelled = true;
            };
          },
        },
      );
      const input = { threadId: ThreadId.make("t-1"), timeZone: "UTC" };
      const query = harness.atoms.threadUsage({ environmentId: TARGET.environmentId, input });
      const unmount = harness.registry.mount(query);
      const other = harness.registry.mount(query);
      const settled = AtomRegistry.toStream(harness.registry, query).pipe(
        Stream.filter((result) => AsyncResult.isSuccess(result) && !result.waiting),
        Stream.runHead,
      );
      yield* settled;
      other();
      for (let count = 0; count < 2; count++) {
        vi.advanceTimersByTime(180_000);
        yield* settled;
      }
      const fresh = { ...input, awaitRefresh: true };
      expect(requests).toEqual([input, fresh, fresh, fresh]);
      unmount();
      // The idle wrappers are released by the atom registry on its async scheduler.
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(180_000));
      yield* Effect.yieldNow;
      expect(requests.length).toBe(4);
    }),
  ),
);

it.effect("a kept chat saves its totals without scanning usage again until it comes back", () =>
  Effect.scoped(
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      const requests: ThreadUsageInput[] = [];
      const { registry, atoms } = yield* makeHarness(undefined, undefined, (input) =>
        Effect.sync(() => {
          requests.push(input);
          const totals = baseTotals(requests.length);
          return {
            readAt: "2026-09-04T12:00:00Z",
            allTime: totals,
            today: totals,
            compactions: { count: 0, summarizedTokens: 0, unknownSizes: 0, last: null },
            subagentRuns: 0,
            subagents: [],
            weeklyShare: null,
            notes: [],
          };
        }),
      );
      const input = { threadId: ThreadId.make("kept"), timeZone: "UTC" };
      const query = atoms.threadUsage({ environmentId: TARGET.environmentId, input });
      const leave = registry.mount(query);
      const settled = AtomRegistry.getResult(registry, query, { suspendOnWaiting: true });
      expect((yield* settled).allTime.tokens.outputTokens).toBe(1);

      // A hidden pane keeps its quieter subscription even past the five-minute cache lifetime.
      const drop = registry.mount(atomWhileHidden(query));
      leave();
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10 * 60_000));
      expect(requests).toEqual([input]);
      const close = registry.mount(query);
      drop();
      expect(
        Option.getOrThrow(AsyncResult.value(registry.get(query))).allTime.tokens.outputTokens,
      ).toBe(1);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
      expect((yield* settled).allTime.tokens.outputTokens).toBe(2);
      expect(requests).toEqual([input, { ...input, awaitRefresh: true }]);
      close();
    }),
  ),
);

it.effect("stops saying a chat's usage is updating when the awaited read fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cached = {
        readAt: "2026-09-04T12:00:00Z",
        allTime: baseTotals(100),
        today: baseTotals(100),
        compactions: { count: 0, summarizedTokens: 0, unknownSizes: 0, last: null },
        subagentRuns: 0,
        subagents: [],
        weeklyShare: null,
        notes: [],
      } satisfies ThreadUsage;
      const harness = yield* makeHarness(undefined, undefined, (input) =>
        input.awaitRefresh === true
          ? Effect.fail(new UsageReadError({ reason: "scanFailed", detail: "The disk is gone" }))
          : Effect.succeed({ ...cached, refreshing: true as const }),
      );
      const query = harness.atoms.threadUsage({
        environmentId: TARGET.environmentId,
        input: { threadId: ThreadId.make("t-1"), timeZone: "UTC" },
      });
      const unmount = harness.registry.mount(query);
      const settled = yield* AtomRegistry.toStream(harness.registry, query).pipe(
        Stream.filterMap((result) =>
          AsyncResult.isSuccess(result) && !result.waiting
            ? Result.succeed(result.value)
            : Result.failVoid,
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(settled).toEqual(cached);
      unmount();
    }),
  ),
);
