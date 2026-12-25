// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Real Node server, raw TCP fixtures; the client under test is plain promises.
/**
 * E8 integration: the shared client (`@t3tools/shared/e2e/client`) against the real server
 * socket (`E2eSocket.ts`) over real WebSockets. Negative tests: design-v3 §18 row E8 and A-E8.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeZlib from "node:zlib";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ProviderInstanceId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import {
  makeE2eRpcSocket,
  wireFromWebSocket,
  type E2eRpcSocketOptions,
} from "@t3tools/shared/e2e/client/rpcSocket";
import {
  startE2eClient,
  type E2eClientOptions,
  type E2eOutcome,
  type E2eWireSocket,
} from "@t3tools/shared/e2e/client/socket";
import {
  createClientTrustStore,
  PIN_ITEM_PREFIX,
  type ClientTrustStorage,
} from "@t3tools/shared/e2e/client/trustStore";
import { deriveEnrollmentPsk, parseEnrollmentCode } from "@t3tools/shared/e2e/enrollment";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import type { NoisePrimitives } from "@t3tools/shared/e2e/primitives";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import { RpcClient, RpcSerialization, RpcServer } from "effect/rpc";

import * as OwnerSession from "../auth/OwnerSession.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as Config from "../config.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import { nativeSessionRpcHandlers } from "../ws.ts";
import * as Devices from "./E2eDeviceStore.ts";
import * as Enrollment from "./E2eEnrollment.ts";
import {
  E2E_SOCKET_PATH,
  E2eSwitch,
  HalfOpenTables,
  serveE2eSocket,
  type E2eSessionContext,
} from "./E2eSocket.ts";

const primitives = nodeNoisePrimitives;
const environmentId = EnvironmentId.make("e2e-client-integration");
const enrolledAt = "2026-11-29T00:00:00.000Z";
/** Not loopback, so the owner's build must take the encrypted route (§13.1). */
const macHost = "mac.e2e-client.invalid";

// --- Server: the real socket, one real RPC --------------------------------------------

const group = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      typeof WS_METHODS.nativeSessionsDiscover
    > => tag !== WS_METHODS.nativeSessionsDiscover,
  ),
);
const handlers = nativeSessionRpcHandlers({
  discoverNative: (input) =>
    Effect.succeed({
      // A long query gets a reply well above 1 KiB: record-layer DEFLATE (§5.4).
      sessions: Array.from({ length: (input.query ?? "").length > 100 ? 4 : 1 }, () => ({
        sessionKey: "opaque-selection",
        provider: "codex" as const,
        providerInstanceId: ProviderInstanceId.make("codex"),
        nativeId: "native-id",
        title: `Terminal task ${input.query ?? ""}`,
        cwd: "/fixture/workspace",
        host: "fixture-host",
        lastActiveAt: "2020-01-01T00:00:00Z",
        importedThreadId: null,
        mayBeActive: true,
      })),
      nextCursor: null,
      scanning: false,
    }),
  previewNative: () => Effect.die("unused"),
  openNative: () => Effect.die("unused"),
});
const handlerLayer = group.toLayer({
  [WS_METHODS.nativeSessionsDiscover]: handlers[WS_METHODS.nativeSessionsDiscover],
});

const rpcOver = (scopes: E2eSessionContext["scopes"], socket: Socket.Socket) =>
  Effect.gen(function* () {
    const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
    yield* RpcServer.make(group).pipe(
      Effect.provide(Layer.mergeAll(handlerLayer, RpcAuthorization.layer(scopes))),
      Effect.provideService(RpcServer.Protocol, protocol),
      Effect.forkScoped,
    );
    const outer = yield* HttpServerRequest.HttpServerRequest;
    yield* httpEffect.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        Object.create(outer, {
          upgrade: { get: () => Effect.succeed(socket) },
          headers: { value: {} },
        }) as HttpServerRequest.HttpServerRequest,
      ),
    );
  }).pipe(Effect.provide(RpcSerialization.layerJson), Effect.scoped);

const startServer = Effect.gen(function* () {
  const probe = { pinned: [] as string[], contexts: [] as E2eSessionContext[] };
  const route = HttpRouter.add(
    "GET",
    E2E_SOCKET_PATH,
    serveE2eSocket({
      tables: new HalfOpenTables(),
      peerKind: () => "remote",
      serveRpc: (context, socket) =>
        Effect.suspend(() => {
          probe.contexts.push(context);
          return rpcOver(context.scopes, socket);
        }),
    }),
  );
  const services = yield* Layer.build(
    HttpRouter.serve(route, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.provideMerge(
        Enrollment.layer.pipe(Layer.provideMerge(Devices.layer.pipe(Layer.provide(Secrets.layer)))),
      ),
      Layer.provide(
        Layer.succeed(E2eSwitch, {
          maybeRun: (deviceId) => Effect.sync(() => probe.pinned.push(deviceId)),
        }),
      ),
      Layer.provideMerge(
        NodeHttpServer.layer(() => NodeHttp.createServer(), {
          port: 0,
          host: "127.0.0.1",
          websocket: { perMessageDeflate: true },
        }),
      ),
      Layer.provideMerge(
        Layer.mergeAll(
          Config.layerTest(process.cwd(), { prefix: "t3-e2e-client-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          NodeServices.layer,
          Layer.succeed(Environment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(environmentId),
            getDescriptor: Effect.die("Unexpected descriptor request."),
          }),
        ),
      ),
    ),
  );
  const address = Context.get(services, HttpServer.HttpServer).address;
  if (!("port" in address)) return yield* Effect.die("Expected a TCP address.");
  const store = Context.get(services, Devices.E2eDeviceStore);
  const enrollment = Context.get(services, Enrollment.E2eEnrollment);
  const serverKey = yield* store
    .withIdentity((identity) => identity.publicKey())
    .pipe(Effect.orDie);
  const typedCode = Effect.gen(function* () {
    const reply = yield* enrollment
      .start({ mode: "typed" })
      .pipe(Effect.provideService(OwnerSession.OwnerSession, { source: "control" }), Effect.orDie);
    if (reply.mode !== "typed") return yield* Effect.die("Expected typed enrollment.");
    return reply.typedCode;
  });
  const deviceCount = store.state.pipe(
    Effect.map((state) => (state.status === "locked" ? -1 : state.document.devices.length)),
  );
  return { port: address.port, probe, store, serverKey, typedCode, deviceCount };
});

type Server = Effect.Success<typeof startServer>;

// --- Client fixtures ----------------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const realClock: E2eClientOptions["clock"] = {
  now: () => performance.now(),
  schedule: (delay, run) => {
    const timer = setTimeout(run, delay);
    return () => clearTimeout(timer);
  },
};

const inflateRpc: E2eRpcSocketOptions["inflateRpc"] = (compressed, maxOutputBytes) =>
  new Uint8Array(NodeZlib.inflateRawSync(compressed, { maxOutputLength: maxOutputBytes }));

/** An in-memory trust store whose pin writes can be held, with a shared event log. */
function memoryTrust(log: string[]) {
  const items = new Map<string, string | Uint8Array>();
  let pinGate: Promise<void> | undefined;
  const storage: ClientTrustStorage = {
    keyFormat: "bytes",
    transact: async (_keys, _mode, operation) => {
      const staged = new Map(items);
      const deleted = new Set<string>();
      const result = operation({
        get: (key) => (deleted.has(key) ? undefined : staged.get(key)),
        set: (key, value) => {
          deleted.delete(key);
          staged.set(key, typeof value === "string" ? value : value.slice());
        },
        delete: (key) => {
          deleted.add(key);
          staged.delete(key);
        },
      });
      const pinWrite = [...staged].some(
        ([key, value]) => key.startsWith(PIN_ITEM_PREFIX) && items.get(key) !== value,
      );
      if (pinWrite) {
        log.push("pin-write-started");
        await pinGate;
      }
      items.clear();
      for (const [key, value] of staged) items.set(key, value);
      if (pinWrite) log.push("pin-committed");
      return result;
    },
    announcePinChange: () => {},
    watchPin: () => () => {},
  };
  const trust = createClientTrustStore(storage);
  return {
    trust,
    items,
    holdPinWrites: (gate: Promise<void>) => {
      pinGate = gate;
    },
    snapshot: () => new Map([...items].map(([key, value]) => [key, String(value)])),
  };
}

interface Wire {
  /** URLs the client asked for; the fixture dials the server's loopback port instead (a tunnel). */
  readonly urls: string[];
  /** Every byte the client handed to a socket, in order. */
  readonly sent: Uint8Array[];
  readonly open: (url: string) => E2eWireSocket;
}

/** The physical adapter over Node's WebSocket, as a tunnel would route it, with a byte log. */
function tunnel(
  port: number,
  log: string[],
  options: {
    /** Drop the connection when this attempt's first ciphertext (ready) arrives. */
    readonly loseReadyOnAttempt?: number;
    /** Make reading bufferedAmount throw, so any use fails the test. */
    readonly poisonBufferedAmount?: boolean;
  } = {},
): Wire {
  const urls: string[] = [];
  const sent: Uint8Array[] = [];
  return {
    urls,
    sent,
    open: (url) => {
      urls.push(url);
      const attempt = urls.length;
      const target = new URL(url);
      const ws = new WebSocket(`ws://127.0.0.1:${port}${target.pathname}${target.search}`);
      if (options.poisonBufferedAmount) {
        Object.defineProperty(ws, "bufferedAmount", {
          get: () => {
            throw new Error("bufferedAmount read");
          },
        });
      }
      const wire = wireFromWebSocket(ws);
      let received = 0;
      return {
        listen: (events) =>
          wire.listen({
            ...events,
            message: (data) => {
              received++;
              log.push(`recv:${attempt}:${received}`);
              // Message 2 is the first; the second is the first ciphertext record (`ready`).
              if (options.loseReadyOnAttempt === attempt && received === 2) {
                ws.close();
                return;
              }
              events.message(data);
            },
          }),
        send: (bytes) => {
          sent.push(bytes.slice());
          log.push(`send:${attempt}:${sent.length}`);
          wire.send(bytes);
        },
        close: wire.close,
      };
    },
  };
}

const clientInfo = { surface: "mobile", appVersion: "integration" } as const;

function typedEnrollment(code: string) {
  const secret = parseEnrollmentCode(code);
  if (secret.kind !== "code") throw new Error("Expected a typed code.");
  return {
    secret,
    label: "Integration phone",
    kind: "ios" as const,
    expiresAt: performance.now() + 60_000,
  };
}

function clientOptions(
  server: Server,
  trust: ReturnType<typeof memoryTrust>,
  wire: Wire,
  extra: Partial<E2eClientOptions> = {},
): E2eClientOptions & Pick<E2eRpcSocketOptions, "inflateRpc"> {
  return {
    address: `https://${macHost}:${server.port}`,
    environmentId,
    primitives,
    trust: trust.trust,
    clock: realClock,
    enrolledAt: () => enrolledAt,
    openSocket: wire.open,
    orchestrationProtocol: ORCHESTRATION_PROTOCOL_VERSION,
    client: clientInfo,
    inflateRpc,
    onEvent: () => {},
    retryDelay: () => undefined,
    ...extra,
  };
}

/** Enroll with a typed code through the shared client and return once it is open. */
const enroll = (server: Server, trust: ReturnType<typeof memoryTrust>, log: string[] = []) =>
  Effect.gen(function* () {
    const code = yield* server.typedCode;
    const opened = deferred<string>();
    const client = startE2eClient(
      clientOptions(server, trust, tunnel(server.port, log), {
        enrollment: typedEnrollment(code),
        onEvent: (event) => {
          if (event.type === "open") opened.resolve(event.ready.deviceId);
        },
      }),
    );
    const deviceId = yield* Effect.promise(() =>
      Promise.race([opened.promise, client.done.then((outcome) => JSON.stringify(outcome))]),
    );
    client.close();
    yield* Effect.promise(() => client.done);
    return deviceId;
  });

/** Discover through an RPC client over the shared Effect socket; records onConnect. */
const callOverE2e = (
  options: E2eRpcSocketOptions,
  queries: ReadonlyArray<string>,
  hooks: string[],
) =>
  Effect.gen(function* () {
    const client = yield* RpcClient.make(group);
    return yield* Effect.forEach(queries, (query) =>
      client[WS_METHODS.nativeSessionsDiscover]({ query }),
    );
  }).pipe(
    Effect.provide(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(Layer.effect(Socket.Socket, makeE2eRpcSocket(options))),
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(
          Layer.succeed(RpcClient.ConnectionHooks, {
            onConnect: Effect.sync(() => hooks.push("connect")),
            onDisconnect: Effect.sync(() => hooks.push("disconnect")),
          }),
        ),
      ),
    ),
    Effect.scoped,
  );

const includes = (haystack: Uint8Array, needle: Uint8Array) => {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
};

// --- Tests ----------------------------------------------------------------------------------

it.live(
  "typed enrollment: nothing after message 3 before ready, pin committed before `pinned` (slow store), one device",
  () =>
    Effect.gen(function* () {
      // Bugs covered: a client that writes `pinned` (or anything) before `ready`, or before the
      // pin write resolved, would let the Mac's switch run for a device this client never stored.
      const server = yield* startServer;
      const log: string[] = [];
      const trust = memoryTrust(log);
      const gate = deferred();
      trust.holdPinWrites(gate.promise);
      const code = yield* server.typedCode;
      const wire = tunnel(server.port, log);
      const opened = deferred<string>();
      const client = startE2eClient(
        clientOptions(server, trust, wire, {
          enrollment: typedEnrollment(code),
          onEvent: (event) => {
            if (event.type === "open") opened.resolve(event.ready.deviceId);
          },
        }),
      );
      yield* Effect.promise(async () => {
        while (!log.includes("pin-write-started")) await sleep(5);
        // Held store: the Mac has enrolled the device and sent `ready`, but no `pinned` arrives.
        await sleep(150);
      });
      expect(server.probe.pinned).toEqual([]);
      expect(log.filter((entry) => entry.startsWith("send"))).toEqual(["send:1:1", "send:1:2"]);
      expect(yield* server.deviceCount).toBe(1);
      gate.resolve();
      const deviceId = yield* Effect.promise(() => opened.promise);
      yield* Effect.promise(async () => {
        while (server.probe.pinned.length === 0) await sleep(5);
      });
      expect(server.probe.pinned).toEqual([deviceId]);
      // Order on the wire: m1, m2, m3, ready, pin committed, then the `pinned` record.
      expect(log.slice(0, 7)).toEqual([
        "send:1:1",
        "recv:1:1",
        "send:1:2",
        "recv:1:2",
        "pin-write-started",
        "pin-committed",
        "send:1:3",
      ]);
      expect(wire.urls).toEqual([`wss://${macHost}:${server.port}/api/e2e/ws`]);
      client.close();
      expect(yield* Effect.promise(() => client.done)).toEqual({ state: "stopped" });
    }),
  30_000,
);

it.live(
  "lost ready: the retry with the same key and code yields one device and one pin (A-E8.2)",
  () =>
    Effect.gen(function* () {
      // Bug covered: a retry that minted a fresh key would leave an orphan device on the Mac.
      const server = yield* startServer;
      const log: string[] = [];
      const trust = memoryTrust(log);
      const code = yield* server.typedCode;
      const wire = tunnel(server.port, log, { loseReadyOnAttempt: 1 });
      const opened = deferred<string>();
      const client = startE2eClient(
        clientOptions(server, trust, wire, {
          enrollment: typedEnrollment(code),
          retryDelay: (attempt) => (attempt < 3 ? 50 : undefined),
          onEvent: (event) => {
            if (event.type === "open") opened.resolve(event.ready.deviceId);
          },
        }),
      );
      const deviceId = yield* Effect.promise(() => opened.promise);
      expect(wire.urls).toHaveLength(2);
      expect(yield* server.deviceCount).toBe(1);
      expect((yield* Effect.promise(() => trust.trust.readPin(environmentId)))?.deviceId).toBe(
        deviceId,
      );
      client.close();
      yield* Effect.promise(() => client.done);
    }),
  30_000,
);

it.live(
  "enrollment secrets never reach the wire: no code, PSK or private key bytes; no query on the URL",
  () =>
    Effect.gen(function* () {
      // Attack covered: a relay that records every byte must learn nothing that completes the
      // enrollment or impersonates the device later.
      const server = yield* startServer;
      const log: string[] = [];
      const trust = memoryTrust(log);
      const code = yield* server.typedCode;
      const wire = tunnel(server.port, log);
      const enrollment = typedEnrollment(code);
      const secretBytes = enrollment.secret.bytes.slice();
      const psk = deriveEnrollmentPsk(primitives, enrollment.secret, environmentId);
      const opened = deferred();
      const client = startE2eClient(
        clientOptions(server, trust, wire, {
          enrollment,
          onEvent: (event) => {
            if (event.type === "open") opened.resolve();
          },
        }),
      );
      yield* Effect.promise(() => opened.promise);
      const key = yield* Effect.promise(() => trust.trust.readDeviceKey());
      const all = Uint8Array.from(wire.sent.flatMap((bytes) => [...bytes]));
      const codeText = new TextEncoder().encode(code);
      const codeCompact = new TextEncoder().encode(code.replaceAll("-", ""));
      for (const secret of [secretBytes, psk, key!.privateKey, codeText, codeCompact]) {
        expect(includes(all, secret)).toBe(false);
      }
      expect(wire.urls.every((url) => !url.includes("?") && !url.includes("#"))).toBe(true);
      key!.privateKey.fill(0);
      psk.fill(0);
      client.close();
      yield* Effect.promise(() => client.done);
    }),
  30_000,
);

it.live(
  "pin mismatch is a hard stop: no message 3, never retried, trust untouched",
  () =>
    Effect.gen(function* () {
      // Attack covered: a relay that terminates the connection with its own Mac key.
      const server = yield* startServer;
      const log: string[] = [];
      const trust = memoryTrust(log);
      yield* enroll(server, trust);
      const stored = trust.snapshot();
      // Replace the pinned key with another valid key, as if the Mac now answered with a new one.
      const other = nodeNoisePrimitives.publicKey(primitives.randomBytes(32));
      const pinItem = [...trust.items.keys()].find((key) => key.startsWith(PIN_ITEM_PREFIX))!;
      const pin = JSON.parse(String(trust.items.get(pinItem))) as Record<string, unknown>;
      trust.items.set(
        pinItem,
        JSON.stringify({ ...pin, s: Buffer.from(other).toString("base64url") }),
      );
      const tampered = trust.snapshot();
      expect(tampered).not.toEqual(stored);
      const wire = tunnel(server.port, log);
      const client = startE2eClient(clientOptions(server, trust, wire, { retryDelay: () => 10 }));
      expect(yield* Effect.promise(() => client.done)).toEqual({
        state: "blocked",
        reason: "identity-changed",
      });
      expect(wire.urls).toHaveLength(1);
      expect(wire.sent).toHaveLength(1);
      expect(trust.snapshot()).toEqual(tampered);
    }),
  30_000,
);

it.live(
  "Effect socket: opens only at OPEN, carries RPC as plain JSON, inflates record-layer DEFLATE",
  () =>
    Effect.gen(function* () {
      // Bugs covered: onConnect before the Mac authorized the device; RPC over the E2E socket
      // needing the plaintext socket's compression URL or inflating serializer.
      const server = yield* startServer;
      const trust = memoryTrust([]);
      yield* enroll(server, trust);
      const hooks: string[] = [];
      const outcomes: E2eOutcome[] = [];
      const wire = tunnel(server.port, hooks);
      const long = "x".repeat(450);
      const [small, big] = yield* callOverE2e(
        {
          ...clientOptions(server, trust, wire),
          onEnd: (outcome) => outcomes.push(outcome),
        },
        ["terminal", long],
        hooks,
      );
      expect(small?.sessions[0]?.title).toBe("Terminal task terminal");
      expect(big?.sessions).toHaveLength(4);
      expect(big?.sessions[3]?.title).toBe(`Terminal task ${long}`);
      // Message 1, message 3 and `pinned` all precede the Effect socket's open.
      const connectAt = hooks.indexOf("connect");
      expect(hooks.slice(0, connectAt)).toEqual([
        "send:1:1",
        "recv:1:1",
        "send:1:2",
        "recv:1:2",
        "send:1:3",
      ]);
      expect(wire.urls).toEqual([`wss://${macHost}:${server.port}/api/e2e/ws`]);
      expect(server.probe.contexts.at(-1)?.client).toEqual(clientInfo);
      // The scope closed the socket; the run reports its end once it has unwound.
      yield* Effect.promise(async () => {
        while (outcomes.length === 0) await sleep(5);
      });
      expect(outcomes).toEqual([{ state: "stopped" }]);
    }),
  30_000,
);

it.live(
  "device-unknown: onConnect never fires, the pin and key stay",
  () =>
    Effect.gen(function* () {
      // Bug covered: running RPC session setup for a device the Mac then refuses.
      const server = yield* startServer;
      const trust = memoryTrust([]);
      const deviceId = yield* enroll(server, trust);
      expect(yield* server.store.removeDevice(deviceId)).toBe(true);
      const before = trust.snapshot();
      const hooks: string[] = [];
      const outcomes: E2eOutcome[] = [];
      const exit = yield* callOverE2e(
        {
          ...clientOptions(server, trust, tunnel(server.port, hooks)),
          onEnd: (outcome) => outcomes.push(outcome),
        },
        ["terminal"],
        hooks,
      ).pipe(Effect.timeout("10 seconds"), Effect.exit);
      expect(exit._tag).toBe("Failure");
      expect(hooks).not.toContain("connect");
      expect(outcomes).toEqual([{ state: "blocked", reason: "device-unknown" }]);
      expect(trust.snapshot()).toEqual(before);
    }),
  30_000,
);

it.live(
  "device-removed on an open session deletes only that pin; the key stays",
  () =>
    Effect.gen(function* () {
      const server = yield* startServer;
      const trust = memoryTrust([]);
      const deviceId = yield* enroll(server, trust);
      const opened = deferred();
      const client = startE2eClient(
        clientOptions(server, trust, tunnel(server.port, []), {
          onEvent: (event) => {
            if (event.type === "open") opened.resolve();
          },
        }),
      );
      yield* Effect.promise(() => opened.promise);
      expect(yield* server.store.removeDevice(deviceId)).toBe(true);
      expect(yield* Effect.promise(() => client.done)).toEqual({
        state: "blocked",
        reason: "device-removed",
      });
      expect(yield* Effect.promise(() => trust.trust.readPin(environmentId))).toBeUndefined();
      const key = yield* Effect.promise(() => trust.trust.readDeviceKey());
      expect(key).toBeDefined();
      key!.privateKey.fill(0);
    }),
  30_000,
);

it.live(
  "watchdog: onActivity fires per ciphertext before a slow decrypt delivers the RPC",
  () =>
    Effect.gen(function* () {
      // Bug covered: a long or slowly decrypted transfer starving the receive watchdog.
      const server = yield* startServer;
      const trust = memoryTrust([]);
      yield* enroll(server, trust);
      let slow = false;
      const log: string[] = [];
      const slowPrimitives: NoisePrimitives = {
        ...primitives,
        importAeadKey: async (raw) => {
          const key = await primitives.importAeadKey(raw);
          return {
            seal: key.seal,
            open: async (nonce, aad, input) => {
              if (slow) {
                log.push("decrypt-start");
                await sleep(300);
              }
              return key.open(nonce, aad, input);
            },
            ...(key.dispose ? { dispose: key.dispose } : {}),
          };
        },
      };
      const hooks: string[] = [];
      const result = yield* Effect.gen(function* () {
        const client = yield* RpcClient.make(group);
        slow = true;
        return yield* client[WS_METHODS.nativeSessionsDiscover]({ query: "terminal" });
      }).pipe(
        Effect.provide(
          RpcClient.layerProtocolSocket().pipe(
            Layer.provide(
              Layer.effect(
                Socket.Socket,
                makeE2eRpcSocket({
                  ...clientOptions(server, trust, tunnel(server.port, hooks)),
                  primitives: slowPrimitives,
                  onActivity: () => log.push("activity"),
                  onEvent: (event) => {
                    if (event.type === "open") log.push("open");
                  },
                }),
              ),
            ),
            Layer.provide(RpcSerialization.layerJson),
          ),
        ),
        Effect.scoped,
      );
      expect(result.sessions).toHaveLength(1);
      const afterOpen = log.slice(log.indexOf("open"));
      // Every slow decrypt was preceded by the activity signal for its record.
      const firstSlow = afterOpen.indexOf("decrypt-start");
      expect(firstSlow).toBeGreaterThan(0);
      expect(afterOpen[firstSlow - 1]).toBe("activity");
    }),
  30_000,
);

it.live(
  "the writer moves a window's worth of RPC with bufferedAmount unreadable (A-E8.3)",
  () =>
    Effect.gen(function* () {
      // Bug covered: flow control that polls bufferedAmount (undefined on React Native).
      const server = yield* startServer;
      const trust = memoryTrust([]);
      yield* enroll(server, trust);
      // 400 concurrent calls: well over the 128 KiB initial session window each way.
      const queries = Array.from({ length: 400 }, (_, index) => `${index}:${"q".repeat(450)}`);
      const replies = yield* Effect.gen(function* () {
        const client = yield* RpcClient.make(group);
        return yield* Effect.forEach(
          queries,
          (query) => client[WS_METHODS.nativeSessionsDiscover]({ query }),
          { concurrency: "unbounded" },
        );
      }).pipe(
        Effect.provide(
          RpcClient.layerProtocolSocket().pipe(
            Layer.provide(
              Layer.effect(
                Socket.Socket,
                makeE2eRpcSocket(
                  clientOptions(
                    server,
                    trust,
                    tunnel(server.port, [], { poisonBufferedAmount: true }),
                  ),
                ),
              ),
            ),
            Layer.provide(RpcSerialization.layerJson),
          ),
        ),
        Effect.scoped,
      );
      expect(replies.map((reply) => reply.sessions[0]?.title)).toEqual(
        queries.map((query) => `Terminal task ${query}`),
      );
    }),
  30_000,
);

// --- Outer failures: an HTTP server that is not an E2E server ---------------------------------

/** Answers every upgrade with `respond`; records each request head. */
const outerServer = (respond: (socket: NodeNet.Socket, head: string) => void) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          port: number;
          heads: string[];
          connections: () => number;
          close: () => void;
        }>((resolve) => {
          const heads: string[] = [];
          let connections = 0;
          const server = NodeNet.createServer((socket) => {
            connections++;
            let head = "";
            socket.on("data", (chunk) => {
              head += chunk.toString("latin1");
              if (head.includes("\r\n\r\n")) {
                heads.push(head);
                respond(socket, head);
                head = "";
              }
            });
            socket.on("error", () => {});
          });
          server.listen(0, "127.0.0.1", () => {
            const address = server.address() as NodeNet.AddressInfo;
            resolve({
              port: address.port,
              heads,
              connections: () => connections,
              close: () => server.close(),
            });
          });
        }),
    ),
    (server) => Effect.sync(server.close),
  );

const status = (code: number, text: string) => (socket: NodeNet.Socket) =>
  socket.end(`HTTP/1.1 ${code} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);

/** Accepts the upgrade and then closes with `code` (or drops the TCP connection). */
const acceptThenClose = (code: number | "drop") => (socket: NodeNet.Socket, head: string) => {
  const key = /sec-websocket-key:\s*(\S+)/i.exec(head)?.[1] ?? "";
  const accept = NodeCrypto.createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  if (code === "drop") socket.destroy();
  else socket.end(Buffer.from([0x88, 0x02, code >> 8, code & 0xff]));
};

it.live.each([
  ["401", status(401, "Unauthorized")],
  ["404", status(404, "Not Found")],
  ["426", status(426, "Upgrade Required")],
  ["close 1008", acceptThenClose(1008)],
  ["close 4001", acceptThenClose(4001)],
  ["drop", acceptThenClose("drop")],
] as const)(
  "outer %s is transient and never changes stored trust",
  ([, respond]) =>
    Effect.gen(function* () {
      // Attack covered: a relay answering the upgrade with auth-looking failures to make the
      // client forget the Mac or ask the user to sign in again (§5.6, §13.4).
      const mac = yield* startServer;
      const trust = memoryTrust([]);
      yield* enroll(mac, trust);
      const before = trust.snapshot();
      const relay = yield* outerServer(respond);
      const outcomes: E2eOutcome[] = [];
      const hooks: string[] = [];
      const exit = yield* callOverE2e(
        {
          ...clientOptions(mac, trust, tunnel(relay.port, hooks)),
          onEnd: (outcome) => outcomes.push(outcome),
        },
        ["terminal"],
        hooks,
      ).pipe(Effect.timeout("15 seconds"), Effect.exit);
      expect(exit._tag).toBe("Failure");
      expect(hooks).not.toContain("connect");
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.state).toBe("transient");
      expect(trust.snapshot()).toEqual(before);
    }),
  30_000,
);

it.live(
  "unpinned: no dial without a code; with a code an old server sees only the upgrade",
  () =>
    Effect.gen(function* () {
      // Attack covered: a server without E2E (or a relay posing as one) learning anything
      // beyond the upgrade request: no credentials, no query, no message 1 retried in plaintext.
      const old = yield* outerServer(status(404, "Not Found"));
      const fakeServer = { port: old.port } as Server;
      const trust = memoryTrust([]);
      const blocked = startE2eClient(clientOptions(fakeServer, trust, tunnel(old.port, [])));
      expect(yield* Effect.promise(() => blocked.done)).toEqual({
        state: "blocked",
        reason: "enrollment-required",
      });
      expect(old.connections()).toBe(0);

      const enrolling = startE2eClient(
        clientOptions(fakeServer, trust, tunnel(old.port, []), {
          enrollment: typedEnrollment("7KQ2-M9XD-4TVB-HP3R-D"),
        }),
      );
      expect((yield* Effect.promise(() => enrolling.done)).state).toBe("transient");
      expect(old.heads).toHaveLength(1);
      const [requestLine, ...headers] = old.heads[0]!.split("\r\n");
      expect(requestLine).toBe("GET /api/e2e/ws HTTP/1.1");
      const names = headers.filter(Boolean).map((line) => line.split(":")[0]!.toLowerCase());
      for (const banned of ["authorization", "cookie", "origin"])
        expect(names).not.toContain(banned);
    }),
  30_000,
);

it.live("routes: loopback stays plaintext; LAN, Tailscale and public hosts take /api/e2e/ws", () =>
  Effect.gen(function* () {
    const trust = memoryTrust([]);
    const outcomes: Array<[string, E2eOutcome, string[]]> = [];
    for (const address of [
      "http://127.0.0.1:3773",
      "http://[::1]:3773",
      "http://localhost:3773",
      "http://sshcode-tower.localhost:3773",
      "http://192.168.1.20:3773",
      "http://100.101.102.103:3773",
      "https://mac.tail1234.ts.net",
    ]) {
      const urls: string[] = [];
      const client = startE2eClient({
        ...clientOptions({ port: 1 } as Server, trust, tunnel(1, [])),
        address,
        openSocket: (url) => {
          urls.push(url);
          throw new Error("not dialed in this test");
        },
      });
      outcomes.push([address, yield* Effect.promise(() => client.done), urls]);
    }
    expect(outcomes).toEqual([
      ["http://127.0.0.1:3773", { state: "loopback" }, []],
      ["http://[::1]:3773", { state: "loopback" }, []],
      ["http://localhost:3773", { state: "loopback" }, []],
      ["http://sshcode-tower.localhost:3773", { state: "loopback" }, []],
      // No pin and no code: blocked before any dial, whatever the route.
      ["http://192.168.1.20:3773", { state: "blocked", reason: "enrollment-required" }, []],
      ["http://100.101.102.103:3773", { state: "blocked", reason: "enrollment-required" }, []],
      ["https://mac.tail1234.ts.net", { state: "blocked", reason: "enrollment-required" }, []],
    ]);
    const enrolling: string[] = [];
    for (const address of ["http://192.168.1.20:3773", "https://mac.tail1234.ts.net"]) {
      const client = startE2eClient({
        ...clientOptions({ port: 1 } as Server, trust, tunnel(1, [])),
        address,
        enrollment: typedEnrollment("7KQ2-M9XD-4TVB-HP3R-D"),
        openSocket: (url) => {
          enrolling.push(url);
          throw new Error("not dialed in this test");
        },
      });
      yield* Effect.promise(() => client.done);
    }
    expect(enrolling).toEqual([
      "ws://192.168.1.20:3773/api/e2e/ws",
      "wss://mac.tail1234.ts.net/api/e2e/ws",
    ]);
  }),
);

it.live("insecure context: the Effect socket never opens and reports blocked", () =>
  Effect.gen(function* () {
    const trust = memoryTrust([]);
    const outcomes: E2eOutcome[] = [];
    const urls: string[] = [];
    const hooks: string[] = [];
    const exit = yield* callOverE2e(
      {
        ...clientOptions({ port: 1 } as Server, trust, tunnel(1, [])),
        primitives: undefined,
        enrollment: typedEnrollment("7KQ2-M9XD-4TVB-HP3R-D"),
        openSocket: (url) => {
          urls.push(url);
          throw new Error("never");
        },
        onEnd: (outcome) => outcomes.push(outcome),
      },
      ["terminal"],
      hooks,
    ).pipe(Effect.timeout("30 seconds"), Effect.exit);
    expect(exit._tag).toBe("Failure");
    expect(hooks).not.toContain("connect");
    expect(urls).toEqual([]);
    expect(outcomes).toEqual([{ state: "blocked", reason: "insecure-context" }]);
  }),
);
