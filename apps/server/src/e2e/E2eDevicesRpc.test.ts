// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Live socket test verifies an encrypted device session ends on removal.
import * as NodeHttp from "node:http";
import * as NodeZlib from "node:zlib";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthAdministrativeScopes,
  AuthOwnerConnectScopes,
  AuthSessionId,
  AuthSharingWriteScope,
  AuthStandardClientScopes,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  WS_METHODS,
  WsRpcGroup,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import {
  NoiseIdentity,
  createNoiseHandshake,
  sshCodeNoisePrologue,
} from "@t3tools/shared/e2e/noise";
import { createStreamSession, type ControlMessage } from "@t3tools/shared/e2e/streams";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { RpcClient, RpcSerialization, RpcServer } from "effect/rpc";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Socket from "effect/socket/Socket";
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http";

import { E2eRequestSession } from "../auth/E2eRequestSession.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as SessionInvalidation from "../auth/SessionInvalidation.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as Config from "../config.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import { requestProvenance } from "../requestProvenance.ts";
import { canManageApiKeys } from "../secrets/ApiKeyAccess.ts";
import * as Devices from "./E2eDeviceStore.ts";
import { listE2eDevices, removeE2eDevice } from "./E2eDevicesRpc.ts";
import * as Enrollment from "./E2eEnrollment.ts";
import {
  E2E_SOCKET_PATH,
  HalfOpenTables,
  innerRpcSocket,
  serveE2eSocket,
  toRpcSession,
} from "./E2eSocket.ts";

const primitives = nodeNoisePrimitives;
const encoder = new TextEncoder();
const environmentId = EnvironmentId.make("e2e-devices-rpc-test");

const e2eMethods = [WS_METHODS.e2eDevicesList, WS_METHODS.e2eDevicesRemove] as const;
const e2eRpcGroup = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof e2eMethods)[number]
    > => !(e2eMethods as ReadonlyArray<string>).includes(tag),
  ),
);

const newIdentity = () => {
  const raw = primitives.randomBytes(32);
  try {
    return new NoiseIdentity(primitives, raw);
  } finally {
    raw.fill(0);
  }
};

const makeStoreLayer = () =>
  Devices.layer.pipe(
    Layer.provide(Secrets.layer),
    Layer.provide(
      Config.layerTest(process.cwd(), { prefix: "t3-e2e-devices-rpc-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );

const makeRpcClient = (input: {
  readonly store: Devices.E2eDeviceStore["Service"];
  readonly session: {
    readonly subject: string;
    readonly method: "bearer-access-token" | "browser-session-cookie" | "dpop-access-token";
    readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    readonly desktopBootstrap?: true;
    readonly proofKeyThumbprint?: string;
  };
  readonly provenance: ReturnType<typeof requestProvenance>;
  readonly directOwnerOverride?: boolean;
  readonly devicePublicKey?: Uint8Array;
}) => {
  const directOwner =
    input.directOwnerOverride ?? canManageApiKeys(input.session, input.provenance);
  const handlers = e2eRpcGroup.toLayer({
    [WS_METHODS.e2eDevicesList]: () =>
      listE2eDevices({
        store: input.store,
        session: input.session,
        directOwner,
        devicePublicKey: input.devicePublicKey,
      }),
    [WS_METHODS.e2eDevicesRemove]: (payload) =>
      removeE2eDevice(payload, {
        store: input.store,
        session: input.session,
        directOwner,
        devicePublicKey: input.devicePublicKey,
      }),
  });
  return RpcTest.makeClient(e2eRpcGroup).pipe(
    Effect.provide(
      Layer.merge(handlers, RpcAuthorization.layer(input.session.scopes, directOwner)),
    ),
  );
};

const desktopOwnerSession = {
  subject: "desktop-bootstrap",
  method: "bearer-access-token" as const,
  desktopBootstrap: true as const,
  scopes: AuthAdministrativeScopes,
};

const pairedAdminSession = {
  subject: "one-time-token",
  method: "bearer-access-token" as const,
  scopes: AuthAdministrativeScopes,
};

const directLoopback = requestProvenance({
  hostname: "localhost",
  remoteAddress: "127.0.0.1",
  headers: {},
});

const directTailscale = requestProvenance({
  hostname: "mac.tailnet.invalid",
  remoteAddress: "100.64.0.2",
  headers: {},
});

it.effect("direct owner can list enrolled devices without public keys and remove one by id", () =>
  Effect.gen(function* () {
    const store = yield* Devices.E2eDeviceStore;
    const phoneKey = newIdentity();
    const browserKey = newIdentity();
    try {
      yield* store.updatePolicy(() => ({
        allowedWebOrigins: ["https://app.example.invalid"],
      }));
      const phone = yield* store.addDevice(
        phoneKey.publicKey(),
        { label: "Alex's iPhone", kind: "ios", enrolledVia: "qr" },
        { hasLiveGrant: () => false },
      );
      const browser = yield* store.addDevice(
        browserKey.publicKey(),
        {
          label: "Work Safari",
          kind: "web",
          codeOrigin: "https://app.example.invalid",
          enrolledVia: "typed",
        },
        { hasLiveGrant: () => false },
      );

      const client = yield* makeRpcClient({
        store,
        session: desktopOwnerSession,
        provenance: directLoopback,
      });

      const listed = yield* client[WS_METHODS.e2eDevicesList]({});
      expect(listed.devices).toHaveLength(2);
      expect(listed.devices).toEqual([
        {
          id: phone.id,
          label: "Alex's iPhone",
          kind: "ios",
          enrolledAt: phone.enrolledAt,
          enrolledVia: "qr",
        },
        {
          id: browser.id,
          label: "Work Safari",
          kind: "web",
          enrolledAt: browser.enrolledAt,
          enrolledVia: "typed",
        },
      ]);
      // Public keys and code origins must never leak to the UI contract.
      for (const entry of listed.devices) {
        expect("publicKey" in entry).toBe(false);
        expect("codeOrigin" in entry).toBe(false);
        expect("current" in entry).toBe(false);
      }

      const directPhoneAdmin = yield* makeRpcClient({
        store,
        session: pairedAdminSession,
        provenance: directTailscale,
      });
      expect(yield* directPhoneAdmin[WS_METHODS.e2eDevicesRemove]({ id: phone.id })).toEqual({
        removed: true,
      });
      expect(yield* directPhoneAdmin[WS_METHODS.e2eDevicesRemove]({ id: phone.id })).toEqual({
        removed: false,
      });

      const remaining = yield* client[WS_METHODS.e2eDevicesList]({});
      expect(remaining.devices.map((device) => device.id)).toEqual([browser.id]);
    } finally {
      phoneKey.close();
      browserKey.close();
    }
  }).pipe(Effect.provide(makeStoreLayer()), Effect.scoped),
);

it.effect(
  "refuses requests arriving through a relay or proxy, even from loopback with admin scopes",
  () =>
    Effect.gen(function* () {
      const store = yield* Devices.E2eDeviceStore;
      const phoneKey = newIdentity();
      try {
        const phone = yield* store.addDevice(
          phoneKey.publicKey(),
          { label: "Lost iPhone", kind: "ios", enrolledVia: "qr" },
          { hasLiveGrant: () => false },
        );

        const relayedRoutes = [
          // Loopback socket with forwarding / Cloudflare / T3 relay headers
          requestProvenance({
            hostname: "localhost",
            remoteAddress: "127.0.0.1",
            headers: { "x-forwarded-for": "203.0.113.10" },
          }),
          requestProvenance({
            hostname: "localhost",
            remoteAddress: "127.0.0.1",
            headers: { "cf-ray": "ray-1" },
          }),
          requestProvenance({
            hostname: "localhost",
            remoteAddress: "127.0.0.1",
            headers: { "x-t3-relay-delivery": "delivery-1" },
          }),
          // Loopback socket with non-local Host (tunnel even with stripped forwarding headers)
          requestProvenance({
            hostname: "tunnel.t3.invalid",
            remoteAddress: "127.0.0.1",
            headers: {},
          }),
          // Non-loopback peer with proxy header
          requestProvenance({
            hostname: "mac.tailnet.invalid",
            remoteAddress: "100.64.0.2",
            headers: { via: "1.1 relay" },
          }),
        ];

        for (const session of [desktopOwnerSession, pairedAdminSession]) {
          for (const provenance of relayedRoutes) {
            const client = yield* makeRpcClient({ store, session, provenance });
            const listFailure = yield* client[WS_METHODS.e2eDevicesList]({}).pipe(Effect.flip);
            expect(listFailure._tag).toBe("EnvironmentAuthorizationError");
            const removeFailure = yield* client[WS_METHODS.e2eDevicesRemove]({ id: phone.id }).pipe(
              Effect.flip,
            );
            expect(removeFailure._tag).toBe("EnvironmentAuthorizationError");
          }
        }

        // Missing access scopes are also refused even on a direct route.
        for (const scopes of [AuthStandardClientScopes, AuthOwnerConnectScopes]) {
          const client = yield* makeRpcClient({
            store,
            session: {
              subject: "one-time-token",
              method: "bearer-access-token",
              scopes,
            },
            provenance: directTailscale,
          });
          expect(yield* client[WS_METHODS.e2eDevicesList]({}).pipe(Effect.flip)).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredScope: AuthAccessReadScope,
          });
          expect(
            yield* client[WS_METHODS.e2eDevicesRemove]({ id: phone.id }).pipe(Effect.flip),
          ).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredScope: AuthAccessWriteScope,
          });
        }

        // Device is still enrolled after all refused attempts.
        const state = yield* store.state;
        expect(state.status).not.toBe("locked");
        if (state.status !== "locked") {
          expect(state.document.devices.map((d) => d.id)).toEqual([phone.id]);
        }
      } finally {
        phoneKey.close();
      }
    }).pipe(Effect.provide(makeStoreLayer()), Effect.scoped),
);

it.effect(
  "marks the current device when subject identifies an E2E device and refuses self-removal",
  () =>
    Effect.gen(function* () {
      const store = yield* Devices.E2eDeviceStore;
      const firstKey = newIdentity();
      const secondKey = newIdentity();
      try {
        const first = yield* store.addDevice(
          firstKey.publicKey(),
          { label: "Current iPhone", kind: "ios", enrolledVia: "qr" },
          { hasLiveGrant: () => false },
        );
        const second = yield* store.addDevice(
          secondKey.publicKey(),
          { label: "Old Mac", kind: "desktop", enrolledVia: "key" },
          { hasLiveGrant: () => false },
        );

        const client = yield* makeRpcClient({
          store,
          session: {
            subject: `e2e-device:${first.id}`,
            method: "bearer-access-token",
            scopes: AuthAdministrativeScopes,
          },
          provenance: directTailscale,
          directOwnerOverride: true,
        });

        const listed = yield* client[WS_METHODS.e2eDevicesList]({});
        expect(listed.devices).toEqual([
          {
            id: first.id,
            label: "Current iPhone",
            kind: "ios",
            enrolledAt: first.enrolledAt,
            enrolledVia: "qr",
            current: true,
          },
          {
            id: second.id,
            label: "Old Mac",
            kind: "desktop",
            enrolledAt: second.enrolledAt,
            enrolledVia: "key",
            current: false,
          },
        ]);

        const selfRemoveError = yield* client[WS_METHODS.e2eDevicesRemove]({ id: first.id }).pipe(
          Effect.flip,
        );
        expect(selfRemoveError._tag).toBe("E2eDeviceError");

        expect(yield* client[WS_METHODS.e2eDevicesRemove]({ id: second.id })).toEqual({
          removed: true,
        });
      } finally {
        firstKey.close();
        secondKey.close();
      }
    }).pipe(Effect.provide(makeStoreLayer()), Effect.scoped),
);

it.effect(
  "marks the current device by public key on session-mode logins and refuses self-removal",
  () =>
    Effect.gen(function* () {
      const store = yield* Devices.E2eDeviceStore;
      const phoneKey = newIdentity();
      const macKey = newIdentity();
      const ephemeralKey = newIdentity();
      try {
        const phone = yield* store.addDevice(
          phoneKey.publicKey(),
          { label: "Owner iPhone", kind: "ios", enrolledVia: "qr" },
          { hasLiveGrant: () => false },
        );
        const mac = yield* store.addDevice(
          macKey.publicKey(),
          { label: "Spare Mac", kind: "desktop", enrolledVia: "key" },
          { hasLiveGrant: () => false },
        );

        const ownerCloudSession = {
          subject: "cloud-connect",
          method: "dpop-access-token" as const,
          proofKeyThumbprint: "owner-phone-dpop",
          scopes: [...AuthAdministrativeScopes, AuthSharingWriteScope],
        };

        // A phone is owner only through a key the owner added, inside the encrypted
        // socket (requestProvenance.test.ts); this test is about marking the device.
        const matchedClient = yield* makeRpcClient({
          store,
          session: ownerCloudSession,
          provenance: directTailscale,
          directOwnerOverride: true,
          devicePublicKey: phoneKey.publicKey(),
        });

        const listed = yield* matchedClient[WS_METHODS.e2eDevicesList]({});
        expect(listed.devices).toEqual([
          {
            id: phone.id,
            label: "Owner iPhone",
            kind: "ios",
            enrolledAt: phone.enrolledAt,
            enrolledVia: "qr",
            current: true,
          },
          {
            id: mac.id,
            label: "Spare Mac",
            kind: "desktop",
            enrolledAt: mac.enrolledAt,
            enrolledVia: "key",
            current: false,
          },
        ]);

        const selfRemoveError = yield* matchedClient[WS_METHODS.e2eDevicesRemove]({
          id: phone.id,
        }).pipe(Effect.flip);
        expect(selfRemoveError).toMatchObject({
          _tag: "E2eDeviceError",
          message: "You cannot remove the current device.",
        });

        // A session-mode socket with an unenrolled ephemeral key marks no device as current.
        const ephemeralClient = yield* makeRpcClient({
          store,
          session: ownerCloudSession,
          provenance: directTailscale,
          directOwnerOverride: true,
          devicePublicKey: ephemeralKey.publicKey(),
        });
        const ephemeralListed = yield* ephemeralClient[WS_METHODS.e2eDevicesList]({});
        for (const entry of ephemeralListed.devices) {
          expect("current" in entry).toBe(false);
        }

        expect(yield* matchedClient[WS_METHODS.e2eDevicesRemove]({ id: mac.id })).toEqual({
          removed: true,
        });
      } finally {
        phoneKey.close();
        macKey.close();
        ephemeralKey.close();
      }
    }).pipe(Effect.provide(makeStoreLayer()), Effect.scoped),
);

const concat = (prefix: ReadonlyArray<number>, bytes: Uint8Array) => {
  const out = new Uint8Array(prefix.length + bytes.length);
  out.set(prefix);
  out.set(bytes, prefix.length);
  return out;
};

const connectEncryptedDevice = async (
  url: string,
  identity: NoiseIdentity,
  serverKey: Uint8Array,
  options?: {
    readonly session?: {
      readonly url: string;
      readonly dpop: string;
    };
  },
) => {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const inbox: Uint8Array[] = [];
  const controls: ControlMessage[] = [];
  let wakeInbox: (() => void) | undefined;
  let deliver: ((bytes: Uint8Array) => void) | undefined;
  let rpc: ReturnType<typeof innerRpcSocket> | undefined;
  const controlWaiters = new Set<() => void>();
  const state = { closed: false };
  const closed = new Promise<number>((resolve) =>
    ws.addEventListener("close", (event) => {
      state.closed = true;
      rpc?.end();
      resolve(event.code);
      wakeInbox?.();
      for (const wake of controlWaiters) wake();
      controlWaiters.clear();
    }),
  );
  ws.addEventListener("message", (event) => {
    const bytes = new Uint8Array(event.data as ArrayBuffer);
    if (deliver) deliver(bytes);
    else inbox.push(bytes);
    wakeInbox?.();
  });
  const opened = await new Promise<boolean>((resolve) => {
    ws.addEventListener("open", () => resolve(true));
    ws.addEventListener("error", () => resolve(false));
  });
  const next = async (): Promise<Uint8Array | undefined> => {
    while (inbox.length === 0 && !state.closed) {
      await new Promise<void>((resolve) => {
        wakeInbox = resolve;
      });
    }
    return inbox.shift();
  };
  const control = async (type: string): Promise<ControlMessage | undefined> => {
    while (true) {
      const found = controls.find((message) => message.t === type);
      if (found || state.closed) return found;
      await new Promise<void>((resolve) => controlWaiters.add(resolve));
    }
  };
  if (!opened) return { control, closed, rpcSocket: undefined, close: () => ws.close() };

  const handshake = createNoiseHandshake(primitives, {
    role: "initiator",
    pattern: "XX",
    identity,
    prologue: sshCodeNoisePrologue("XX", environmentId),
    expectedRemoteStaticKey: serverKey,
  });
  const m1 = await handshake.writeMessage();
  ws.send(concat([0x54, 0x33, 0x45, 0x32, 1, 1], m1));
  const m2 = await next();
  if (!m2 || m2[0] !== 2) return { control, closed, rpcSocket: undefined, close: () => ws.close() };
  await handshake.readMessage(m2.subarray(1));
  const m3 = await handshake.writeMessage(
    encoder.encode(
      JSON.stringify({
        v: 1,
        vmax: 1,
        op: ORCHESTRATION_PROTOCOL_VERSION,
        client: { surface: "mobile", appVersion: "fixture" },
        ...(options?.session ? { session: options.session } : {}),
      }),
    ),
  );
  ws.send(concat([3], m3));
  const finished = await handshake.finish();
  if (finished.state !== "ready")
    return { control, closed, rpcSocket: undefined, close: () => ws.close() };
  const session = createStreamSession({
    role: "client",
    transport: finished.result.transport,
    inflateRpc: (compressed, maxOutputBytes) =>
      new Uint8Array(NodeZlib.inflateRawSync(compressed, { maxOutputLength: maxOutputBytes })),
    clock: {
      now: () => performance.now(),
      schedule: (delay, run) => {
        const timer = setTimeout(run, delay);
        return () => clearTimeout(timer);
      },
    },
    sendCiphertext: (bytes) => ws.send(bytes),
    onEvent: (event) => {
      if (event.type === "control") {
        controls.push(event.message);
        for (const wake of controlWaiters) wake();
        controlWaiters.clear();
      } else if (event.type === "rpc") {
        rpc?.push(event.message);
      }
    },
  });
  rpc = innerRpcSocket(session);
  deliver = (bytes) => session.receiveCiphertext(bytes);
  for (const queued of inbox.splice(0)) session.receiveCiphertext(queued);
  return { control, closed, rpcSocket: rpc.socket, close: () => ws.close() };
};

it.live("removing a device through the RPC closes its live encrypted session immediately", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const invalidated = yield* Deferred.make<string>();
      const tables = new HalfOpenTables();
      const spySessions = Layer.mock(SessionStore.SessionStore)({
        cookieName: "fixture-cookie",
        legacyCookieName: undefined,
        awaitInvalidation: () => Effect.never,
      });
      const route = HttpRouter.add(
        "GET",
        E2E_SOCKET_PATH,
        serveE2eSocket({
          tables,
          peerKind: () => "remote",
          serveRpc: (context) =>
            SessionInvalidation.awaitFor(toRpcSession(context)).pipe(
              Effect.andThen(Deferred.succeed(invalidated, context.deviceId)),
              Effect.asVoid,
              Effect.orDie,
              Effect.provide(spySessions),
            ),
        }),
      );
      const core = Enrollment.layer.pipe(
        Layer.provideMerge(Devices.layer.pipe(Layer.provide(Secrets.layer))),
      );
      const services = yield* Layer.build(
        HttpRouter.serve(route, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.provideMerge(core),
          Layer.provideMerge(
            NodeHttpServer.layer(() => NodeHttp.createServer(), {
              port: 0,
              host: "127.0.0.1",
            }),
          ),
          Layer.provideMerge(
            Layer.mergeAll(
              Config.layerTest(process.cwd(), { prefix: "t3-e2e-devices-live-" }).pipe(
                Layer.provide(NodeServices.layer),
              ),
              NodeServices.layer,
              Layer.succeed(Environment.ServerEnvironment, {
                getEnvironmentId: Effect.succeed(environmentId),
                getDescriptor: Effect.die("unused"),
              }),
            ),
          ),
        ),
      );
      const address = Context.get(services, HttpServer.HttpServer).address;
      if (!("port" in address)) return yield* Effect.die("Expected TCP address.");
      const store = Context.get(services, Devices.E2eDeviceStore);
      const serverKey = yield* store.withIdentity((identity) => identity.publicKey());

      const lostPhoneKey = newIdentity();
      try {
        const lostPhone = yield* store.addDevice(
          lostPhoneKey.publicKey(),
          { label: "Lost iPhone", kind: "ios", enrolledVia: "qr" },
          { hasLiveGrant: () => false },
        );
        const url = `ws://127.0.0.1:${address.port}${E2E_SOCKET_PATH}`;
        const liveSocket = yield* Effect.promise(() =>
          connectEncryptedDevice(url, lostPhoneKey, serverKey),
        );
        const ready = yield* Effect.promise(() => liveSocket.control("ready"));
        expect(ready).toMatchObject({ t: "ready", deviceId: lostPhone.id });

        // Remove the lost phone via the RPC as the Mac owner.
        const ownerRpc = yield* makeRpcClient({
          store,
          session: desktopOwnerSession,
          provenance: directLoopback,
        });
        expect(yield* ownerRpc[WS_METHODS.e2eDevicesRemove]({ id: lostPhone.id })).toEqual({
          removed: true,
        });

        // Live encrypted session closes immediately with device-removed and fires invalidation.
        const closeControl = yield* Effect.promise(() => liveSocket.control("close"));
        expect(closeControl?.reason).toBe("device-removed");
        expect(yield* Effect.promise(() => liveSocket.closed)).toBe(1000);
        expect(yield* Deferred.await(invalidated)).toBe(lostPhone.id);

        // Reconnecting with the removed key is refused.
        const reconnect = yield* Effect.promise(() =>
          connectEncryptedDevice(url, lostPhoneKey, serverKey),
        );
        const refused = yield* Effect.promise(() => reconnect.control("close"));
        expect(refused?.reason).toBe("device-unknown");
        expect(yield* Effect.promise(() => reconnect.closed)).toBe(1000);
      } finally {
        lostPhoneKey.close();
      }
    }),
  ),
);

it.live("marks current and refuses self-removal over live main and session E2E sockets", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const tables = new HalfOpenTables();
      const ownerLoginSession = {
        sessionId: AuthSessionId.make("cloud-connect-owner-phone"),
        subject: "cloud-connect",
        method: "dpop-access-token" as const,
        proofKeyThumbprint: "owner-phone-dpop",
        scopes: AuthAdministrativeScopes,
      };
      const route = HttpRouter.add(
        "GET",
        E2E_SOCKET_PATH,
        serveE2eSocket({
          tables,
          peerKind: () => "remote",
          authenticateSession: () =>
            Effect.succeed({
              session: ownerLoginSession,
              invalidated: Effect.never,
            }),
          serveRpc: (context, socket) =>
            Effect.gen(function* () {
              const store = yield* Devices.E2eDeviceStore;
              const e2eRequestSession = yield* Effect.serviceOption(E2eRequestSession);
              const session = toRpcSession(context);
              const scopes =
                context.session !== undefined ? context.scopes : AuthAdministrativeScopes;
              const rpcSession = { ...session, scopes };
              const handlers = e2eRpcGroup.toLayer({
                [WS_METHODS.e2eDevicesList]: () =>
                  listE2eDevices({
                    store,
                    session: rpcSession,
                    directOwner: true,
                    devicePublicKey: Option.getOrUndefined(e2eRequestSession)?.devicePublicKey,
                  }),
                [WS_METHODS.e2eDevicesRemove]: (payload) =>
                  removeE2eDevice(payload, {
                    store,
                    session: rpcSession,
                    directOwner: true,
                    devicePublicKey: Option.getOrUndefined(e2eRequestSession)?.devicePublicKey,
                  }),
              });
              const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
              yield* RpcServer.make(e2eRpcGroup).pipe(
                Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes, true))),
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
            }).pipe(Effect.provide(RpcSerialization.layerJson), Effect.scoped),
        }),
      );
      const core = Enrollment.layer.pipe(
        Layer.provideMerge(Devices.layer.pipe(Layer.provide(Secrets.layer))),
      );
      const services = yield* Layer.build(
        HttpRouter.serve(route, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.provideMerge(core),
          Layer.provideMerge(
            NodeHttpServer.layer(() => NodeHttp.createServer(), {
              port: 0,
              host: "127.0.0.1",
            }),
          ),
          Layer.provideMerge(
            Layer.mergeAll(
              Config.layerTest(process.cwd(), { prefix: "t3-e2e-devices-kinds-" }).pipe(
                Layer.provide(NodeServices.layer),
              ),
              NodeServices.layer,
              Layer.succeed(Environment.ServerEnvironment, {
                getEnvironmentId: Effect.succeed(environmentId),
                getDescriptor: Effect.die("unused"),
              }),
            ),
          ),
        ),
      );
      const address = Context.get(services, HttpServer.HttpServer).address;
      if (!("port" in address)) return yield* Effect.die("Expected TCP address.");
      const store = Context.get(services, Devices.E2eDeviceStore);
      const serverKey = yield* store.withIdentity((identity) => identity.publicKey());
      const url = `ws://127.0.0.1:${address.port}${E2E_SOCKET_PATH}`;

      const mainPhoneKey = newIdentity();
      const sessionPhoneKey = newIdentity();
      const spareMacKey = newIdentity();
      try {
        const mainPhone = yield* store.addDevice(
          mainPhoneKey.publicKey(),
          { label: "Main iPhone", kind: "ios", enrolledVia: "qr" },
          { hasLiveGrant: () => false },
        );
        const spareMac = yield* store.addDevice(
          spareMacKey.publicKey(),
          { label: "Spare Mac", kind: "desktop", enrolledVia: "key" },
          { hasLiveGrant: () => false },
        );

        // 1. Live "main" socket: enrolled device reconnects directly (subject `e2e-device:<id>`).
        const mainSocket = yield* Effect.promise(() =>
          connectEncryptedDevice(url, mainPhoneKey, serverKey),
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => mainSocket.close()));
        const mainReady = yield* Effect.promise(() => mainSocket.control("ready"));
        expect(mainReady).toMatchObject({ t: "ready", deviceId: mainPhone.id });
        if (!mainSocket.rpcSocket) return yield* Effect.die("Expected main RPC socket.");

        const makeE2eSocketLayer = (rpcSocket: Socket.Socket) =>
          RpcClient.layerProtocolSocket().pipe(
            Layer.provide(Layer.succeed(Socket.Socket, rpcSocket)),
            Layer.provide(RpcSerialization.layerJson),
          );

        yield* Effect.gen(function* () {
          const mainClient = yield* RpcClient.make(e2eRpcGroup);
          const listedOnMain = yield* mainClient[WS_METHODS.e2eDevicesList]({});
          expect(
            listedOnMain.devices.map((device) => ({ id: device.id, current: device.current })),
          ).toEqual([
            { id: mainPhone.id, current: true },
            { id: spareMac.id, current: false },
          ]);
          const mainSelfRemove = yield* mainClient[WS_METHODS.e2eDevicesRemove]({
            id: mainPhone.id,
          }).pipe(Effect.flip);
          expect(mainSelfRemove).toMatchObject({
            _tag: "E2eDeviceError",
            message: "You cannot remove the current device.",
          });
        }).pipe(Effect.provide(makeE2eSocketLayer(mainSocket.rpcSocket)), Effect.scoped);

        // 2. Live "session" socket: T3 Connect login (`subject: "cloud-connect"`) carried over E2E.
        const sessionSocket = yield* Effect.promise(() =>
          connectEncryptedDevice(url, sessionPhoneKey, serverKey, {
            session: { url: "/ws?wsTicket=fixture", dpop: "fixture-dpop" },
          }),
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => sessionSocket.close()));
        const sessionReady = yield* Effect.promise(() => sessionSocket.control("ready"));
        expect(sessionReady).toMatchObject({ t: "ready", deviceId: "session" });
        if (!sessionSocket.rpcSocket) return yield* Effect.die("Expected session RPC socket.");

        // Enroll the phone's public key so the device list contains this phone's E2E key.
        const sessionPhone = yield* store.addDevice(
          sessionPhoneKey.publicKey(),
          { label: "Owner T3 Connect iPhone", kind: "ios", enrolledVia: "qr" },
          { hasLiveGrant: () => false },
        );

        yield* Effect.gen(function* () {
          const sessionClient = yield* RpcClient.make(e2eRpcGroup);
          const listedOnSession = yield* sessionClient[WS_METHODS.e2eDevicesList]({});
          expect(
            listedOnSession.devices.map((device) => ({
              id: device.id,
              current: device.current,
            })),
          ).toEqual([
            { id: mainPhone.id, current: false },
            { id: spareMac.id, current: false },
            { id: sessionPhone.id, current: true },
          ]);

          const sessionSelfRemove = yield* sessionClient[WS_METHODS.e2eDevicesRemove]({
            id: sessionPhone.id,
          }).pipe(Effect.flip);
          expect(sessionSelfRemove).toMatchObject({
            _tag: "E2eDeviceError",
            message: "You cannot remove the current device.",
          });

          // Removing a different device from the session socket still works.
          expect(yield* sessionClient[WS_METHODS.e2eDevicesRemove]({ id: spareMac.id })).toEqual({
            removed: true,
          });
        }).pipe(Effect.provide(makeE2eSocketLayer(sessionSocket.rpcSocket)), Effect.scoped);
      } finally {
        mainPhoneKey.close();
        sessionPhoneKey.close();
        spareMacKey.close();
      }
    }),
  ),
);
