import { EnvironmentId, WS_METHODS, type ServerConfig } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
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
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createDeviceEnvironmentAtoms } from "./device.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("device-environment"),
  label: "Device environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

it.effect("runs an open device's actions while another device still starts", () =>
  Effect.gen(function* () {
    const sent: string[] = [];
    const started = yield* Deferred.make<void>();
    const note = (name: string) => (input: { readonly deviceId: string }) =>
      Effect.sync(() => void sent.push(`${name} ${input.deviceId}`));
    const client = {
      [WS_METHODS.deviceOpen]: (input: { readonly deviceId: string }) =>
        Effect.andThen(note("open")(input), Deferred.await(started)),
      [WS_METHODS.deviceAction]: note("action"),
      [WS_METHODS.deviceClose]: note("close"),
    } as unknown as WsRpcProtocolClient;
    const session: RpcSession = {
      client,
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
    const atoms = createDeviceEnvironmentAtoms(
      Atom.runtime(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
          run: (_environmentId, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
    );
    const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
      Effect.sync(() => registry.dispose()),
    );
    const input = (deviceId: string) =>
      ({ environmentId: TARGET.environmentId, input: { hostId: "local", deviceId } }) as never;
    const opening = atoms.open.run(registry, input("tablet"));
    const closing = atoms.close.run(registry, input("tablet"));
    const action = atoms.action.run(registry, input("phone"));
    // Answered while the tablet still starts. The tablet's own commands wait their turn.
    yield* Effect.promise(() => action);
    expect(sent).toEqual(["open tablet", "action phone"]);
    yield* Deferred.succeed(started, undefined);
    yield* Effect.promise(() => Promise.all([opening, closing]));
    expect(sent).toEqual(["open tablet", "action phone", "close tablet"]);
  }),
);
