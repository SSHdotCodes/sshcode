import { EnvironmentId, ThreadId, WS_METHODS, type PreviewEvent } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { createPreviewEnvironmentAtoms } from "./preview.ts";

const environmentId = EnvironmentId.make("computer");
const threadId = ThreadId.make("thread");
const closed = (tabId: string, revision: number): PreviewEvent => ({
  type: "closed",
  threadId,
  tabId,
  createdAt: "2026-01-01T00:00:00.000Z",
  serverEpoch: "epoch",
  revision,
});

it.effect("hands on every tab event of one message", () =>
  Effect.gen(function* () {
    // Closing a chat's tabs publishes all of these at once, and they travel in one message.
    const sent = [closed("one", 1), closed("two", 2), closed("three", 3)];
    const watched = yield* Deferred.make<void>();
    const client = {
      [WS_METHODS.subscribePreviewEvents]: () =>
        Stream.fromIterable(sent).pipe(Stream.concat(Stream.never), (events) =>
          Stream.unwrap(Deferred.await(watched).pipe(Effect.as(events))),
        ),
    } as unknown as WsRpcProtocolClient;
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "Computer",
        httpBaseUrl: "http://127.0.0.1:1",
        wsBaseUrl: "ws://127.0.0.1:1",
      }),
      state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
      session: yield* SubscriptionRef.make(Option.some({ client } as RpcSession.RpcSession)),
      prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    });
    const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
      followStream: (_environmentId: EnvironmentId, source: Stream.Stream<unknown>) =>
        source.pipe(Stream.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor)),
    } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
    const preview = createPreviewEnvironmentAtoms(
      Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry)),
    );
    const last = yield* Deferred.make<void>();
    const seen: Array<string> = [];
    const registry = AtomRegistry.make();
    const unsubscribe = registry.subscribe(
      preview.events({ environmentId, input: {} }),
      (result) => {
        if (!AsyncResult.isSuccess(result) || result.value.type !== "closed") return;
        seen.push(result.value.tabId);
        if (result.value.tabId === "three") Deferred.doneUnsafe(last, Exit.void);
      },
      { immediate: true },
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        unsubscribe();
        registry.dispose();
      }),
    );
    yield* Deferred.succeed(watched, undefined);
    yield* Deferred.await(last);
    expect(seen).toEqual(["one", "two", "three"]);
  }),
);
