import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings as Settings,
} from "@t3tools/contracts";
import type { ProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { collectUsageLimits } from "../mcp/OrchestratorUsageLimits.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { readProviderStatusCache, writeProviderStatusCache } from "./providerStatusCache.ts";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";

const provider = (id: string, checkedAt = "1970-01-01T00:00:00.000Z"): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", email: "account@example.test" },
  checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt,
    windows: [
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 50,
        resetsAt: "1970-01-08T00:00:00.000Z",
      },
    ],
  },
});

const withRegistry = <A, E, R>(
  entries: readonly { provider: ServerProvider; refresh: Effect.Effect<ServerProvider> }[],
  test: Effect.Effect<A, E, R | ProviderRegistry.ProviderRegistry>,
  baseDir?: string,
  settings?: Layer.Layer<ServerSettings.ServerSettingsService>,
) => {
  const instances = entries.map(({ provider, refresh }) => ({
    instanceId: provider.instanceId,
    driverKind: provider.driver,
    continuationIdentity: { driverKind: provider.driver, continuationKey: provider.instanceId },
    displayName: undefined,
    enabled: provider.enabled,
    snapshot: {
      getSnapshot: Effect.succeed(provider),
      refresh,
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
      resolveMaintenance: () => Effect.die("unused"),
    },
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: {} as ProviderInstance["textGeneration"],
  })) satisfies ProviderInstance[];
  const registryLayer = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    listInstances: Effect.succeed(instances),
    listUnavailable: Effect.succeed([]),
    getInstance: (id) => Effect.succeed(instances.find((instance) => instance.instanceId === id)),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
  });
  return test.pipe(
    Effect.provide(
      ProviderRegistry.layer.pipe(
        Layer.provide(registryLayer),
        Layer.provide(settings ?? Layer.empty),
        Layer.provide(ModelManifest.layerTest),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), baseDir ?? { prefix: "t3-usage-refresh-" }),
        ),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
};

it.effect(
  "publishes and clears the last failed reset check without changing quota readings",
  () => {
    const providers = [
      provider("codex"),
      { ...provider("claudeAgent"), driver: ProviderDriverKind.make("claudeAgent") },
    ];
    return withRegistry(
      providers.map((entry) => ({ provider: entry, refresh: Effect.succeed(entry) })),
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const before = yield* registry.getProviders;
        const at = "2026-12-29T01:30:00.000Z";
        yield* registry.setAnnouncedResetCheckFailure!(at);
        expect(
          (yield* registry.getProviders).map((p) => p.usageLimits?.announcedResetCheckFailedAt),
        ).toEqual([at, undefined]);
        yield* registry.setAnnouncedResetCheckFailure!(undefined);
        expect(yield* registry.getProviders).toEqual(before);
      }),
    ).pipe(Effect.scoped);
  },
);

it.effect("puts an announced early reset on the limits, and republishes when it changes", () =>
  Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<Settings>();
    const codex = ProviderDriverKind.make("codex");
    const announced = (hour: string) => ({
      [codex]: { by: `1970-01-01T${hour}:00:00.000Z`, saidAt: "1970-01-01T00:00:00.000Z" },
    });
    const at = (providers: ReadonlyArray<ServerProvider>) =>
      providers.map((entry) => entry.usageLimits?.windows[0]?.announcedResetAt);
    const codexOnly = provider("codex");
    yield* withRegistry(
      [
        codexOnly,
        { ...provider("claudeAgent"), driver: ProviderDriverKind.make("claudeAgent") },
      ].map((entry) => ({
        provider: entry,
        refresh: Effect.succeed(entry),
      })),
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        expect(at(yield* registry.getProviders)).toEqual(["1970-01-01T09:00:00.000Z", undefined]);
        const next = yield* registry.streamChanges.pipe(
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        // Lets the subscription and the registry's own watcher start.
        yield* TestClock.adjust("1 second");
        yield* PubSub.publish(changes, {
          ...DEFAULT_SERVER_SETTINGS,
          announcedResets: announced("11"),
        });
        const published = Option.getOrThrow(yield* Fiber.join(next));
        expect(at(published)).toEqual(["1970-01-01T11:00:00.000Z", undefined]);
        yield* TestClock.adjust("15 hours");
        expect(at(yield* registry.getProviders)).toEqual([undefined, undefined]);
      }),
      undefined,
      Layer.mock(ServerSettings.ServerSettingsService)({
        getProviderPolicy: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          announcedResets: announced("09"),
        }),
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        streamChanges: Stream.fromPubSub(changes),
        subscribeChanges: PubSub.subscribe(changes).pipe(
          Effect.map((subscription) => Stream.fromSubscription(subscription)),
        ),
      }),
    );
  }).pipe(Effect.scoped),
);

it.effect("restores Google Pro to its notice, never to old windows, and never retries it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-google-limits-" });
    yield* fs.makeDirectory(`${baseDir}/caches`, { recursive: true });
    const previous: ServerProvider = {
      ...provider("google_pro"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Google Pro",
      auth: { status: "authenticated", type: "oauth-personal" },
      models: [{ slug: "gemini", name: "Gemini", isCustom: false, capabilities: null }],
    };
    yield* writeProviderStatusCache({
      filePath: `${baseDir}/caches/google_pro.json`,
      provider: previous,
    });
    const limits = {
      checkedAt: previous.checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Google doesn't share limits with apps yet" },
    } as const;
    const pending: ServerProvider = {
      ...previous,
      installed: false,
      refreshing: true,
      status: "warning",
      auth: { status: "unknown", type: "oauth-personal" },
      models: [],
      usageLimits: limits,
    };
    const refreshes = yield* Ref.make(0);
    yield* TestClock.setTime(60 * 60_000);
    yield* withRegistry(
      [
        {
          provider: pending,
          refresh: Ref.update(refreshes, (n) => n + 1).pipe(
            Effect.as({ ...previous, usageLimits: limits }),
          ),
        },
      ],
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        expect((yield* registry.getProviders)[0]).toMatchObject({
          models: previous.models,
          usageLimits: limits,
        });
        yield* registry.refreshInstance(previous.instanceId);
        const before = yield* Ref.get(refreshes);
        const providers = yield* registry.getProvidersForUsageLimits(previous.instanceId);
        expect(yield* Ref.get(refreshes)).toBe(before);
        const reading = collectUsageLimits(providers, [], yield* Clock.currentTimeMillis, {})
          .providers[0];
        expect(reading).toMatchObject({
          windows: [],
          stale: false,
          unavailable: limits.unavailable,
        });
      }),
      baseDir,
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("serves saved models and quota before independently refreshing two providers", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-provider-restart-" });
    const caches = `${baseDir}/caches`;
    yield* fs.makeDirectory(caches, { recursive: true });
    yield* TestClock.setTime(60_000);
    const now = DateTime.formatIso(yield* DateTime.now);
    const { usageLimits: _limits, ...base } = provider("codex");
    const model = {
      slug: "detected",
      name: "Detected",
      isCustom: false,
      capabilities: { optionDescriptors: [{ id: "fast", label: "Fast", type: "boolean" }] },
    } satisfies ServerProvider["models"][number];
    const previous = { ...provider("codex"), models: [model] };
    const other = { ...previous, instanceId: ProviderInstanceId.make("codex_other") };
    for (const cached of [previous, other]) {
      yield* writeProviderStatusCache({
        filePath: `${caches}/${cached.instanceId}.json`,
        provider: cached,
      });
    }
    const oldOnDisk = yield* readProviderStatusCache(`${caches}/codex.json`);
    const slowStarted = yield* Deferred.make<void>();
    const releaseSlow = yield* Deferred.make<void>();
    const pending: ServerProvider = {
      ...base,
      auth: { ...base.auth, status: "unknown" },
      installed: false,
      status: "warning",
      refreshing: true,
      checkedAt: now,
      models: [{ ...model, capabilities: null }],
    };
    const fail = {
      ...previous,
      checkedAt: now,
      usageLimits: makeUnavailableUsageLimits({ checkedAt: now, reason: "probeFailed" }),
    };
    yield* withRegistry(
      [
        {
          provider: pending,
          refresh: Deferred.succeed(slowStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSlow)),
            Effect.as(fail),
          ),
        },
        {
          provider: { ...pending, instanceId: other.instanceId },
          refresh: Effect.succeed({
            ...other,
            checkedAt: now,
            usageLimits: { ...other.usageLimits!, checkedAt: now },
          }),
        },
      ],
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        expect(yield* registry.getProviders).toMatchObject(
          [previous, other].map((cached) => ({
            instanceId: cached.instanceId,
            refreshing: true,
            installed: true,
            status: "ready",
            models: cached.models,
            usageLimits: { ...cached.usageLimits, refreshing: true },
          })),
        );
        expect(yield* readProviderStatusCache(`${caches}/codex.json`)).toEqual(oldOnDisk);
        const failure = {
          kind: "billing_error",
          outOfCredit: true,
          occurredAt: now,
          message: "Out of credit",
        } as const;
        yield* registry.setProviderRecentFailure({ instanceId: previous.instanceId, failure });
        expect((yield* registry.getProviders)[0]?.recentFailure).toEqual(failure);
        expect((yield* readProviderStatusCache(`${caches}/codex.json`))?.recentFailure).toEqual(
          failure,
        );
        yield* registry.setProviderRecentFailure({
          instanceId: previous.instanceId,
          failure: null,
        });
        expect((yield* registry.getProviders)[0]?.recentFailure).toBeUndefined();
        expect(yield* readProviderStatusCache(`${caches}/codex.json`)).toEqual(oldOnDisk);

        const slowRefresh = yield* registry
          .refreshInstance(previous.instanceId)
          .pipe(Effect.forkChild);
        yield* Deferred.await(slowStarted);
        const fast = yield* registry.refreshInstance(other.instanceId);
        expect(fast[1]?.refreshing).toBeUndefined();
        expect(fast[1]?.usageLimits?.checkedAt).toBe(now);
        expect(fast[0]?.refreshing).toBe(true);
        yield* Deferred.succeed(releaseSlow, undefined);
        const failed = yield* Fiber.join(slowRefresh);
        expect(failed[0]?.usageLimits).toMatchObject({ ...previous.usageLimits, refreshing: true });
        expect(failed[0]?.usageLimits?.unavailable).toBeUndefined();
      }),
      baseDir,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "expires cached readiness after consecutive incomplete probes and resets on success",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-provider-readiness-" });
      const caches = `${baseDir}/caches`;
      yield* fs.makeDirectory(caches, { recursive: true });
      const { usageLimits: _limits, ...ready } = provider("codex");
      const saved: ServerProvider = {
        ...ready,
        models: [{ slug: "detected", name: "Detected", isCustom: false, capabilities: null }],
      };
      yield* writeProviderStatusCache({ filePath: `${caches}/codex.json`, provider: saved });
      const incomplete: ServerProvider = {
        ...ready,
        installed: false,
        auth: { status: "unknown" },
        status: "warning",
        refreshing: true,
        message: "Provider check timed out.",
      };
      const current = yield* Ref.make(incomplete);
      const refresh = Effect.gen(function* () {
        return { ...(yield* Ref.get(current)), checkedAt: DateTime.formatIso(yield* DateTime.now) };
      });
      yield* TestClock.setTime(60_000);
      yield* withRegistry(
        [{ provider: incomplete, refresh }],
        Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          expect((yield* registry.getProviders)[0]).toMatchObject({
            status: "ready",
            refreshing: true,
            models: saved.models,
          });
          yield* TestClock.adjust("1 minute");
          expect((yield* registry.refreshInstance(saved.instanceId))[0]?.status).toBe("ready");
          yield* TestClock.adjust("1 minute");
          expect((yield* registry.refreshInstance(saved.instanceId))[0]).toMatchObject({
            status: "warning",
            installed: false,
            auth: incomplete.auth,
            message: incomplete.message,
            models: saved.models,
          });
          yield* TestClock.adjust("1 minute");
          expect((yield* registry.refreshInstance(saved.instanceId))[0]?.status).toBe("warning");

          yield* Ref.set(current, saved);
          expect((yield* registry.refreshInstance(saved.instanceId))[0]).toMatchObject({
            status: "ready",
            installed: true,
          });
          yield* Ref.set(current, incomplete);
          expect((yield* registry.refreshInstance(saved.instanceId))[0]?.status).toBe("ready");
          yield* TestClock.adjust("1 minute");
          expect((yield* registry.refreshInstance(saved.instanceId))[0]?.status).toBe("ready");
          yield* TestClock.adjust("1 minute");
          expect((yield* registry.refreshInstance(saved.instanceId))[0]?.status).toBe("warning");
        }),
        baseDir,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "checks a reading from before the clock was corrected instead of waiting to catch up",
  () =>
    Effect.gen(function* () {
      const ahead = provider("codex", "1970-01-01T01:00:00.000Z");
      const current = provider("codex");
      yield* withRegistry(
        [{ provider: ahead, refresh: Effect.succeed(current) }],
        Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const [checked] = yield* registry.getProvidersForUsageLimits();
          expect(checked?.usageLimits?.checkedAt).toBe(current.checkedAt);
        }),
      );
    }),
);

it.effect("does not refresh a fresh reading even when provider health is old", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    yield* TestClock.setTime(11 * 60_000);
    const current = {
      ...provider("codex"),
      usageLimits: {
        ...provider("codex").usageLimits!,
        checkedAt: "1970-01-01T00:11:00.000Z",
      },
    };
    yield* withRegistry(
      [{ provider: current, refresh: Ref.update(calls, (n) => n + 1).pipe(Effect.as(current)) }],
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const result = yield* registry.getProvidersForUsageLimits();
        expect(result[0]?.usageLimits?.checkedAt).toBe(current.usageLimits!.checkedAt);
        expect(yield* Ref.get(calls)).toBe(0);
      }),
    );
  }),
);

it.effect(
  "refreshes stale providers in parallel and returns fresh answers within the shared deadline",
  () =>
    Effect.gen(function* () {
      const firstStarted = yield* Deferred.make<void>();
      const hungStarted = yield* Deferred.make<void>();
      const releaseHung = yield* Deferred.make<void>();
      const completed = yield* Deferred.make<void>();
      const fresh = provider("codex", "1970-01-01T00:11:01.000Z");
      yield* withRegistry(
        [
          {
            provider: provider("codex"),
            refresh: Deferred.succeed(firstStarted, undefined).pipe(
              Effect.andThen(Deferred.await(hungStarted)),
              Effect.andThen(Deferred.succeed(completed, undefined)),
              Effect.as(fresh),
            ),
          },
          {
            provider: provider("codex_work"),
            refresh: Deferred.succeed(hungStarted, undefined).pipe(
              Effect.andThen(Effect.uninterruptible(Deferred.await(releaseHung))),
              Effect.as(provider("codex_work")),
            ),
          },
        ],
        Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          yield* TestClock.setTime(11 * 60_000);
          const persisted = yield* registry.streamChanges.pipe(
            Stream.filter((providers) =>
              providers.some((row) => row.usageLimits?.checkedAt === fresh.usageLimits!.checkedAt),
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const start = yield* Clock.currentTimeMillis;
          const fiber = yield* registry.getProvidersForUsageLimits().pipe(Effect.forkChild);
          yield* Deferred.await(firstStarted);
          yield* Deferred.await(hungStarted);
          yield* Deferred.await(completed);
          yield* Fiber.join(persisted);
          yield* TestClock.adjust("3 seconds");
          const result = yield* Fiber.join(fiber);
          expect((yield* Clock.currentTimeMillis) - start).toBe(3000);
          const report = collectUsageLimits(result, [], yield* Clock.currentTimeMillis, {});
          expect(report.providers.map((row) => row.stale)).toEqual([false, true]);
          expect(report.providers[0]?.checkedAt).toBe(fresh.usageLimits!.checkedAt);
        }).pipe(Effect.ensuring(Deferred.succeed(releaseHung, undefined))),
      );
    }),
);

it.effect("only refreshes the requested enabled instance and also rechecks expired resets", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const expired = {
      ...provider("codex"),
      usageLimits: {
        ...provider("codex").usageLimits!,
        windows: [
          { ...provider("codex").usageLimits!.windows[0]!, resetsAt: "1970-01-01T00:00:00.000Z" },
        ],
      },
    };
    const disabled = { ...provider("codex_disabled"), enabled: false };
    yield* withRegistry(
      [expired, provider("codex_work"), disabled].map((p) => ({
        provider: p,
        refresh: Effect.sync(() => {
          calls.push(p.instanceId);
          return p;
        }),
      })),
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        yield* registry.getProvidersForUsageLimits(expired.instanceId);
        expect(calls).toEqual([expired.instanceId]);
        yield* registry.getProvidersForUsageLimits(disabled.instanceId);
        expect(calls).toEqual([expired.instanceId]);
        yield* TestClock.setTime(12 * 60_000);
        yield* registry.getProvidersForUsageLimits([expired.instanceId, disabled.instanceId]);
        expect(calls).toEqual([expired.instanceId, expired.instanceId]);
      }),
    );
  }),
);

it.effect("starts a check for a choice without waiting, and whoever asks next joins it", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const release = yield* Deferred.make<void>();
    const fresh = provider("codex", "1970-01-01T03:00:00.000Z");
    yield* TestClock.setTime(3 * 60 * 60_000);
    yield* withRegistry(
      [
        {
          provider: provider("codex"),
          refresh: Ref.update(calls, (n) => n + 1).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(fresh),
          ),
        },
      ],
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        yield* registry.refreshStaleUsageLimits([ProviderInstanceId.make("codex_work")]);
        expect(yield* Ref.get(calls)).toBe(0);
        // The clock stands still, so these two return without the check's answer.
        yield* registry.refreshStaleUsageLimits([fresh.instanceId]);
        yield* registry.refreshStaleUsageLimits();
        const asked = yield* registry
          .getProvidersForUsageLimits()
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(release, undefined);
        expect((yield* Fiber.join(asked))[0]?.usageLimits?.checkedAt).toBe(
          fresh.usageLimits!.checkedAt,
        );
        expect(yield* Ref.get(calls)).toBe(1);
      }),
    );
  }),
);

it.effect("a check that hangs holds up nobody once its three seconds are over", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(11 * 60_000);
    yield* withRegistry(
      [{ provider: provider("codex"), refresh: Effect.never }],
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        yield* registry.refreshStaleUsageLimits();
        yield* TestClock.adjust("2 seconds");
        const start = yield* Clock.currentTimeMillis;
        const asked = yield* registry
          .getProvidersForUsageLimits()
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(asked);
        yield* registry.getProvidersForUsageLimits();
        expect((yield* Clock.currentTimeMillis) - start).toBe(1000);
      }),
    );
  }),
);

it.effect("setting the clock back cannot extend a limit check or its retry delay", () =>
  Effect.gen(function* () {
    const account = provider("codex");
    let attempts = 0;
    const refresh = Effect.suspend(() =>
      ++attempts === 1 ? Effect.succeed(account) : Effect.never,
    );
    yield* TestClock.setTime(60 * 60_000);
    yield* withRegistry(
      [{ provider: account, refresh }],
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        yield* registry.getProvidersForUsageLimits();
        expect(attempts).toBe(1);
        // The first check put this account on a one-minute backoff.
        yield* TestClock.setTime(30 * 60_000);
        const second = yield* registry
          .getProvidersForUsageLimits()
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("3 seconds");
        yield* Fiber.join(second);
        expect(attempts).toBe(2);
        // A caller joining the second check should never wait longer than three seconds.
        yield* TestClock.setTime(15 * 60_000);
        const joined = yield* registry
          .getProvidersForUsageLimits()
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("3 seconds");
        expect(joined.pollUnsafe()).toBeDefined();
      }),
    );
  }),
);

it.effect("starts at most one probe a minute for a reading that stays stale", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    yield* TestClock.setTime(11 * 60_000);
    const stuck = provider("codex");
    yield* withRegistry(
      [{ provider: stuck, refresh: Ref.update(calls, (n) => n + 1).pipe(Effect.as(stuck)) }],
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        yield* registry.getProvidersForUsageLimits();
        yield* registry.getProvidersForUsageLimits();
        expect(yield* Ref.get(calls)).toBe(1);
        yield* TestClock.adjust("1 minute");
        yield* registry.getProvidersForUsageLimits();
        expect(yield* Ref.get(calls)).toBe(2);
      }),
    );
  }),
);

it.effect("does not show the old workspace's quota after switching workspaces", () =>
  Effect.gen(function* () {
    const original = provider("codex");
    const auth = { ...original.auth, email: "account@example.test", workspaceId: "personal" };
    const live = { ...original, auth };
    const failedAt = {
      ...original,
      usageLimits: makeUnavailableUsageLimits({
        checkedAt: "1970-01-01T00:01:00.000Z",
        reason: "probeFailed",
      }),
    };
    const current = yield* Ref.make(live);
    yield* withRegistry(
      [{ provider: live, refresh: Ref.get(current) }],
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        yield* TestClock.setTime(60_000);
        yield* Ref.set(current, { ...failedAt, auth });
        const sameWorkspace = yield* registry.refreshInstance(live.instanceId);
        expect(sameWorkspace[0]?.usageLimits?.windows).toHaveLength(1);
        yield* Ref.set(current, { ...failedAt, auth: { ...auth, workspaceId: "work" } });
        const newWorkspace = yield* registry.refreshInstance(live.instanceId);
        expect(newWorkspace[0]?.usageLimits).toEqual(failedAt.usageLimits);
      }),
    );
  }),
);

it.effect(
  "carries quota for the same credential fingerprint only when account identity is absent",
  () =>
    Effect.gen(function* () {
      const setup = (id: string, credentialFingerprint?: string) => {
        const original = provider(id);
        return {
          ...original,
          auth: { status: "authenticated", type: "oauth" },
          usageLimits: { ...original.usageLimits!, credentialFingerprint },
        } satisfies ServerProvider;
      };
      const matched = setup("codex", "fixture-account");
      const changed = setup("codex_changed", "old-fixture-account");
      const unidentified = setup("codex_unidentified");
      const entries = [
        { original: matched, fingerprint: "fixture-account", expectedWindows: 1 },
        { original: changed, fingerprint: "new-fixture-account", expectedWindows: 0 },
        { original: unidentified, fingerprint: undefined, expectedWindows: 0 },
      ].map(({ original, fingerprint, expectedWindows }) => {
        const failed = {
          ...original,
          usageLimits: {
            ...makeUnavailableUsageLimits({
              checkedAt: "1970-01-01T00:01:00.000Z",
              reason: "probeFailed",
            }),
            credentialFingerprint: fingerprint,
          },
        };
        return { provider: original, refresh: Effect.succeed(failed), expectedWindows };
      });
      yield* withRegistry(
        entries,
        Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          yield* TestClock.setTime(60_000);
          for (const entry of entries) {
            const result = yield* registry.refreshInstance(entry.provider.instanceId);
            expect(
              result.find((row) => row.instanceId === entry.provider.instanceId)?.usageLimits
                ?.windows,
            ).toHaveLength(entry.expectedWindows);
          }
        }),
      );
    }),
);

it.effect(
  "invalidates Claude readiness and quota on a credential change live and across boot",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-credential-cache-" });
      const driverKind = ProviderDriverKind.make("claudeAgent");
      const instanceId = ProviderInstanceId.make("claude_token");
      const config = (value: string) => ({
        [instanceId]: {
          driver: driverKind,
          environment: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", value, sensitive: true }],
          config: { alwaysUseToken: true },
        },
      });
      const alpha = config("synthetic-a");
      const beta = config("synthetic-b");
      const cached: ServerProvider = {
        ...provider(instanceId),
        driver: driverKind,
        auth: { status: "authenticated" },
      };
      const { usageLimits: _cachedLimits, ...status } = cached;
      const pending: ServerProvider = {
        ...status,
        installed: false,
        status: "warning",
        auth: { status: "unknown" },
        refreshing: true,
      };
      const probeStarted = yield* Deferred.make<void>();
      const finishOldProbe = yield* Deferred.make<void>();
      const driver = {
        driverKind,
        metadata: { displayName: "Claude", supportsMultipleInstances: true },
        configSchema: Schema.Struct({ alwaysUseToken: Schema.Boolean }),
        defaultConfig: () => ({ alwaysUseToken: true }),
        create: ({ environment, enabled }) => {
          const first = environment[0]?.value === "synthetic-a";
          return Effect.succeed({
            instanceId,
            driverKind,
            continuationIdentity: { driverKind, continuationKey: "same-home" },
            displayName: undefined,
            enabled,
            snapshot: {
              getSnapshot: Effect.succeed(pending),
              refresh: first
                ? Deferred.succeed(probeStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(finishOldProbe)),
                    Effect.as(cached),
                  )
                : Effect.succeed(pending),
              streamChanges: Stream.empty,
              applyUsageLimits: () => Effect.void,
              resolveMaintenance: () => Effect.die("unused"),
            },
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          });
        },
      } satisfies ProviderDriver<{ readonly alwaysUseToken: boolean }>;
      const makeRegistry = (configMap: ReturnType<typeof config>) =>
        ProviderInstanceRegistry.makeProviderInstanceRegistry({ drivers: [driver], configMap });
      const withInstances = <A, E, R>(
        instances: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
        effect: Effect.Effect<A, E, R | ProviderRegistry.ProviderRegistry>,
      ) =>
        effect.pipe(
          Effect.provide(
            ProviderRegistry.layer.pipe(
              Layer.provide(
                Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, instances),
              ),
              Layer.provide(ModelManifest.layerTest),
              Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
              Layer.provide(NodeServices.layer),
            ),
          ),
          Effect.scoped,
        );
      const old = yield* makeRegistry(alpha);
      const credentialFingerprint = (yield* old.registry.getInstance(instanceId))
        ?.credentialSettings?.fingerprint;
      expect(credentialFingerprint).toMatch(/^[a-f\d]{64}$/);
      const filePath = `${baseDir}/caches/${instanceId}.json`;
      yield* fs.makeDirectory(`${baseDir}/caches`, { recursive: true });
      yield* writeProviderStatusCache({
        filePath,
        provider: cached,
        configuredCredentialFingerprint: credentialFingerprint,
      });
      const assertPending = (snapshot: ServerProvider | undefined) => {
        expect(snapshot).toMatchObject({ status: "warning", installed: false, auth: pending.auth });
        expect(snapshot?.usageLimits).toBeUndefined();
      };
      const replacement = yield* makeRegistry(beta);
      yield* withInstances(
        replacement.registry,
        Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          assertPending((yield* registry.getProviders)[0]);
        }),
      );
      yield* withInstances(
        old.registry,
        Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          expect((yield* registry.getProviders)[0]).toMatchObject({
            status: "ready",
            usageLimits: { refreshing: true, windows: cached.usageLimits?.windows },
          });
          const oldProbe = yield* registry.refreshInstance(instanceId).pipe(Effect.forkChild);
          yield* Deferred.await(probeStarted);
          const newSnapshot = yield* registry.streamChanges.pipe(
            Stream.flatMap(Stream.fromIterable),
            Stream.filter((snapshot) => snapshot.instanceId === instanceId && !snapshot.installed),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* old.mutator.reconcile(beta);
          yield* Fiber.join(newSnapshot);
          yield* Deferred.succeed(finishOldProbe, undefined);
          assertPending((yield* Fiber.join(oldProbe))[0]);
          assertPending((yield* registry.getProviders)[0]);
          expect(yield* readProviderStatusCache(filePath)).toBeUndefined();
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "serves the reading saved before a restart while probes read nothing, until a live one",
  () =>
    Effect.gen(function* () {
      const HOUR = 3_600_000;
      const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-usage-fallback-" });
      const caches = `${baseDir}/caches`;
      yield* fs.makeDirectory(caches, { recursive: true });
      const saved = (id: string): ServerProvider => ({
        ...provider(id, iso(0)),
        usageLimits: {
          checkedAt: iso(0),
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "5-hour",
              usedPercent: 80,
              resetsAt: iso(HOUR),
            },
            { ...provider(id).usageLimits!.windows[0]!, usedPercent: 40 },
          ],
        },
      });
      for (const id of ["codex", "codex_pending"]) {
        yield* writeProviderStatusCache({ filePath: `${caches}/${id}.json`, provider: saved(id) });
      }
      yield* TestClock.setTime(2 * HOUR);
      const failedAt = (id: string, ms: number): ServerProvider => ({
        ...provider(id, iso(ms)),
        usageLimits: makeUnavailableUsageLimits({
          checkedAt: iso(ms),
          reason: "probeFailed",
          message: "Limits show again the next time it runs.",
        }),
      });
      const current = yield* Ref.make(failedAt("codex", 2 * HOUR));
      // Never read before this process and not readable now: only the notice remains.
      const unread = failedAt("codex_work", 2 * HOUR);
      // Published before its first probe, so it carries no limits yet.
      const { usageLimits: _none, ...pending } = provider("codex_pending", iso(2 * HOUR));
      yield* withRegistry(
        [
          { provider: yield* Ref.get(current), refresh: Ref.get(current) },
          { provider: unread, refresh: Effect.succeed(unread) },
          {
            provider: { ...pending, auth: { status: "unknown" }, refreshing: true },
            refresh: Effect.succeed(pending),
          },
        ],
        Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const limitsOf = (providers: ReadonlyArray<ServerProvider>, id: string) =>
            providers.find((row) => row.instanceId === id)?.usageLimits;

          const booted = yield* registry.getProviders;
          const older = limitsOf(booted, "codex");
          expect(older?.checkedAt).toBe(iso(0));
          expect(older?.unavailable?.message).toBe("Limits show again the next time it runs.");
          // The five-hour window reset an hour ago, so its 80% says nothing now.
          expect(older?.windows.map((window) => [window.id, window.usedPercent])).toEqual([
            ["weekly", 40],
          ]);
          expect(limitsOf(booted, "codex_work")).toEqual(unread.usageLimits);
          expect(limitsOf(booted, "codex_pending")).toBeUndefined();
          yield* registry.setProviderRecentUse(new Map([[pending.instanceId, 1]]));
          expect(limitsOf(yield* registry.getProviders, "codex_pending")).toBeUndefined();
          // A second restart before the first probe still finds the saved reading.
          const onDisk = yield* readProviderStatusCache(`${caches}/codex_pending.json`);
          expect(onDisk?.usageLimits?.windows).toHaveLength(2);
          const identified = yield* registry.refreshInstance(pending.instanceId);
          expect(limitsOf(identified, "codex_pending")?.windows).toHaveLength(1);

          const live = provider("codex", iso(2 * HOUR));
          yield* Ref.set(current, live);
          const refreshed = yield* registry.getProvidersForUsageLimits(
            ProviderInstanceId.make("codex"),
          );
          expect(limitsOf(refreshed, "codex")?.unavailable).toBeUndefined();
          expect(limitsOf(refreshed, "codex")?.windows.map((window) => window.usedPercent)).toEqual(
            [50],
          );

          // The next failure falls back to that live reading, not the one from before the restart.
          yield* TestClock.setTime(3 * HOUR);
          yield* Ref.set(current, failedAt("codex", 3 * HOUR));
          const failedAgain = yield* registry.getProvidersForUsageLimits(
            ProviderInstanceId.make("codex"),
          );
          expect(limitsOf(failedAgain, "codex")?.checkedAt).toBe(iso(2 * HOUR));
          expect(limitsOf(failedAgain, "codex")?.unavailable?.reason).toBe("probeFailed");
          expect(
            limitsOf(failedAgain, "codex")?.windows.map((window) => window.usedPercent),
          ).toEqual([50]);
        }),
        baseDir,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect(
  "coalesces overlapping refreshInstance and untargeted refresh calls for the same instance",
  () =>
    Effect.gen(function* () {
      const codex = provider("codex");
      const refreshCalls = yield* Ref.make(0);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* withRegistry(
        [
          {
            provider: codex,
            refresh: Ref.update(refreshCalls, (n) => n + 1).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Deferred.await(release)),
              Effect.as(codex),
            ),
          },
        ],
        Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const explicitA = yield* registry
            .refreshInstance(codex.instanceId)
            .pipe(Effect.forkChild);
          yield* Deferred.await(started);
          const explicitB = yield* registry
            .refreshInstance(codex.instanceId)
            .pipe(Effect.forkChild({ startImmediately: true }));
          const all = yield* registry.refresh().pipe(Effect.forkChild({ startImmediately: true }));
          yield* Effect.yieldNow;
          expect(yield* Ref.get(refreshCalls)).toBe(1);

          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(explicitA);
          yield* Fiber.join(explicitB);
          yield* Fiber.join(all);
          expect(yield* Ref.get(refreshCalls)).toBe(1);
        }),
      );
    }),
);

it.effect(
  "backs off persistently stale quota probes exponentially and resets on explicit refresh",
  () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);
      yield* TestClock.setTime(11 * 60_000);
      const stuck = provider("codex");
      yield* withRegistry(
        [{ provider: stuck, refresh: Ref.update(calls, (n) => n + 1).pipe(Effect.as(stuck)) }],
        Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          // 1st attempt runs immediately -> next retry after 1m.
          yield* registry.getProvidersForUsageLimits();
          expect(yield* Ref.get(calls)).toBe(1);

          // +1m: 2nd attempt runs -> next retry backs off to 2m.
          yield* TestClock.adjust("1 minute");
          yield* registry.getProvidersForUsageLimits();
          expect(yield* Ref.get(calls)).toBe(2);

          // +1m (only 1m into 2m backoff): skipped!
          yield* TestClock.adjust("1 minute");
          yield* registry.getProvidersForUsageLimits();
          expect(yield* Ref.get(calls)).toBe(2);

          // +1m more (2m elapsed): 3rd attempt runs -> backs off to 4m.
          yield* TestClock.adjust("1 minute");
          yield* registry.getProvidersForUsageLimits();
          expect(yield* Ref.get(calls)).toBe(3);

          // +3m (still inside 4m backoff): skipped!
          yield* TestClock.adjust("3 minutes");
          yield* registry.getProvidersForUsageLimits();
          expect(yield* Ref.get(calls)).toBe(3);

          // Explicit manual refresh retries immediately and resets the backoff.
          yield* registry.refreshInstance(stuck.instanceId);
          expect(yield* Ref.get(calls)).toBe(4);
          yield* registry.getProvidersForUsageLimits();
          expect(yield* Ref.get(calls)).toBe(5);
        }),
      );
    }),
);

it.effect("uses lightweight refreshUsageLimits instead of full refresh when supported", () =>
  Effect.gen(function* () {
    const stale = provider("codex", "1970-01-01T00:00:00.000Z");
    const fresh = provider("codex", "1970-01-01T00:11:00.000Z");
    const fullRefreshCalls = yield* Ref.make(0);
    const usageRefreshCalls = yield* Ref.make(0);
    const instance: ProviderInstance = {
      instanceId: stale.instanceId,
      driverKind: stale.driver,
      continuationIdentity: { driverKind: stale.driver, continuationKey: stale.instanceId },
      displayName: undefined,
      enabled: true,
      snapshot: {
        getSnapshot: Effect.succeed(stale),
        refresh: Ref.update(fullRefreshCalls, (n) => n + 1).pipe(Effect.as(fresh)),
        refreshUsageLimits: Ref.update(usageRefreshCalls, (n) => n + 1).pipe(Effect.as(fresh)),
        streamChanges: Stream.empty,
        applyUsageLimits: () => Effect.void,
        resolveMaintenance: () => Effect.die("unused"),
      },
      orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
      textGeneration: {} as ProviderInstance["textGeneration"],
    };
    const instanceRegistryLayer = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      listInstances: Effect.succeed([instance]),
      listUnavailable: Effect.succeed([]),
      getInstance: (id) => Effect.succeed(id === stale.instanceId ? instance : undefined),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
    });
    yield* TestClock.setTime(11 * 60_000);
    yield* Effect.gen(function* () {
      const registry = yield* ProviderRegistry.ProviderRegistry;
      const result = yield* registry.getProvidersForUsageLimits();
      expect(result[0]?.usageLimits?.checkedAt).toBe(fresh.usageLimits?.checkedAt);
      expect(yield* Ref.get(usageRefreshCalls)).toBe(1);
      expect(yield* Ref.get(fullRefreshCalls)).toBe(0);
    }).pipe(
      Effect.provide(
        ProviderRegistry.layer.pipe(
          Layer.provide(instanceRegistryLayer),
          Layer.provide(ModelManifest.layerTest),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-light-usage-" })),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  }),
);

it.effect("a limits check that never ends holds up neither the others nor the next refresh", () =>
  Effect.gen(function* () {
    const at = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(minutes * 60_000));
    const stuck = { ...provider("stuck"), driver: ProviderDriverKind.make("antigravity") };
    const healthy = provider("codex");
    const attempts = yield* Ref.make(0);
    const thaw = yield* Deferred.make<void>();
    const checkedAt = (rows: ReadonlyArray<ServerProvider>, id: string) =>
      rows.find((row) => row.instanceId === id)?.usageLimits?.checkedAt;
    const instance = (row: ServerProvider, refreshUsageLimits: Effect.Effect<ServerProvider>) =>
      ({
        instanceId: row.instanceId,
        driverKind: row.driver,
        continuationIdentity: { driverKind: row.driver, continuationKey: row.instanceId },
        displayName: undefined,
        enabled: true,
        snapshot: {
          getSnapshot: Effect.succeed(row),
          refresh: Effect.succeed(row),
          refreshUsageLimits,
          // The refresh button asks for this one first.
          ...(row === stuck
            ? { refreshUsage: Deferred.await(thaw).pipe(Effect.uninterruptible) }
            : {}),
          streamChanges: Stream.empty,
          applyUsageLimits: () => Effect.void,
          resolveMaintenance: () => Effect.die("unused"),
        },
        orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
        textGeneration: {} as ProviderInstance["textGeneration"],
      }) satisfies ProviderInstance;
    const instances: ProviderInstance[] = [
      instance(
        stuck,
        // The first check ignores being stopped, as one waiting on a frozen process does.
        Ref.updateAndGet(attempts, (count) => count + 1).pipe(
          Effect.flatMap((count) =>
            count === 1
              ? Deferred.await(thaw).pipe(Effect.as(stuck), Effect.uninterruptible)
              : Effect.succeed({ ...stuck, usageLimits: provider("stuck", at(20)).usageLimits! }),
          ),
        ),
      ),
      instance(healthy, Effect.succeed(provider("codex", at(11)))),
    ];
    yield* TestClock.setTime(11 * 60_000);
    yield* Effect.gen(function* () {
      const registry = yield* ProviderRegistry.ProviderRegistry;
      const refresh = registry.refresh(undefined, { limitsOnly: true });
      const first = yield* registry
        .refresh(undefined, { limitsOnly: true, freshUsage: true })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("3 minutes");
      yield* TestClock.adjust("3 minutes");
      const rows = yield* Fiber.join(first);
      expect(checkedAt(rows, "codex")).toBe(at(11));
      expect(checkedAt(rows, "stuck")).toBe(at(0));
      expect(checkedAt(yield* refresh, "stuck")).toBe(at(20));
      expect(yield* Ref.get(attempts)).toBe(2);
    }).pipe(
      Effect.ensuring(Deferred.succeed(thaw, undefined)),
      Effect.provide(
        ProviderRegistry.layer.pipe(
          Layer.provide(
            Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
              listInstances: Effect.succeed(instances),
              listUnavailable: Effect.succeed([]),
              getInstance: (id) =>
                Effect.succeed(instances.find((candidate) => candidate.instanceId === id)),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
            }),
          ),
          Layer.provide(ModelManifest.layerTest),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-stuck-usage-" })),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  }),
);

it.effect("the limits of one maker's plan say nothing about another maker's refused key", () =>
  Effect.gen(function* () {
    const at = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(minutes * 60_000));
    const instanceId = ProviderInstanceId.make("opencode");
    const model = (slug: string) => ({ slug, name: slug, isCustom: false, capabilities: null });
    const opencode = (minutes: number, limits: Partial<ServerProvider["usageLimits"]>) => ({
      ...provider("opencode", at(minutes)),
      driver: ProviderDriverKind.make("opencode"),
      models: [model("opencode-go/glm-5.4"), model("openai/gpt-6-sol")],
      usageLimits: { checkedAt: at(minutes), windows: [], ...limits },
    });
    const goPlan = {
      windows: [
        {
          id: "go_weekly",
          kind: "weekly",
          label: "Go · Weekly",
          usedPercent: 20,
          resetsAt: "1970-01-08T00:00:00.000Z",
        } as const,
      ],
    };
    const live = yield* Ref.make<ServerProvider>(opencode(0, goPlan));
    yield* withRegistry(
      [{ provider: yield* Ref.get(live), refresh: Ref.get(live) }],
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const afterReading = (next: ServerProvider) =>
          Ref.set(live, next).pipe(
            Effect.andThen(registry.refreshInstance(instanceId)),
            Effect.map((rows) => rows[0]?.recentFailure),
          );
        const refused = (minutes: number, slug: string) =>
          ({
            kind: "authentication_error",
            keyRefused: true,
            message: "API key refused. Replace it.",
            occurredAt: at(minutes),
            resetAt: at(minutes + 60),
            onlyModels: [slug],
          }) as const;
        const empty = (minutes: number, slug: string) =>
          ({
            kind: "billing_error",
            outOfCredit: true,
            message: "Payment required.",
            occurredAt: at(minutes),
            onlyModels: [slug],
          }) as const;

        // Go answers, also when it cannot: OpenAI's key stays refused, until its next try.
        const openAi = refused(1, "openai/gpt-6-sol");
        yield* registry.setProviderRecentFailure({ instanceId, failure: openAi });
        expect(yield* afterReading(opencode(2, goPlan))).toEqual(openAi);
        expect(
          yield* afterReading(opencode(3, { unavailable: { reason: "probeFailed" } })),
        ).toEqual(openAi);
        const openAiEmpty = empty(4, "openai/gpt-6-sol");
        yield* registry.setProviderRecentFailure({ instanceId, failure: openAiEmpty });
        expect(yield* afterReading(opencode(5, goPlan))).toEqual(openAiEmpty);
        yield* registry.setProviderRecentFailure({ instanceId, failure: null });

        // Its own plan answers for its own models.
        yield* registry.setProviderRecentFailure({
          instanceId,
          failure: refused(6, "opencode-go/glm-5.4"),
        });
        expect(yield* afterReading(opencode(7, goPlan))).toBeUndefined();
        yield* registry.setProviderRecentFailure({
          instanceId,
          failure: empty(8, "opencode-go/glm-5.4"),
        });
        expect(yield* afterReading(opencode(9, goPlan))).toBeUndefined();
      }),
    );
  }),
);

it.effect("a stuck status check releases the account and its waiters for a fresh check", () =>
  Effect.gen(function* () {
    const account = provider("codex");
    const thaw = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const returned = yield* Deferred.make<void>();
    let attempts = 0;
    const refresh = Effect.gen(function* () {
      if (++attempts > 1) return { ...account, version: "2.0.0" };
      yield* Deferred.succeed(started, undefined);
      yield* Deferred.await(thaw).pipe(Effect.uninterruptible);
      yield* Deferred.succeed(returned, undefined);
      return { ...account, version: "1.0.0" };
    });
    yield* withRegistry(
      [{ provider: account, refresh }],
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const check = registry.refreshInstance(account.instanceId);
        const first = yield* check.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const second = yield* check.pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("3 minutes");
        expect(first.pollUnsafe()).toBeDefined();
        expect(second.pollUnsafe()).toBeDefined();
        expect(attempts).toBe(1);
        expect((yield* check)[0]?.version).toBe("2.0.0");
        yield* Deferred.succeed(thaw, undefined);
        yield* Deferred.await(returned);
        expect((yield* registry.getProviders)[0]?.version).toBe("2.0.0");
      }).pipe(Effect.ensuring(Deferred.succeed(thaw, undefined))),
    );
  }),
);

it.effect(
  "a status check that never ends does not hold up every later refresh of all accounts",
  () =>
    Effect.gen(function* () {
      const thaw = yield* Deferred.make<void>();
      const checks = yield* Ref.make(0);
      const healthy = provider("codex");
      const stuck = provider("stuck");
      yield* withRegistry(
        [
          {
            provider: stuck,
            refresh: Deferred.await(thaw).pipe(Effect.as(stuck), Effect.uninterruptible),
          },
          {
            provider: healthy,
            refresh: Ref.updateAndGet(checks, (count) => count + 1).pipe(
              Effect.map((count) => ({ ...healthy, version: `${count}` })),
            ),
          },
        ],
        Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const refreshAll = Effect.gen(function* () {
            const pass = yield* registry
              .refresh()
              .pipe(Effect.forkChild({ startImmediately: true }));
            yield* TestClock.adjust("3 minutes");
            return (yield* Fiber.join(pass)).find(({ instanceId }) => instanceId === "codex")
              ?.version;
          });
          expect(yield* refreshAll).toBe("1");
          expect(yield* refreshAll).toBe("2");
        }).pipe(Effect.ensuring(Deferred.succeed(thaw, undefined))),
      );
    }),
);
