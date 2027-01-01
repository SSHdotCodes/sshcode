import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  EnvironmentId,
  ProviderInstanceId,
  WS_METHODS,
  type AuthSessionState,
  type ServerConfig,
  type StorageCleanupInput,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
import { vi } from "vite-plus/test";
import { createServerEnvironmentAtoms } from "./server.ts";

const signedIn = Atom.make(
  AsyncResult.success({
    authenticated: true,
    scopes: [AuthOrchestrationReadScope, AuthSettingsWriteScope],
  } as unknown as AuthSessionState),
);
vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: () => signedIn }),
}));

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("provider-update-environment"),
  label: "Provider update environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const connect = Effect.fnUntraced(function* (client: object) {
  const session: RpcSession = {
    client: client as WsRpcProtocolClient,
    initialConfig: Effect.succeed({} as ServerConfig),
    subscribeServerConfig: () => Stream.never,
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
  const atoms = createServerEnvironmentAtoms(
    Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
          run: (_environmentId, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        Layer.succeed(
          Persistence.EnvironmentCacheStore,
          {} as Persistence.EnvironmentCacheStore["Service"],
        ),
      ),
    ),
    { initialConfigValueAtom: () => Atom.make(null) },
  );
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  return { atoms, registry };
});

it.effect("saves a setting while an agent program is still being installed", () =>
  Effect.gen(function* () {
    const sent: string[] = [];
    const installed = yield* Deferred.make<void>();
    const { atoms, registry } = yield* connect({
      [WS_METHODS.serverUpdateProvider]: ({ instanceId }: { readonly instanceId: string }) =>
        Effect.suspend(() => {
          sent.push(`install ${instanceId}`);
          return Deferred.await(installed);
        }),
      [WS_METHODS.serverUpdateSettings]: () => Effect.sync(() => void sent.push("setting")),
    });
    const { environmentId } = TARGET;
    const update = (instanceId: string) =>
      atoms.updateProvider.run(registry, {
        environmentId,
        input: { provider: instanceId, instanceId } as never,
      });
    const updates = [update("codex"), update("claude")];
    const setting = atoms.updateSettings.run(registry, { environmentId, input: { patch: {} } });
    // Answered while the first install still runs. Programs still install one after another.
    yield* Effect.promise(() => setting);
    expect(sent).toEqual(["install codex", "setting"]);
    yield* Deferred.succeed(installed, undefined);
    yield* Effect.promise(() => Promise.all(updates));
    expect(sent).toEqual(["install codex", "setting", "install claude"]);
  }),
);

it.effect("a pending storage review cannot answer Delete now or a different worktree removal", () =>
  Effect.gen(function* () {
    const sent: string[] = [];
    const answered = yield* Deferred.make<void>();
    const { atoms, registry } = yield* connect({
      [WS_METHODS.serverRunStorageCleanup]: ({ action, path }: StorageCleanupInput) =>
        Effect.suspend(() => {
          const message = path ?? action ?? "delete";
          sent.push(message);
          return Deferred.await(answered).pipe(Effect.as({ maintenance: { message } }));
        }),
    });
    const cleanup = (input: StorageCleanupInput) =>
      atoms.runStorageCleanup.run(registry, { environmentId: TARGET.environmentId, input });
    const remove = (path: string) =>
      cleanup({ action: "remove-worktree", previewId: "review", path });
    const requests = [
      cleanup({ action: "preview" }),
      cleanup({}),
      remove("/one"),
      remove("/two"),
      remove("/two"),
    ];
    yield* Deferred.succeed(answered, undefined);
    const replies = yield* Effect.promise(() => Promise.all(requests));
    expect(
      replies.map((reply) => reply._tag === "Success" && reply.value.maintenance?.message),
    ).toEqual(["preview", "delete", "/one", "/two", "/two"]);
    expect(sent).toHaveLength(4);
  }),
);

it.effect("checks the programs too while only their limits are being read", () =>
  Effect.gen(function* () {
    const sent: unknown[] = [];
    const answered = yield* Deferred.make<void>();
    const { atoms, registry } = yield* connect({
      [WS_METHODS.serverRefreshProviders]: (input: unknown) =>
        Effect.suspend(() => {
          sent.push(input);
          return Deferred.await(answered);
        }),
    });
    const { environmentId } = TARGET;
    const refreshes = [{ limitsOnly: true }, {}, {}].map((input) =>
      atoms.refreshProviders.run(registry, { environmentId, input }),
    );
    yield* Deferred.succeed(answered, undefined);
    yield* Effect.promise(() => Promise.all(refreshes));
    expect(sent).toEqual([{ limitsOnly: true }, {}]);
  }),
);

it.effect("starts a second program's setup while the first start is still unanswered", () =>
  Effect.gen(function* () {
    const sent: string[] = [];
    const answered = yield* Deferred.make<void>();
    const { atoms, registry } = yield* connect({
      [WS_METHODS.providerInstallStart]: ({ instanceId }: { readonly instanceId: string }) =>
        Effect.suspend(() => {
          sent.push(instanceId);
          return Deferred.await(answered);
        }),
    });
    const start = (instanceId: string) =>
      atoms.startProviderInstall.run(registry, {
        environmentId: TARGET.environmentId,
        input: { instanceId: ProviderInstanceId.make(instanceId) },
      });
    // A double click still starts one setup.
    const starts = [start("codex"), start("codex"), start("antigravity")];
    yield* Deferred.succeed(answered, undefined);
    yield* Effect.promise(() => Promise.all(starts));
    expect(sent).toEqual(["codex", "antigravity"]);
  }),
);
