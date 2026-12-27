import { EnvironmentId, WS_METHODS, type ServerConfig } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { CONNECTION_DROPPED_MESSAGE } from "../errors/plainFailure.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { isAtomCommandInterrupted } from "./runtime.ts";
import { createServerEnvironmentAtoms } from "./server.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("server-update-environment"),
  label: "Tower",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const { environmentId } = TARGET;

it.effect("says that the connection dropped while a computer was downloading its update", () =>
  Effect.gen(function* () {
    const downloading = yield* Deferred.make<void>();
    const ended = yield* Deferred.make<never>();
    const session = {
      client: {
        [WS_METHODS.serverUpdateServerWithProgress]: () =>
          Stream.concat(
            Stream.make({ type: "progress", stage: "downloading" }),
            Stream.fromEffect(
              Deferred.succeed(downloading, undefined).pipe(Effect.andThen(Deferred.await(ended))),
            ),
          ),
      } as unknown as WsRpcProtocolClient,
    } as unknown as RpcSession;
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
    const provide = Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const provideStream = Stream.provideService(
      EnvironmentSupervisor.EnvironmentSupervisor,
      supervisor,
    );
    const config = {
      environment: { serverVersion: "1.0.0", capabilities: { serverSelfUpdateProgress: true } },
    } as unknown as ServerConfig;
    const atoms = createServerEnvironmentAtoms(
      Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            run: (_id: unknown, effect: Effect.Effect<unknown>) => provide(effect),
            runStream: (_id: unknown, stream: Stream.Stream<unknown>) => provideStream(stream),
            followStream: () => Stream.never,
            stateChanges: () => SubscriptionRef.changes(supervisor.state),
            retryNow: () => Effect.void,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          Layer.succeed(
            Persistence.EnvironmentCacheStore,
            {} as Persistence.EnvironmentCacheStore["Service"],
          ),
        ),
      ),
      { initialConfigValueAtom: () => Atom.make(config) },
    );
    const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
      Effect.sync(() => registry.dispose()),
    );
    const update = yield* Effect.promise(() =>
      atoms.updateServer.run(registry, { environmentId, input: { targetVersion: "2.0.0" } }),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(downloading);
    // RPC ends every request of a closed socket as interrupted, before its session is replaced.
    yield* Deferred.interrupt(ended);
    yield* SubscriptionRef.set(supervisor.session, Option.none());

    // The computer stops an update whose client went away, so a retry is all that helps.
    expect(isAtomCommandInterrupted(yield* Fiber.join(update))).toBe(false);
    expect(registry.get(atoms.updateStateAtom(environmentId))).toEqual({
      status: "failed",
      stage: "downloading",
      fromVersion: "1.0.0",
      targetVersion: "2.0.0",
      message: CONNECTION_DROPPED_MESSAGE,
    });
  }),
);

it.effect("stops waiting for a computer that is removed while it restarts into its update", () =>
  Effect.gen(function* () {
    const restarting = yield* Deferred.make<void>();
    const session = {
      client: {
        [WS_METHODS.serverUpdateServerWithProgress]: () =>
          Stream.make({
            type: "complete",
            result: { targetVersion: "2.0.0", method: "boot-service", updateId: "update" },
          }),
      } as unknown as WsRpcProtocolClient,
    } as unknown as RpcSession;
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
    const entries = yield* SubscriptionRef.make(new Map([[environmentId, {}]]));
    const config = {
      environment: { serverVersion: "1.0.0", capabilities: { serverSelfUpdateProgress: true } },
    } as unknown as ServerConfig;
    const atoms = createServerEnvironmentAtoms(
      Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            entries,
            run: (_id: unknown, effect: Effect.Effect<unknown>) =>
              Effect.provideService(
                effect,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
            runStream: (_id: unknown, stream: Stream.Stream<unknown>) =>
              Stream.provideService(
                stream,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
            // As the registry does for a computer it no longer has: nothing comes, and no end.
            followStream: () =>
              Stream.fromEffect(Deferred.succeed(restarting, undefined)).pipe(
                Stream.drain,
                Stream.concat(Stream.never),
              ),
            stateChanges: () => SubscriptionRef.changes(supervisor.state),
            retryNow: () => Effect.void,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          Layer.succeed(
            Persistence.EnvironmentCacheStore,
            {} as Persistence.EnvironmentCacheStore["Service"],
          ),
        ),
      ),
      { initialConfigValueAtom: () => Atom.make(config) },
    );
    const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
      Effect.sync(() => registry.dispose()),
    );
    const update = yield* Effect.promise(() =>
      atoms.updateServer.run(registry, { environmentId, input: { targetVersion: "2.0.0" } }),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(restarting);
    yield* SubscriptionRef.set(entries, new Map());

    expect((yield* Fiber.join(update))._tag).toBe("Failure");
    // Nothing old waits for the computer should it be added again.
    expect(registry.get(atoms.updateStateAtom(environmentId))).toEqual({ status: "idle" });
  }),
);
