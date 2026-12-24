import { EnvironmentId, WS_METHODS, type ServerConfig } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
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
import { createServerEnvironmentAtoms } from "./server.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("scheduled-tasks-environment"),
  label: "Scheduled tasks environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

/** A server whose task runs because of its schedule or another device, never this client. */
const makeHarness = Effect.fn("ServerScheduledTasksTest.makeHarness")(function* () {
  const tasks = yield* SubscriptionRef.make<{ readonly tasks: ReadonlyArray<object> }>({
    tasks: [{ id: "task", runCount: 0 }],
  });
  let runs: ReadonlyArray<{ readonly id: string; readonly runStatus: string | null }> = [];
  const client = {
    [WS_METHODS.scheduledTasksSubscribe]: () => SubscriptionRef.changes(tasks),
    [WS_METHODS.scheduledTasksListRuns]: () => Effect.sync(() => ({ runs, nextCursor: null })),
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
  const runtime = Atom.runtime(
    Layer.merge(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        followStream: (_environmentId, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      Layer.succeed(
        Persistence.EnvironmentCacheStore,
        {} as Persistence.EnvironmentCacheStore["Service"],
      ),
    ),
  );
  const atoms = createServerEnvironmentAtoms(runtime, {
    initialConfigValueAtom: () => Atom.make(null),
  });
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  const history = atoms.scheduledTaskRuns({
    environmentId: TARGET.environmentId,
    input: { id: "task" as never },
  });
  registry.mount(history);
  return {
    /** The open history once it lists exactly these outcomes. */
    shows: (outcomes: ReadonlyArray<string | null>) =>
      AtomRegistry.toStream(registry, history).pipe(
        Stream.filter(
          (result) =>
            AsyncResult.isSuccess(result) &&
            JSON.stringify(result.value.runs.map((run) => run.runStatus)) ===
              JSON.stringify(outcomes),
        ),
        Stream.runHead,
        Effect.map(Option.isSome),
      ),
    dispatch: Effect.suspend(() => {
      runs = [{ id: "run", runStatus: null }];
      return SubscriptionRef.set(tasks, { tasks: [{ id: "task", runCount: 1 }] });
    }),
  };
});

it.live("adds a run to an open history as soon as the task is dispatched", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      expect(yield* harness.shows([])).toBe(true);
      yield* harness.dispatch;
      expect(yield* harness.shows([null])).toBe(true);
    }),
  ),
);
