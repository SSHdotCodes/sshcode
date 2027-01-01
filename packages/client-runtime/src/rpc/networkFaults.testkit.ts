import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Random from "effect/Random";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Socket from "effect/socket/Socket";

import { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import { requestGuarded, RpcPermissionGuard } from "./client.ts";
import { layerRemoteHttpClient } from "./http.ts";
import { sendWithSocketRecovery } from "./pendingSend.ts";
import * as RpcSession from "./session.ts";
import { makeEnvironmentServerConfigState } from "../state/server.ts";
import { makeEnvironmentShellState, ShellSnapshotLoader } from "../state/shell.ts";
import { ThreadSnapshotLoader } from "../state/threadSnapshotHttp.ts";
import { makeEnvironmentThreadState } from "../state/threads.ts";
import { BearerConnectionProfile } from "../connection/catalog.ts";
import { Connectivity } from "../connection/connectivity.ts";
import * as Driver from "../connection/driver.ts";
import { BearerConnectionTarget, type NetworkStatus } from "../connection/model.ts";
import { makeNetworkTiming, NetworkTiming } from "../connection/networkTiming.ts";
import { ConnectionResolver } from "../connection/resolver.ts";
import { routeHttpBaseUrl } from "../connection/routes.ts";
import * as Supervisor from "../connection/supervisor.ts";
import { ConnectionTimings, type ConnectionTimingsShape } from "../connection/timings.ts";
import { ConnectionWakeups, type ConnectionWakeup } from "../connection/wakeups.ts";

export const computer = {
  environmentId: EnvironmentId.make("network-test"),
  label: "Test computer",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.0-test",
  capabilities: { connectionProbe: true, repositoryIdentity: true, usageLimitSources: true },
} as const;

function address(connectionId: string, environmentId: EnvironmentId) {
  const target = new BearerConnectionTarget({ label: computer.label, environmentId, connectionId });
  return {
    target,
    profile: Option.some(
      new BearerConnectionProfile({
        label: computer.label,
        environmentId,
        connectionId,
        httpBaseUrl: `https://${connectionId}.test`,
        wsBaseUrl: `wss://${connectionId}.test`,
      }),
    ),
  };
}

type Fault = "good" | "close" | "silent" | "no upload" | "no download" | "no greeting" | "delay";
type Adapt = (socket: Socket.WebSocketLike) => Socket.WebSocketLike;

/**
 * Local frame proxy. A stranded TCP connection never starts skipping bytes and
 * delivering later ones. Repair restores new dials only. Delay preserves order.
 */
export const makeNetworkClient = Effect.fnUntraced(function* (options: {
  readonly connect: () => Socket.WebSocketLike;
  readonly timings: ConnectionTimingsShape;
  readonly adapt?: Adapt;
  readonly twoRoutes?: boolean;
  readonly random: () => number;
  readonly environmentId?: EnvironmentId;
  readonly signals?: {
    readonly layer: Layer.Layer<Connectivity | ConnectionWakeups>;
    readonly setNetwork: (status: NetworkStatus) => void;
    readonly resume: (elapsed: number) => void;
    readonly changeRoute: () => void;
  };
}) {
  const { signals, environmentId = computer.environmentId } = options;
  const clock = yield* Clock.Clock;
  let skipped = 0;
  const now = () => clock.currentTimeMillisUnsafe() + skipped;
  const wallNanos = () => clock.currentTimeNanosUnsafe() + BigInt(skipped) * 1_000_000n;
  const nanos = () => clock.monotonicTimeNanosUnsafe() + BigInt(skipped) * 1_000_000n;
  const clientClock: Clock.Clock = {
    ...clock,
    currentTimeNanos: Effect.sync(wallNanos),
    currentTimeNanosUnsafe: wallNanos,
    currentTimeMillis: Effect.sync(now),
    currentTimeMillisUnsafe: now,
    monotonicTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
  };
  const network = yield* SubscriptionRef.make<NetworkStatus>("online");
  const wakes = yield* PubSub.unbounded<ConnectionWakeup>();
  const faults = new Map<string, Fault>();
  const links = new Set<{ host: string; fault: Fault; close: () => void }>();
  const dials: string[] = [];
  const delayed: Array<{ at: number; run: () => void }> = [];
  const flush = () => {
    while (delayed.length && delayed[0]!.at <= now()) delayed.shift()!.run();
  };
  const faultAt = (host: string) => faults.get(host) ?? "good";
  const ctor: Socket.WebSocketConstructor["Service"] = (url) => {
    const host = new URL(url).hostname;
    dials.push(host);
    const upstream = options.connect();
    const link = { host, fault: faultAt(host), close: () => upstream.close() };
    links.add(link);
    const listeners = new Map<string, Set<(event: Socket.WebSocketEvent) => void>>();
    let open = false;
    let closed = false;
    const lastDelivery = { send: 0, receive: 0 };
    const relay = (direction: keyof typeof lastDelivery, run: () => void) => {
      if (closed) return;
      const at = Math.max(lastDelivery[direction], now() + (link.fault === "delay" ? 3000 : 0));
      lastDelivery[direction] = at;
      if (at <= now()) return run();
      delayed.push({
        at,
        run: () => {
          if (!closed) run();
        },
      });
      delayed.sort((a, b) => a.at - b.at);
    };
    const emit = (type: string, event: Socket.WebSocketEvent) => {
      for (const listener of Array.from(listeners.get(type) ?? [])) listener(event);
    };
    for (const type of ["open", "message", "close", "error"] as const) {
      upstream.addEventListener(type, (event) => {
        if (
          link.fault === "silent" ||
          (type !== "open" && (link.fault === "no download" || link.fault === "no greeting"))
        )
          return;
        if (type === "open" && link.fault === "close") return upstream.close();
        relay("receive", () => {
          if (type === "open") open = true;
          if (type === "close") {
            closed = true;
            links.delete(link);
          }
          emit(type, event);
        });
      });
    }
    const socket: Socket.WebSocketLike = {
      get readyState() {
        return closed ? 3 : open ? 1 : 0;
      },
      addEventListener(type, listener, opts) {
        const entries = listeners.get(type) ?? new Set();
        listeners.set(type, entries);
        if (opts?.once) {
          const once = (event: Socket.WebSocketEvent) => {
            entries.delete(once);
            listener(event);
          };
          entries.add(once);
        } else entries.add(listener);
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener);
      },
      send(data) {
        if (link.fault === "silent" || link.fault === "no upload") return;
        relay("send", () => {
          if (upstream.readyState === 1) upstream.send(data);
        });
      },
      close() {
        closed = true;
        links.delete(link);
        upstream.close();
      },
    };
    return options.adapt?.(socket) ?? socket;
  };
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const link of links) link.close();
    }),
  );
  const settings = { usageLimitSources: true };
  const platform = Layer.mergeAll(
    Layer.succeed(Clock.Clock, clientClock),
    Layer.succeed(Random.Random, { nextDoubleUnsafe: options.random, nextIntUnsafe: () => 0 }),
    Layer.succeed(ConnectionTimings, options.timings),
    Layer.succeed(NetworkTiming, makeNetworkTiming()),
    Layer.succeed(Socket.WebSocketConstructor, ctor),
    signals?.layer ??
      Layer.merge(
        Layer.succeed(ConnectionWakeups, { changes: Stream.fromPubSub(wakes) }),
        Layer.succeed(Connectivity, {
          status: SubscriptionRef.get(network),
          changes: SubscriptionRef.changes(network),
        }),
      ),
    Layer.succeed(ConnectionResolver, {
      prepare: (entry) => {
        const httpBaseUrl = routeHttpBaseUrl(entry)!;
        return Effect.succeed({
          label: computer.label,
          environmentId,
          target: entry.target,
          httpBaseUrl,
          socketUrl: httpBaseUrl.replace("https:", "wss:") + "/ws",
          httpAuthorization: null,
        });
      },
      prepareForUpdate: () => Effect.die("unexpected update"),
    }),
    Layer.mock(RemoteEnvironmentAuthorization)({}),
    layerRemoteHttpClient(async (input) => {
      const host = new URL(typeof input === "object" && "url" in input ? input.url : String(input))
        .hostname;
      return faultAt(host) === "good"
        ? Response.json({ ...computer, environmentId })
        : new Response(null, { status: 503 });
    }),
    Layer.succeed(EnvironmentCacheStore, {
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
    }),
    Layer.succeed(ShellSnapshotLoader.ShellSnapshotLoader, {
      load: () => Effect.succeedNone,
      resumeCachedSnapshot: true,
    }),
    Layer.succeed(ThreadSnapshotLoader, { load: () => Effect.succeed({ _tag: "unavailable" }) }),
    Layer.succeed(RpcPermissionGuard, { authorize: () => Effect.void }),
  );
  const services = yield* Layer.build(
    Driver.layer.pipe(Layer.provide(RpcSession.layer(settings)), Layer.provideMerge(platform)),
  );
  const supervisor = yield* Supervisor.make(
    {
      ...address("direct", environmentId),
      enabled: true,
      alternateRoutes: options.twoRoutes ? [address("alternate", environmentId)] : [],
    },
    { initiallyDesired: true },
  ).pipe(Effect.provide(services));
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(Supervisor.EnvironmentSupervisor, supervisor),
      Effect.provide(services),
    );
  const shell = yield* provide(makeEnvironmentShellState());
  const config = yield* provide(makeEnvironmentServerConfigState(settings));
  const wake = (reason: ConnectionWakeup) => PubSub.publish(wakes, reason);
  return {
    dials,
    flush,
    shell,
    config,
    supervisor,
    silence: Effect.gen(function* () {
      const current = Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.session));
      return current?.receivedAt ? Number(nanos() - (yield* current.receivedAt)) / 1e6 : 0;
    }),
    changeRoute: signals ? Effect.sync(signals.changeRoute) : wake("network-changed"),
    foreground: signals ? Effect.sync(() => signals.resume(0)) : wake("application-active"),
    setNetwork: (status: NetworkStatus) =>
      signals
        ? Effect.sync(() => signals.setNetwork(status))
        : SubscriptionRef.set(network, status),
    resume(ms: number) {
      skipped += ms;
      flush();
      return signals ? Effect.sync(() => signals.resume(ms)) : wake("application-active-reconnect");
    },
    fault(fault: Fault, host?: string) {
      for (const name of host ? [host] : ["direct.test", "alternate.test"]) faults.set(name, fault);
      for (const link of links) {
        if (host && link.host !== host) continue;
        if (fault === "close") link.close();
        if (link.fault === "good" || link.fault === "delay") link.fault = fault;
      }
    },
    open: (id: ThreadId) => provide(makeEnvironmentThreadState(id)),
    send: (command: OrchestrationV2Command) =>
      provide(
        sendWithSocketRecovery(
          requestGuarded(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, command),
        ),
      ),
  };
});
