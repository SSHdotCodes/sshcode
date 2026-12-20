// View grants (amendments A-E15a). The grant rules run against a TestClock and
// a fake device store; the socket rules run against the real E2E socket.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthStandardClientScopes,
  AuthOwnerConnectScopes,
  AuthSessionId,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import { NoiseIdentity } from "@t3tools/shared/e2e/noise";
import type { RequestHead } from "@t3tools/shared/e2e/streams";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpServerRequest } from "effect/http";

import * as OwnerKeys from "../auth/TrustedOwnerKeys.ts";
import { canUseOwnerBrowser } from "../preview/OwnerMediaRoute.ts";

// The wildcard handlers' dispatch functions, as the server loads them.
import "../device/DeviceHubProxy.ts";
import "../preview/ServerBrowserStream.ts";
import * as Channels from "./E2eChannels.ts";
import * as Devices from "./E2eDeviceStore.ts";
import {
  E2eChannelGrants,
  type ChannelGrant,
  type SessionLogin,
  toRpcSession,
  type ChannelTarget,
  type E2eSessionContext,
} from "./E2eSocket.ts";

const primitives = nodeNoisePrimitives;

const newIdentity = () => {
  const raw = primitives.randomBytes(32);
  try {
    return new NoiseIdentity(primitives, raw);
  } finally {
    raw.fill(0);
  }
};
const b64 = (key: Uint8Array) => Buffer.from(key).toString("base64");
const newKey = () => b64(newIdentity().publicKey());

// --- Fake device store ------------------------------------------------------------

const serverIdentity = newIdentity();

interface FakeStore {
  readonly devices: Devices.Device[];
  readonly changes: PubSub.PubSub<Devices.DeviceChange>;
}

const device = (id: string, kind: Devices.Device["kind"] = "ios", codeOrigin?: string) => {
  const identity = newIdentity();
  const entry = {
    id,
    publicKey: Buffer.from(identity.publicKey()).toString("base64url"),
    label: `Fixture ${id}`,
    kind,
    ...(codeOrigin ? { codeOrigin } : {}),
    enrolledAt: "2026-11-29T00:00:00.000Z",
    enrolledVia: "key",
  } as Devices.Device;
  return { entry, identity };
};

const withGrants = <A, E>(
  body: (grants: E2eChannelGrants["Service"], store: FakeStore) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const store: FakeStore = {
      devices: [device("phone-a").entry, device("phone-b").entry],
      changes: yield* PubSub.unbounded<Devices.DeviceChange>(),
    };
    const fake = Layer.mock(Devices.E2eDeviceStore)({
      state: Effect.sync(
        () =>
          ({
            status: "normal",
            require: false,
            document: { devices: store.devices },
          }) as unknown as Effect.Success<Devices.E2eDeviceStore["Service"]["state"]>,
      ),
      changes: Stream.fromPubSub(store.changes),
      withIdentity: (use) => Effect.sync(() => use(serverIdentity)),
      findDevice: (key) =>
        Effect.sync(() =>
          store.devices.find((each) =>
            primitives.equal(Buffer.from(each.publicKey, "base64url"), key),
          ),
        ),
    });
    // Built in the test's scope: the service's change loop lives as long as the test.
    const context = yield* Layer.build(fake);
    const grants = yield* Channels.make.pipe(
      Effect.provideService(Devices.E2eDeviceStore, Context.get(context, Devices.E2eDeviceStore)),
    );
    // Let the change loop make its first pull (the subscription) before the test publishes.
    for (let turn = 0; turn < 5; turn++) yield* Effect.yieldNow;
    return yield* body(grants, store);
  }).pipe(Effect.scoped);

let sockets = 0;
const sessionOf = (
  deviceId: string,
  scopes: ReadonlyArray<AuthEnvironmentScope> = AuthStandardClientScopes,
): E2eSessionContext => ({
  deviceId,
  devicePublicKey: new Uint8Array(32),
  device: { id: deviceId } as Devices.Device,
  socketId: `socket-${++sockets}`,
  subject: `e2e-device:${deviceId}`,
  scopes,
  connectedAt: DateTime.makeUnsafe(0),
  client: { surface: "mobile", appVersion: "fixture" },
});

const preview = (tabId = "tab-1", interactive = false): ChannelTarget => ({
  kind: "preview",
  threadId: "thread-1",
  tabId,
  interactive,
});
const hubDevice = (interactive = true, serial = "UDID-1"): ChannelTarget => ({
  kind: "device",
  device: serial,
  interactive,
});

const mint = (
  grants: E2eChannelGrants["Service"],
  session: E2eSessionContext,
  key: string,
  target: unknown,
) => Effect.map(grants.request(session, { t: "channel", key, target }), (reply) => reply!);

/** Opens one channel socket's lease in its own scope; close the scope to close the socket. */
const openSocket = (grants: E2eChannelGrants["Service"], key: string) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const opened = yield* grants
      .open(new Uint8Array(Buffer.from(key, "base64")))
      .pipe(Scope.provide(scope));
    return { opened, close: Scope.close(scope, Exit.void) };
  });

/** Lets the change loop and the waiter run, then reads whether `revoked` resolved. */
const isRevoked = (grant: ChannelGrant) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(grant.revoked);
    for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
    return fiber.pollUnsafe() !== undefined;
  });

const opened = (result: Effect.Success<ReturnType<typeof openSocket>>) => {
  if (result.opened.kind !== "open") throw new Error(`refused: ${result.opened.reason}`);
  return result.opened.grant;
};

const thumbprint = "test-phone-owner-thumbprint-123456789";
const phone = (
  id: string,
  proofKeyThumbprint = thumbprint,
  invalidated: Effect.Effect<void> = Effect.never,
) => {
  const login: SessionLogin = {
    session: {
      sessionId: AuthSessionId.make(id),
      subject: "cloud-connect",
      method: "dpop-access-token",
      proofKeyThumbprint,
      scopes: AuthOwnerConnectScopes,
    },
    invalidated,
  };
  const { device: _, ...base } = sessionOf(id, login.session.scopes);
  const context = { ...base, session: login.session, subject: login.session.subject };
  return { login, context };
};
const withOwnerPhone = (
  body: (grants: E2eChannelGrants["Service"]) => Effect.Effect<void, never, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs
      .makeTempDirectoryScoped({ prefix: "preview-owner-" })
      .pipe(Effect.orDie);
    yield* Effect.addFinalizer(() => Effect.sync(OwnerKeys.resetTrustedOwnerKeysForTest));
    OwnerKeys.loadTrustedOwnerKeys(directory + "/keys.json");
    const { code } = OwnerKeys.startOwnerPhonePairing();
    expect(
      OwnerKeys.claimOwnerPhonePairing(
        thumbprint,
        OwnerKeys.ownerPhonePairingProof(code, thumbprint),
      ),
    ).toBe("trusted");
    yield* withGrants(body);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("only the encrypted, trusted phone login may mint a preview, never a device view", () =>
  withOwnerPhone((grants) =>
    Effect.gen(function* () {
      const { login, context } = phone("session-a");
      const other = phone("session-b", "untrusted-cloud-connect-thumbprint-000");
      const key = newKey();
      const message = { t: "channel", key, target: preview() };
      expect((yield* grants.request(context, message))?.t).toBe("channel-refused");
      expect((yield* grants.request(other.context, message, other.login))?.t).toBe(
        "channel-refused",
      );
      expect((yield* grants.request(context, { ...message, target: hubDevice() }, login))?.t).toBe(
        "channel-refused",
      );
      expect((yield* grants.request(context, message, login))?.t).toBe("channel-ok");
      const grant = opened(yield* openSocket(grants, key));
      expect(grant.scopes).toEqual([AuthOrchestrationReadScope]);
      const request = HttpServerRequest.fromWeb(
        new Request("https://relay.test/api/preview-stream/ws", {
          headers: { "x-t3-relay-route": "proxy" },
        }),
      );
      expect(canUseOwnerBrowser(grant.login!.session, request)).toBe(false);
      expect(canUseOwnerBrowser(grant.login!.session, request, { encrypted: true })).toBe(true);
      expect(
        canUseOwnerBrowser(toRpcSession(sessionOf("phone-a")), request, { encrypted: true }),
      ).toBe(false);
      const another = phone("session-c");
      expect((yield* grants.request(another.context, message, another.login))?.reason).toBe("key");
      yield* grants.request(another.context, { t: "channel-end", key }, another.login);
      expect(grants.has(Buffer.from(key, "base64"))).toBe(true);
      yield* grants.request(context, { t: "channel-end", key }, login);
      yield* grant.revoked;
    }),
  ),
);

it.effect("a phone's login revocation and main socket grace deadline close active grants", () =>
  withOwnerPhone((grants) =>
    Effect.gen(function* () {
      const invalidated = yield* Deferred.make<void>();
      const start = Effect.fnUntraced(function* (id: string) {
        const { context, login } = phone(id, thumbprint, Deferred.await(invalidated));
        const key = newKey();
        yield* grants.request(context, { t: "channel", key, target: preview() }, login);
        const grant = opened(yield* openSocket(grants, key));
        yield* grants.sessionClosed(context.socketId);
        return { grant, key };
      });
      const first = yield* start("first");
      yield* TestClock.adjust(Channels.MINTING_SESSION_GRACE_MS - 1);
      expect(grants.has(Buffer.from(first.key, "base64"))).toBe(true);
      yield* TestClock.adjust(1);
      yield* first.grant.revoked;
      expect((yield* openSocket(grants, first.key)).opened.kind).toBe("refused");
      const second = yield* start("second");
      yield* Deferred.succeed(invalidated, undefined);
      yield* second.grant.revoked;
      expect((yield* openSocket(grants, second.key)).opened.kind).toBe("refused");
    }),
  ),
);

it.effect("separate logins of one trusted phone share the grant and socket caps", () =>
  withOwnerPhone((grants) =>
    Effect.gen(function* () {
      for (let index = 0; index <= Channels.MAX_GRANTS_PER_DEVICE; index++) {
        const { context, login } = phone("session-" + index);
        const key = newKey();
        const reply = yield* grants.request(
          context,
          { t: "channel", key, target: preview() },
          login,
        );
        if (index === Channels.MAX_GRANTS_PER_DEVICE) {
          expect(reply?.reason).toBe("limit");
          break;
        }
        expect(reply?.t).toBe("channel-ok");
        if (index < 2) {
          for (let i = 0; i < Channels.MAX_SOCKETS_PER_GRANT; i++)
            opened(yield* openSocket(grants, key));
        }
        expect((yield* openSocket(grants, key)).opened.kind).toBe("refused");
      }
    }),
  ),
);

// --- Mint ------------------------------------------------------------------------------

it.effect("a grant without the read scope is refused (a session that may not watch)", () =>
  withGrants((grants) =>
    Effect.gen(function* () {
      const session = sessionOf("phone-a", [AuthPreviewOperateScope]);
      const key = newKey();
      expect(yield* mint(grants, session, key, preview())).toEqual({
        t: "channel-refused",
        key,
        reason: "scope",
      });
      expect(grants.has(Buffer.from(key, "base64"))).toBe(false);
    }),
  ),
);

it.effect(
  "an interactive grant without the operate scope is refused (watch-only session drives)",
  () =>
    withGrants((grants) =>
      Effect.gen(function* () {
        const watcher = sessionOf("phone-a", [AuthOrchestrationReadScope]);
        expect((yield* mint(grants, watcher, newKey(), preview("tab-1", true))).reason).toBe(
          "scope",
        );
        expect((yield* mint(grants, watcher, newKey(), hubDevice(true))).reason).toBe("scope");
        // Preview operate does not drive a device, orchestration operate does not drive a preview.
        const previewOnly = sessionOf("phone-a", [
          AuthOrchestrationReadScope,
          AuthPreviewOperateScope,
        ]);
        expect((yield* mint(grants, previewOnly, newKey(), hubDevice(true))).reason).toBe("scope");
        const deviceOnly = sessionOf("phone-a", [
          AuthOrchestrationReadScope,
          AuthOrchestrationOperateScope,
        ]);
        expect((yield* mint(grants, deviceOnly, newKey(), preview("tab-1", true))).reason).toBe(
          "scope",
        );
        // Control: watching needs read only.
        expect((yield* mint(grants, watcher, newKey(), preview())).t).toBe("channel-ok");
      }),
    ),
);

it.effect(
  "a watch grant carries read only; an interactive one adds only its route's operate scope",
  () =>
    withGrants((grants) =>
      Effect.gen(function* () {
        const session = sessionOf("phone-a");
        const watch = newKey();
        const drive = newKey();
        const hub = newKey();
        yield* mint(grants, session, watch, preview());
        yield* mint(grants, session, drive, preview("tab-1", true));
        yield* mint(grants, session, hub, hubDevice(true));
        expect(opened(yield* openSocket(grants, watch)).scopes).toEqual([
          AuthOrchestrationReadScope,
        ]);
        expect(opened(yield* openSocket(grants, drive)).scopes).toEqual([
          AuthOrchestrationReadScope,
          AuthPreviewOperateScope,
        ]);
        expect(opened(yield* openSocket(grants, hub)).scopes).toEqual([
          AuthOrchestrationReadScope,
          AuthOrchestrationOperateScope,
        ]);
      }),
    ),
);

it.effect(
  "keyPub equal to the Mac's key, an enrolled key or another device's grant is refused",
  () =>
    withGrants((grants, store) =>
      Effect.gen(function* () {
        const session = sessionOf("phone-a");
        const serverKey = b64(serverIdentity.publicKey());
        expect((yield* mint(grants, session, serverKey, preview())).reason).toBe("key");
        // An enrolled device key, its own or another device's: a grant would let it skip the device check.
        const enrolled = Buffer.from(store.devices[1]!.publicKey, "base64url").toString("base64");
        expect((yield* mint(grants, session, enrolled, preview())).reason).toBe("key");
        const ownKey = Buffer.from(store.devices[0]!.publicKey, "base64url").toString("base64");
        expect((yield* mint(grants, session, ownKey, preview())).reason).toBe("key");
        // Another device's grant key.
        const theirs = newKey();
        expect((yield* mint(grants, sessionOf("phone-b"), theirs, preview())).t).toBe("channel-ok");
        expect((yield* mint(grants, session, theirs, preview())).reason).toBe("key");
        // Malformed keys and targets.
        expect((yield* mint(grants, session, "not-a-key", preview())).reason).toBe("key");
        expect((yield* mint(grants, session, b64(new Uint8Array(31)), preview())).reason).toBe(
          "key",
        );
        expect((yield* mint(grants, session, newKey(), { kind: "terminal" })).reason).toBe(
          "target",
        );
        expect(
          (yield* mint(grants, session, newKey(), { kind: "preview", threadId: "t", tabId: "" }))
            .reason,
        ).toBe("target");
      }),
    ),
);

it.effect("the ninth grant of a device is refused; another device still mints", () =>
  withGrants((grants) =>
    Effect.gen(function* () {
      const session = sessionOf("phone-a");
      for (let index = 0; index < 8; index++) {
        expect((yield* mint(grants, session, newKey(), preview(`tab-${index}`))).t).toBe(
          "channel-ok",
        );
      }
      expect((yield* mint(grants, session, newKey(), preview("tab-9"))).reason).toBe("limit");
      expect((yield* mint(grants, sessionOf("phone-b"), newKey(), preview())).t).toBe("channel-ok");
      // Expired grants free their slot.
      yield* TestClock.adjust("61 seconds");
      expect((yield* mint(grants, session, newKey(), preview("tab-9"))).t).toBe("channel-ok");
    }),
  ),
);

// --- Expiry and renewal ------------------------------------------------------------------

it.effect("an unused grant expires after 60 s, and channel-ok says so", () =>
  withGrants((grants) =>
    Effect.gen(function* () {
      const key = newKey();
      const reply = yield* mint(grants, sessionOf("phone-a"), key, preview());
      expect(reply).toEqual({ t: "channel-ok", key, expiresIn: 60 });
      yield* TestClock.adjust("60 seconds");
      expect((yield* openSocket(grants, key)).opened).toEqual({
        kind: "refused",
        reason: "grant-expired",
      });
    }),
  ),
);

it.effect("a grant expires 60 s after its last socket closed, not while one is open", () =>
  withGrants((grants) =>
    Effect.gen(function* () {
      const key = newKey();
      yield* mint(grants, sessionOf("phone-a"), key, preview());
      const first = yield* openSocket(grants, key);
      opened(first);
      // An open socket keeps the grant usable however long it lasts.
      yield* TestClock.adjust("10 minutes");
      const retry = yield* openSocket(grants, key);
      opened(retry);
      yield* retry.close;
      yield* first.close;
      yield* TestClock.adjust("59 seconds");
      const again = yield* openSocket(grants, key);
      opened(again);
      yield* again.close;
      yield* TestClock.adjust("60 seconds");
      expect((yield* openSocket(grants, key)).opened.kind).toBe("refused");
    }),
  ),
);

it.effect("main session closed 130 s: new sockets refused, open ones continue", () =>
  withGrants((grants) =>
    Effect.gen(function* () {
      const session = sessionOf("phone-a");
      const key = newKey();
      yield* mint(grants, session, key, preview());
      const live = yield* openSocket(grants, key);
      const grant = opened(live);
      yield* grants.sessionClosed(session.socketId);
      yield* TestClock.adjust("119 seconds");
      const early = yield* openSocket(grants, key);
      opened(early);
      yield* early.close;
      yield* TestClock.adjust("11 seconds");
      expect((yield* openSocket(grants, key)).opened).toEqual({
        kind: "refused",
        reason: "grant-expired",
      });
      expect(yield* isRevoked(grant)).toBe(false);
    }),
  ),
);

it.effect("a grant is refused at 12 hours even with a socket open", () =>
  withGrants((grants) =>
    Effect.gen(function* () {
      const key = newKey();
      yield* mint(grants, sessionOf("phone-a"), key, preview());
      opened(yield* openSocket(grants, key));
      yield* TestClock.adjust("12 hours");
      expect((yield* openSocket(grants, key)).opened.kind).toBe("refused");
    }),
  ),
);

it.effect("renew from a reconnected main session keeps the grant and its open sockets", () =>
  withGrants((grants) =>
    Effect.gen(function* () {
      const first = sessionOf("phone-a");
      const key = newKey();
      yield* mint(grants, first, key, preview());
      const live = yield* openSocket(grants, key);
      const grant = opened(live);
      yield* grants.sessionClosed(first.socketId);
      yield* TestClock.adjust("100 seconds");
      const reconnected = sessionOf("phone-a");
      expect((yield* mint(grants, reconnected, key, preview())).t).toBe("channel-ok");
      // The old session's 120 s no longer apply: the new one minted it.
      yield* TestClock.adjust("100 seconds");
      opened(yield* openSocket(grants, key));
      expect(yield* isRevoked(grant)).toBe(false);
    }),
  ),
);

it.effect("renew with another target, or from another device, is refused", () =>
  withGrants((grants) =>
    Effect.gen(function* () {
      const key = newKey();
      yield* mint(grants, sessionOf("phone-a"), key, preview("tab-1"));
      expect((yield* mint(grants, sessionOf("phone-a"), key, preview("tab-2"))).reason).toBe("key");
      expect((yield* mint(grants, sessionOf("phone-a"), key, preview("tab-1", true))).reason).toBe(
        "key",
      );
      expect((yield* mint(grants, sessionOf("phone-b"), key, preview("tab-1"))).reason).toBe("key");
      // The grant still covers its own target only.
      const grant = opened(yield* openSocket(grants, key));
      expect(yield* grant.allows(previewHead("tab-1"))).toBe(true);
      expect(yield* grant.allows(previewHead("tab-2"))).toBe(false);
    }),
  ),
);

it.effect("after grant-expired the document asks again with the same key and it opens", () =>
  withGrants((grants) =>
    Effect.gen(function* () {
      const key = newKey();
      yield* mint(grants, sessionOf("phone-a"), key, preview());
      yield* TestClock.adjust("2 minutes");
      expect((yield* openSocket(grants, key)).opened.kind).toBe("refused");
      expect((yield* mint(grants, sessionOf("phone-a"), key, preview())).t).toBe("channel-ok");
      opened(yield* openSocket(grants, key));
    }),
  ),
);

// --- Limits --------------------------------------------------------------------------------

it.effect("eight sockets per grant; the seventeenth channel socket of a device is refused", () =>
  withGrants((grants) =>
    Effect.gen(function* () {
      const session = sessionOf("phone-a");
      const [one, two, three] = [newKey(), newKey(), newKey()];
      yield* mint(grants, session, one, preview("tab-1"));
      yield* mint(grants, session, two, preview("tab-2"));
      yield* mint(grants, session, three, preview("tab-3"));
      for (let index = 0; index < 8; index++) opened(yield* openSocket(grants, one));
      expect((yield* openSocket(grants, one)).opened.kind).toBe("refused");
      const held = [];
      for (let index = 0; index < 8; index++) held.push(yield* openSocket(grants, two));
      held.forEach(opened);
      // Sixteen open on the device: the seventeenth is refused under any of its grants.
      expect((yield* openSocket(grants, three)).opened).toEqual({
        kind: "refused",
        reason: "server-error",
      });
      // Another device is not affected.
      const other = newKey();
      yield* mint(grants, sessionOf("phone-b"), other, preview());
      opened(yield* openSocket(grants, other));
      // A socket closing frees its place.
      yield* held[0]!.close;
      opened(yield* openSocket(grants, three));
    }),
  ),
);

// --- Revocation ------------------------------------------------------------------------------

it.effect(
  "device removal, identity reset and channel-end revoke grants and their open sockets",
  () =>
    withGrants((grants, store) =>
      Effect.gen(function* () {
        const a = sessionOf("phone-a");
        const b = sessionOf("phone-b");
        const [removed, ended, kept, reset] = [newKey(), newKey(), newKey(), newKey()];
        yield* mint(grants, a, removed, preview("tab-1"));
        yield* mint(grants, b, ended, preview("tab-2"));
        yield* mint(grants, b, kept, preview("tab-3"));
        const removedGrant = opened(yield* openSocket(grants, removed));
        const endedGrant = opened(yield* openSocket(grants, ended));
        const keptGrant = opened(yield* openSocket(grants, kept));

        yield* PubSub.publish(store.changes, {
          t: "devices-changed",
          change: "removed",
          label: "Fixture phone-a",
          at: "2026-11-29T00:00:00.000Z",
          deviceId: "phone-a",
        });
        yield* Effect.yieldNow;
        expect(yield* isRevoked(removedGrant)).toBe(true);
        expect(grants.has(Buffer.from(removed, "base64"))).toBe(false);
        expect(yield* isRevoked(keptGrant)).toBe(false);

        // channel-end from another device's session changes nothing; from its own, it revokes.
        yield* grants.request(a, { t: "channel-end", key: ended });
        expect(yield* isRevoked(endedGrant)).toBe(false);
        expect(yield* grants.request(b, { t: "channel-end", key: ended })).toBeUndefined();
        expect(yield* isRevoked(endedGrant)).toBe(true);
        expect((yield* openSocket(grants, ended)).opened.kind).toBe("refused");

        yield* mint(grants, b, reset, preview("tab-4"));
        const resetGrant = opened(yield* openSocket(grants, reset));
        yield* PubSub.publish(store.changes, {
          t: "devices-changed",
          change: "reset",
          label: "",
          at: "2026-11-29T00:00:00.000Z",
        });
        yield* Effect.yieldNow;
        expect(yield* isRevoked(keptGrant)).toBe(true);
        expect(yield* isRevoked(resetGrant)).toBe(true);
      }),
    ),
);

it.effect("removing a web device's origin revokes that device's grants only", () =>
  withGrants((grants, store) =>
    Effect.gen(function* () {
      store.devices.push(device("browser", "web", "https://app.example").entry);
      const web = newKey();
      const phone = newKey();
      yield* mint(grants, sessionOf("browser"), web, preview());
      yield* mint(grants, sessionOf("phone-a"), phone, preview());
      const webGrant = opened(yield* openSocket(grants, web));
      const phoneGrant = opened(yield* openSocket(grants, phone));
      yield* PubSub.publish(store.changes, {
        t: "devices-changed",
        change: "web-origin-removed",
        label: "https://app.example",
        at: "2026-11-29T00:00:00.000Z",
      });
      yield* Effect.yieldNow;
      expect(yield* isRevoked(webGrant)).toBe(true);
      expect(yield* isRevoked(phoneGrant)).toBe(false);
    }),
  ),
);

// --- Stream 1 against the target ----------------------------------------------------------------

const previewHead = (tabId: string, query = "", threadId = "thread-1"): RequestHead => ({
  m: "GET",
  p: `/api/preview-stream/ws?threadId=${threadId}&tabId=${tabId}${query}`,
  h: [],
  ws: true,
});
const hub = (path: string, ws = false): RequestHead => ({
  m: "GET",
  p: `/api/device-hub${path}`,
  h: [],
  ws,
});

it.effect("a preview grant allows its own tab's socket only, and any size", () =>
  Effect.gen(function* () {
    const watch = preview("tab-1");
    const allows = (head: RequestHead) => Channels.channelRequestAllowed(watch, head);
    expect(yield* allows(previewHead("tab-1"))).toBe(true);
    // Resize: new width and height under the same grant.
    expect(yield* allows(previewHead("tab-1", "&maxWidth=390&maxHeight=844&quality=60"))).toBe(
      true,
    );
    expect(yield* allows(previewHead("tab-1", "&maxWidth=1280"))).toBe(true);
    // Another tab or thread of the same project.
    expect(yield* allows(previewHead("tab-2"))).toBe(false);
    expect(yield* allows(previewHead("tab-1", "", "thread-2"))).toBe(false);
    // A second tabId the route would ignore.
    expect(yield* allows(previewHead("tab-1", "&tabId=tab-2"))).toBe(false);
    // Driving under a watch grant.
    expect(yield* allows(previewHead("tab-1", "&interactive=1"))).toBe(false);
    expect(yield* allows(previewHead("tab-1", "&interactive=true"))).toBe(false);
    expect(yield* allows(previewHead("tab-1", "&interactive=false"))).toBe(true);
    // Not a socket, or a main-session route.
    expect(yield* allows({ ...previewHead("tab-1"), ws: false })).toBe(false);
    expect(
      yield* allows({
        m: "GET",
        p: "/api/preview-stream/download?threadId=thread-1&tabId=tab-1",
        h: [],
        ws: false,
      }),
    ).toBe(false);
    expect(yield* allows({ m: "GET", p: "/api/orchestration/threads", h: [], ws: false })).toBe(
      false,
    );
    expect(yield* allows({ ...previewHead("tab-1"), m: "POST" })).toBe(false);
    // Non-canonical path forms never reach the match.
    expect(
      yield* allows({
        ...previewHead("tab-1"),
        p: "/api/preview-stream/./ws?threadId=thread-1&tabId=tab-1",
      }),
    ).toBe(false);
    // An interactive grant may drive.
    expect(
      yield* Channels.channelRequestAllowed(
        preview("tab-1", true),
        previewHead("tab-1", "&interactive=1"),
      ),
    ).toBe(true);
  }),
);

// The streams of an iOS device view (DeviceStreamWebView): video, the Duo panels,
// the input socket and the event log.
const iosView = [
  hub("/vendor/serve-sim/helper/UDID-1/stream.avcc"),
  hub("/vendor/serve-sim/helper/UDID-1/panel/1/stream.avcc"),
  hub("/vendor/serve-sim/helper/UDID-1/panel/3/stream.avcc"),
  hub("/vendor/serve-sim/helper/ws?device=UDID-1", true),
  hub("/vendor/serve-sim/api/event-log/events?device=UDID-1"),
];

it.effect("a device grant allows every stream of its device and nothing of another", () =>
  Effect.gen(function* () {
    const drive = hubDevice(true);
    for (const head of iosView)
      expect(yield* Channels.channelRequestAllowed(drive, head)).toBe(true);
    expect(
      yield* Channels.channelRequestAllowed(
        drive,
        hub("/vendor/serve-sim/helper/UDID-1/stream.mjpeg"),
      ),
    ).toBe(true);
    expect(
      yield* Channels.channelRequestAllowed(drive, hub("/vendor/serve-emu/ws?device=UDID-1", true)),
    ).toBe(true);
    // Another serial, another host, or the same serial on another host.
    expect(
      yield* Channels.channelRequestAllowed(
        drive,
        hub("/vendor/serve-sim/helper/UDID-2/stream.avcc"),
      ),
    ).toBe(false);
    expect(
      yield* Channels.channelRequestAllowed(
        drive,
        hub("/vendor/serve-sim/helper/ws?device=UDID-2", true),
      ),
    ).toBe(false);
    expect(
      yield* Channels.channelRequestAllowed(
        drive,
        hub("/vendor/serve-sim/helper/UDID-1/stream.avcc?hostId=other-mac"),
      ),
    ).toBe(false);
    expect(
      yield* Channels.channelRequestAllowed(
        { ...drive, hostId: "other-mac" } as ChannelTarget,
        hub("/vendor/serve-sim/helper/UDID-1/stream.avcc?hostId=other-mac"),
      ),
    ).toBe(true);
    // Main-session device routes never ride a channel.
    expect(
      yield* Channels.channelRequestAllowed(
        drive,
        hub("/vendor/serve-sim/api/screenshot?device=UDID-1"),
      ),
    ).toBe(false);
    expect(yield* Channels.channelRequestAllowed(drive, hub("/api/devices"))).toBe(false);
    // A preview socket under a device grant.
    expect(yield* Channels.channelRequestAllowed(drive, previewHead("tab-1"))).toBe(false);
  }),
);

it.effect("a watch-only device grant never reaches the input sockets", () =>
  Effect.gen(function* () {
    const watch = hubDevice(false);
    const [video, , , input, events] = iosView;
    expect(yield* Channels.channelRequestAllowed(watch, video!)).toBe(true);
    expect(yield* Channels.channelRequestAllowed(watch, events!)).toBe(true);
    expect(yield* Channels.channelRequestAllowed(watch, input!)).toBe(false);
    expect(
      yield* Channels.channelRequestAllowed(watch, hub("/vendor/serve-emu/ws?device=UDID-1", true)),
    ).toBe(false);
  }),
);
