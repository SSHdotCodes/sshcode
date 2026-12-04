import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  WS_METHODS,
  type AgentTokenCost,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerSettings,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createServerEnvironmentAtoms } from "./server.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("token-cost-environment"),
  label: "Token cost environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const CONFIG = {
  settings: DEFAULT_SERVER_SETTINGS,
  providers: [],
  environment: { serverVersion: "0.0.1", capabilities: {} },
} as unknown as ServerConfig;

const fixedBytesFor = (settings: ServerSettings): number => {
  let bytes = settings.agentBehavior?.subagents === "none" ? 2_000 : 8_000;
  if (settings.agentToolPolicy?.enabled === false) bytes -= 1_000;
  if (!settings.enableAgentBrowserAccess) bytes -= 500;
  if (settings.enableDeviceSupport && settings.enableAgentDeviceAccess) bytes += 600;
  return bytes;
};

const makeHarness = Effect.fn("ServerAgentTokenCostTest.makeHarness")(function* () {
  const events = yield* Queue.unbounded<ServerConfigStreamEvent>();
  let settings = DEFAULT_SERVER_SETTINGS;
  let requests = 0;
  const client = {
    [WS_METHODS.subscribeServerConfig]: () =>
      Stream.concat(
        Stream.make({ version: 1 as const, type: "snapshot" as const, config: CONFIG }),
        Stream.fromQueue(events),
      ),
    [WS_METHODS.serverGetAgentTokenCost]: () =>
      Effect.sync((): AgentTokenCost => {
        requests += 1;
        const fixedTextBytes = fixedBytesFor(settings);
        return {
          readAt: "2026-11-29T12:00:00Z",
          harnesses: [
            {
              harness: "claudeCode",
              low: { fixedTextBytes: Math.round(fixedTextBytes / 4), toolsLoadOnLookup: true },
              default: { fixedTextBytes, toolsLoadOnLookup: true },
              high: { fixedTextBytes: fixedTextBytes + 400, toolsLoadOnLookup: true },
              turns: 10,
              typicalRequestTokens: 200_000,
            },
          ],
        };
      }),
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
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  const updateSettings = Effect.fn("ServerAgentTokenCostTest.updateSettings")(function* (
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
  const updateProviderVersion = Effect.fn("ServerAgentTokenCostTest.updateProviderVersion")(
    function* (version: string) {
      const providers = [
        { driver: "opencode", instanceId: "opencode", enabled: true, version },
      ] as unknown as ServerConfig["providers"];
      yield* Queue.offer(events, {
        version: 1,
        type: "providerStatuses",
        payload: { providers },
      });
      yield* AtomRegistry.toStream(
        registry,
        atoms.configProjection({ environmentId: TARGET.environmentId, input: {} }),
      ).pipe(
        Stream.filter(
          (current) =>
            AsyncResult.isSuccess(current) &&
            current.value.latestEvent.type === "providerStatuses" &&
            current.value.config.providers[0]?.version === version,
        ),
        Stream.runHead,
      );
    },
  );
  return {
    registry,
    atoms,
    requests: () => requests,
    updateSettings,
    updateProviderVersion,
    tokenCost: () => atoms.agentTokenCost({ environmentId: TARGET.environmentId, input: {} }),
  };
});

function waitForDefaultBytes<E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<AgentTokenCost, E>>,
  bytes: number,
) {
  return AtomRegistry.toStream(registry, atom).pipe(
    Stream.filterMap((result) =>
      AsyncResult.isSuccess(result) &&
      !result.waiting &&
      result.value.harnesses[0]?.default.fixedTextBytes === bytes
        ? Result.succeed(result.value)
        : Result.failVoid,
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

it.effect(
  "refreshes agentTokenCost when agent behavior, tool, browser, or device settings save",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const query = harness.tokenCost();
        const unmount = harness.registry.mount(query);
        yield* waitForDefaultBytes(harness.registry, query, 8_000);
        expect(harness.requests()).toBe(1);

        // Subagents slider change refreshes while mounted.
        yield* harness.updateSettings({
          ...DEFAULT_SERVER_SETTINGS,
          agentBehavior: { ...DEFAULT_SERVER_SETTINGS.agentBehavior, subagents: "none" },
        });
        yield* waitForDefaultBytes(harness.registry, query, 2_000);
        expect(harness.requests()).toBe(2);

        // Unrelated settings (theme, tokens level) do not trigger a refetch.
        yield* harness.updateSettings({
          ...DEFAULT_SERVER_SETTINGS,
          agentBehavior: {
            ...DEFAULT_SERVER_SETTINGS.agentBehavior,
            subagents: "none",
            tokens: "low",
          },
          defaultTheme: "custom-theme",
        });
        expect(harness.requests()).toBe(2);

        // Tool policy, browser, and device settings changed while unmounted refresh on next read.
        unmount();
        yield* harness.updateSettings({
          ...DEFAULT_SERVER_SETTINGS,
          agentBehavior: { ...DEFAULT_SERVER_SETTINGS.agentBehavior, subagents: "none" },
          agentToolPolicy: { ...DEFAULT_SERVER_SETTINGS.agentToolPolicy, enabled: false },
          enableAgentBrowserAccess: false,
          enableDeviceSupport: true,
          enableAgentDeviceAccess: true,
        });
        expect(harness.requests()).toBe(2);

        const remount = harness.registry.mount(query);
        yield* waitForDefaultBytes(harness.registry, query, 1_100);
        expect(harness.requests()).toBe(3);
        remount();
      }),
    ),
);

it.effect("refreshes agentTokenCost when only a provider's installed version changes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const query = harness.tokenCost();
      const unmount = harness.registry.mount(query);
      yield* harness.updateProviderVersion("1.9.0");
      yield* waitForDefaultBytes(harness.registry, query, 8_000);
      const before = harness.requests();

      // OpenCode 1 → 2 sends a different tool list: the same instance, a new version.
      yield* harness.updateProviderVersion("2.0.0");
      yield* AtomRegistry.toStream(harness.registry, query).pipe(
        Stream.filter(() => harness.requests() > before),
        Stream.runHead,
      );
      expect(harness.requests()).toBe(before + 1);
      unmount();
    }),
  ),
);
