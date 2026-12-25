// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalFetch:off globalFetchInEffect:off globalDate:off -- Real Node server and a raw TCP relay; the test client is plain promises and signs its own proofs.
/**
 * Session mode: a client with no enrolled key carries its existing login inside the handshake
 * (`E2eSocket.ts` AUTHORIZE, `E2eSessionLogin.ts`). Each test names the attack or bug it covers.
 * The last one is the proof asked for: what a relay between the client and the Mac can read.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthOwnerConnectScopes,
  type AuthEnvironmentScope,
  type AuthSessionState,
  AuthStandardClientScopes,
  EnvironmentHttpApi,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  sessionGrantsScope,
} from "@t3tools/contracts";
import {
  computeDpopAccessTokenHash,
  computeDpopJwkThumbprint,
  DPOP_HANDSHAKE_CLAIM,
  DPOP_PLAINTEXT_CLAIM,
  type DpopPublicJwk,
} from "@t3tools/shared/dpop";
import { wireFromWebSocket } from "@t3tools/shared/e2e/client/rpcSocket";
import {
  startE2eClient,
  startPreviewChannel,
  type E2eClientEvent,
} from "@t3tools/shared/e2e/client/socket";
import { createClientTrustStore } from "@t3tools/shared/e2e/client/trustStore";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import {
  createNoiseHandshake,
  NoiseIdentity,
  sshCodeNoisePrologue,
} from "@t3tools/shared/e2e/noise";
import {
  createStreamSession,
  type ControlMessage,
  type RequestHead,
  type ResponseHead,
  type StreamClock,
} from "@t3tools/shared/e2e/streams";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as Config from "../config.ts";
import * as OwnerKeys from "../auth/TrustedOwnerKeys.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import { servePreviewChannel } from "../preview/ServerBrowserStream.ts";
import * as Channels from "./E2eChannels.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import { layerTransportSecurity } from "../httpSecurity.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Devices from "./E2eDeviceStore.ts";
import * as Enrollment from "./E2eEnrollment.ts";
import * as E2eRequire from "./E2eRequire.ts";
import * as E2eSessionLogin from "./E2eSessionLogin.ts";
import {
  E2E_SOCKET_PATH,
  E2eSwitch,
  HalfOpenTables,
  serveE2eSocket,
  type E2eSessionContext,
} from "./E2eSocket.ts";

const primitives = nodeNoisePrimitives;
const environmentId = EnvironmentId.make("e2e-session-mode");
const encoder = new TextEncoder();
/** An `inner: allowed` registry entry, standing in for an upload route and a media route. */
const PROBE = "/api/observability/v1/traces";

// --- Server: the real socket, the real login check, one authenticated route ---------------

/** The real `/api/auth/*` handlers, so `/api/auth/session` answers as it does in the app. */
class AuthApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}
const authApi = HttpApiBuilder.layer(AuthApi).pipe(
  Layer.provide(AuthHttp.layer),
  Layer.provide(layerTransportSecurity),
  Layer.provide(AuthHttp.layerAuthenticatedAuth),
  Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
);

const makeServer = Effect.fnUntraced(function* (browser?: ServerBrowser.ServerBrowser["Service"]) {
  const contexts: E2eSessionContext[] = [];
  const switched: string[] = [];
  const uploads: Uint8Array[] = [];
  /** What the server wrote to its log. */
  const logged: string[] = [];
  const probe = HttpRouter.add(
    "POST",
    PROBE,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const session = yield* auth
        .authenticateHttpRequest(request)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (!session) return HttpServerResponse.empty({ status: 401 });
      const body = new Uint8Array(yield* request.arrayBuffer.pipe(Effect.orDie));
      uploads.push(body);
      const media = new URL(request.url, "http://probe.invalid").searchParams.get("media");
      return media === null
        ? HttpServerResponse.jsonUnsafe({
            subject: session.subject,
            sessionId: session.sessionId,
            scopes: session.scopes,
            bodyBytes: body.length,
          })
        : HttpServerResponse.uint8Array(encoder.encode(media), {
            contentType: "application/octet-stream",
          });
    }),
  );
  // Stands in for the RPC socket's upgrade: the check `/ws` runs, answered as a status.
  const plainSocket = HttpRouter.add(
    "GET",
    "/ws",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const session = yield* auth
        .authenticateWebSocketUpgrade(request, "rpc")
        .pipe(Effect.orElseSucceed(() => undefined));
      return HttpServerResponse.empty({ status: session ? 204 : 401 });
    }),
  );
  const socket = Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      yield* router.add(
        "GET",
        E2E_SOCKET_PATH,
        serveE2eSocket({
          tables: new HalfOpenTables(),
          router,
          authenticateSession: E2eSessionLogin.authenticate,
          ...(browser ? { servePreview: (channel) => servePreviewChannel(browser, channel) } : {}),
          serveRpc: (context) =>
            Effect.andThen(
              Effect.sync(() => contexts.push(context)),
              Effect.never,
            ),
        }),
      );
    }),
  );
  const config = Config.layerTest(process.cwd(), { prefix: "t3-e2e-session-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  const devices = Devices.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(Secrets.layer, SqlitePersistence.layerMemory)),
  );
  // The require rule is active, as on a server that mounts the socket.
  const auth = EnvironmentAuth.layer.pipe(
    Layer.provideMerge(E2eRequire.layerActive),
    Layer.provide(Environment.layerIdentity),
    Layer.provideMerge(ServerSettings.layerTest({})),
    Layer.provideMerge(devices),
  );
  const services = yield* Layer.build(
    HttpRouter.serve(Layer.mergeAll(socket, probe, plainSocket, authApi), {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provideMerge(Enrollment.layer),
      Layer.provide(Channels.layer),
      Layer.provide(
        Layer.succeed(E2eSwitch, {
          maybeRun: (deviceId) => Effect.sync(() => switched.push(deviceId)),
        }),
      ),
      Layer.provideMerge(auth),
      Layer.provideMerge(
        NodeHttpServer.layer(() => NodeHttp.createServer(), { port: 0, host: "127.0.0.1" }),
      ),
      Layer.provideMerge(
        Layer.succeed(Environment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.die("Unexpected descriptor request."),
        }),
      ),
      Layer.provideMerge(config),
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(
        Logger.layer([Logger.make(({ message }) => void logged.push(String(message)))], {
          mergeWithExisting: false,
        }),
      ),
    ),
  );
  const address = Context.get(services, HttpServer.HttpServer).address;
  if (!("port" in address)) return yield* Effect.die("Expected a TCP address.");
  const store = Context.get(services, Devices.E2eDeviceStore);
  const serverKey = yield* store
    .withIdentity((identity) => identity.publicKey())
    .pipe(Effect.orDie);
  return {
    port: address.port,
    directory: Context.get(services, Config.ServerConfig).baseDir,
    secretsDir: Context.get(services, Config.ServerConfig).secretsDir,
    auth: Context.get(services, EnvironmentAuth.EnvironmentAuth),
    sessions: Context.get(services, SessionStore.SessionStore),
    store,
    serverKey,
    contexts,
    switched,
    uploads,
    logged,
  };
});

const startServer = makeServer();
type Server = Effect.Success<typeof startServer>;

const withServer = <A>(body: (server: Server) => Effect.Effect<A, never, Scope.Scope>) =>
  Effect.scoped(Effect.flatMap(startServer, body));

const deviceCount = (server: Server) =>
  Effect.map(server.store.state, (state) =>
    state.status === "locked" ? -1 : state.document.devices.length,
  );

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * A login as a T3 Connect client holds it: a session bound to a proof key, and a ticket for
 * the RPC socket. `login` is what such a client puts in message 3 for one handshake.
 */
const issueLogin = (
  server: Server,
  scopes: ReadonlyArray<AuthEnvironmentScope> = AuthStandardClientScopes,
  subject = "fixture-owner",
) =>
  Effect.gen(function* () {
    const key = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = key.publicKey.export({ format: "jwk" }) as DpopPublicJwk;
    const proofKeyThumbprint = computeDpopJwkThumbprint(jwk);
    const session = yield* server.sessions.issue({
      subject,
      method: "dpop-access-token",
      scopes,
      proofKeyThumbprint,
    });
    const { ticket } = yield* server.auth.issueWebSocketTicket(
      { sessionId: session.sessionId, proofKeyThumbprint },
      { use: "rpc" },
    );
    const url = `/ws?wsTicket=${encodeURIComponent(ticket)}`;
    /** A proof of this login's key. The defaults are the encrypted socket's own. */
    const proof = (claims: {
      readonly handshake?: string;
      readonly path?: string;
      readonly port?: number;
      readonly token?: string;
      /** The user chose to connect without encryption. */
      readonly plaintextChosen?: true;
      readonly host?: string;
    }) => {
      const head = base64url({ typ: "dpop+jwt", alg: "ES256", jwk });
      const body = base64url({
        htm: "GET",
        htu: `http://${claims.host ?? "127.0.0.1"}:${claims.port ?? server.port}${claims.path ?? E2E_SOCKET_PATH}`,
        jti: NodeCrypto.randomUUID(),
        iat: Math.floor(Date.now() / 1_000),
        ath: computeDpopAccessTokenHash(claims.token ?? ticket),
        ...(claims.handshake === undefined ? {} : { [DPOP_HANDSHAKE_CLAIM]: claims.handshake }),
        ...(claims.plaintextChosen ? { [DPOP_PLAINTEXT_CLAIM]: true } : {}),
      });
      const signature = NodeCrypto.sign("sha256", Buffer.from(`${head}.${body}`), {
        key: key.privateKey,
        dsaEncoding: "ieee-p1363",
      }).toString("base64url");
      return `${head}.${body}.${signature}`;
    };
    /** `port`: where the client dialed, which is what its proof names (a relay's, or the Mac's). */
    const login = (handshake: string, port?: number) => ({
      url,
      dpop: proof({ handshake, ...(port === undefined ? {} : { port }) }),
    });
    return { session, ticket, url, proof, login, proofKeyThumbprint };
  }).pipe(Effect.orDie);

// --- Client: the core's handshake with a throwaway key and a login in message 3 -----------

interface Reply {
  readonly head: ResponseHead | undefined;
  readonly body: Uint8Array;
}

const prefix = (bytes: ReadonlyArray<number>, data: Uint8Array) => {
  const out = new Uint8Array(bytes.length + data.length);
  out.set(bytes);
  out.set(data, bytes.length);
  return out;
};

/**
 * Message 3's payload. `session` may be made for the handshake: it is then called with the
 * transcript hash after message 2 and the port dialed.
 */
type Payload = Record<string, unknown> & {
  readonly session?: unknown | ((handshake: string, port: number) => unknown);
};

interface ConnectOptions {
  readonly headers?: Record<string, string>;
  /** 2 runs the hybrid handshake; the default is the X25519-only one. */
  readonly version?: 1 | 2;
  /** The offered-version byte put in a version 2 header, when not the one hashed in. */
  readonly headerOffer?: number;
  /** Replaces message 1 as built (framing tests). */
  readonly message1?: (built: Uint8Array) => Uint8Array;
}

/** The socket closed before the step being waited for. */
class SocketEnded extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`The socket closed (${code})`);
    this.code = code;
  }
}

const connect = async (port: number, payload: Payload, options: ConnectOptions = {}) => {
  const { version = 1, headerOffer, message1, ...socketOptions } = options;
  // Node's WebSocket takes no headers; the outer-credential test needs one.
  const ws = new WebSocket(`ws://127.0.0.1:${port}${E2E_SOCKET_PATH}`, socketOptions as never);
  ws.binaryType = "arraybuffer";
  const inbox: Uint8Array[] = [];
  let wake: (() => void) | undefined;
  let deliver: ((bytes: Uint8Array) => void) | undefined;
  let ended: number | undefined;
  let onEnd: (() => void) | undefined;
  ws.addEventListener("message", (event) => {
    const bytes = new Uint8Array(event.data as ArrayBuffer);
    if (deliver) deliver(bytes);
    else inbox.push(bytes);
    wake?.();
  });
  ws.addEventListener("close", (event) => {
    ended = event.code;
    wake?.();
    onEnd?.();
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", reject);
  });
  const next = async () => {
    while (inbox.length === 0) {
      if (ended !== undefined) throw new SocketEnded(ended);
      await new Promise<void>((resolve) => (wake = resolve));
    }
    return inbox.shift()!;
  };
  // A fresh key every time: nothing about this client is enrolled or remembered by the Mac.
  const identity = new NoiseIdentity(primitives, primitives.randomBytes(32));
  const handshake = createNoiseHandshake(primitives, {
    role: "initiator",
    identity,
    prologue: sshCodeNoisePrologue("XX", environmentId, version === 2 ? 2 : undefined),
    pattern: "XX",
    hybrid: version === 2,
  });
  const built = prefix(
    version === 2
      ? [0x54, 0x33, 0x45, 0x32, 2, 1, headerOffer ?? 2]
      : [0x54, 0x33, 0x45, 0x32, 1, 1],
    await handshake.writeMessage(),
  );
  ws.send(message1 ? message1(built) : built);
  const second = await next();
  /** What the server said of versions, sealed under its static key. */
  const offered = JSON.parse(
    new TextDecoder().decode(
      await handshake.readMessage(second.subarray(1)).catch((error) => {
        // Leave nothing half open for the server to wait on.
        ws.close();
        throw error;
      }),
    ),
  ) as { readonly v: number; readonly vmax: number };
  /** What both ends of this handshake hold after message 2. */
  const transcript = Buffer.from(handshake.handshakeHash()).toString("base64url");
  const login =
    typeof payload.session === "function" ? payload.session(transcript, port) : payload.session;
  ws.send(
    prefix(
      [3],
      await handshake.writeMessage(
        encoder.encode(
          JSON.stringify({
            v: version,
            vmax: version,
            op: ORCHESTRATION_PROTOCOL_VERSION,
            client: { surface: "mobile", appVersion: "fixture" },
            ...payload,
            ...(login === undefined ? {} : { session: login }),
          }),
        ),
      ),
    ),
  );
  const finished = await handshake.finish();
  handshake.close();
  identity.close();
  if (finished.state !== "ready") throw new Error("Handshake failed");
  const replies = new Map<
    number,
    { head?: ResponseHead; chunks: Uint8Array[]; done: () => void }
  >();
  const controls: ControlMessage[] = [];
  let onControl: (() => void) | undefined;
  const session = createStreamSession({
    role: "client",
    transport: finished.result.transport,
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
        onControl?.();
      } else if (event.type === "response") {
        const reply = replies.get(event.stream.id);
        if (reply) reply.head = event.head;
      } else if (event.type === "body") {
        replies.get(event.stream.id)?.chunks.push(event.bytes);
        event.stream.consume(event.bytes.length);
      } else if (event.type === "stream-end") {
        replies.get(event.stream.id)?.done();
      }
    },
  });
  deliver = (bytes) => session.receiveCiphertext(bytes);
  for (const bytes of inbox.splice(0)) session.receiveCiphertext(bytes);
  /** Resolves with the control message of kind `t` once it has arrived. */
  const control = async (t: string) => {
    for (;;) {
      const found = controls.find((message) => message.t === t);
      if (found) return found;
      await new Promise<void>((resolve) => (onControl = resolve));
    }
  };
  /** The first control message: `ready`, or `close` with the reason. */
  const first = async () => {
    while (controls.length === 0) {
      if (ended !== undefined) throw new SocketEnded(ended);
      await new Promise<void>((resolve) => {
        onControl = resolve;
        onEnd = resolve;
      });
    }
    return controls[0]!;
  };
  const request = async (
    head: Partial<RequestHead> & { readonly p: string },
    body?: Uint8Array,
  ): Promise<Reply> => {
    const stream = await session.openStream(
      { m: head.m ?? "POST", p: head.p, h: head.h ?? [], ws: false },
      { fin: body === undefined },
    );
    const reply = new Promise<Reply>((resolve) => {
      const entry: { head?: ResponseHead; chunks: Uint8Array[]; done: () => void } = {
        chunks: [],
        done: () => resolve({ head: entry.head, body: Buffer.concat(entry.chunks) }),
      };
      replies.set(stream.id, entry);
    });
    if (body !== undefined) {
      for (let at = 0; at < body.length || at === 0; at += 16 * 1024) {
        await stream.writeBody(body.subarray(at, at + 16 * 1024), at + 16 * 1024 >= body.length);
        if (body.length === 0) break;
      }
    }
    return reply;
  };
  return {
    serverKey: finished.result.remoteStaticKey,
    transcript,
    offered,
    sizes: { message1: built.length, message2: second.length },
    session,
    controls,
    first,
    control,
    request,
    close: () => ws.close(),
  };
};

const json = (reply: Reply) => JSON.parse(new TextDecoder().decode(reply.body));

// --- Tests ----------------------------------------------------------------------------------

it.live("a login inside the handshake opens the session /ws would have opened", () =>
  withServer((server) =>
    Effect.gen(function* () {
      // Narrower than the standard scopes, so a context built from anything else would show.
      const scopes = AuthStandardClientScopes.slice(0, 1);
      const login = yield* issueLogin(server, scopes);
      const client = yield* Effect.promise(() => connect(server.port, { session: login.login }));
      const ready = yield* Effect.promise(client.first);
      expect(ready).toMatchObject({ t: "ready", deviceId: "session", require: false });
      // The key a first-time client would remember is the Mac's own.
      expect(Buffer.from(client.serverKey).equals(Buffer.from(server.serverKey))).toBe(true);

      const seen = json(yield* Effect.promise(() => client.request({ p: PROBE })));
      expect(seen).toMatchObject({
        subject: "fixture-owner",
        sessionId: login.session.sessionId,
        scopes,
      });
      expect(server.contexts).toHaveLength(1);
      expect(server.contexts[0]).toMatchObject({
        session: { sessionId: login.session.sessionId, subject: "fixture-owner", scopes },
        scopes,
        subject: "fixture-owner",
      });
      expect(server.contexts[0]!.device).toBeUndefined();

      // Bug: a login must never become an enrolled device or start the require switch.
      yield* Effect.promise(() => client.session.sendControl({ t: "pinned", deviceId: "session" }));
      yield* Effect.promise(() => client.request({ p: PROBE }));
      expect(server.switched).toEqual([]);
      expect(yield* deviceCount(server)).toBe(0);
      // An ordinary login is not a trusted owner phone.
      yield* Effect.promise(() =>
        client.session.sendControl({
          t: "channel",
          key: Buffer.from(primitives.randomBytes(32)).toString("base64url"),
          target: { kind: "preview", threadId: "thread", tabId: "tab", interactive: false },
        }),
      );
      expect(yield* Effect.promise(() => client.control("channel-refused"))).toMatchObject({
        reason: "target",
      });
      client.close();
    }),
  ),
);

it.live("attack: an unknown key gets in only with a login /ws itself would accept", () =>
  withServer((server) =>
    Effect.gen(function* () {
      const login = yield* issueLogin(server);
      const other = yield* issueLogin(server);
      const refusal = (payload: Payload, headers?: Record<string, string>) =>
        Effect.promise(async () => {
          const client = await connect(server.port, payload, headers ? { headers } : {});
          const first = await client.first();
          client.close();
          return first;
        });
      // No login at all: exactly the answer from before session mode.
      expect(yield* refusal({})).toMatchObject({ t: "close", reason: "device-unknown" });
      // A valid credential on the outer upgrade, where a relay could put one, is not a login.
      expect(yield* refusal({}, { authorization: `Bearer ${other.session.token}` })).toMatchObject({
        t: "close",
        reason: "device-unknown",
      });
      /** A login for `url` with a proof that is right in every other way. */
      const loginAt = (url: string) => (handshake: string) => ({
        url,
        dpop: other.proof({ handshake }),
      });
      // Nor does it complete a login that names `/ws` without a credential of its own.
      expect(
        yield* refusal(
          { session: loginAt("/ws") },
          { authorization: `Bearer ${other.session.token}` },
        ),
      ).toMatchObject({ t: "close", reason: "session-invalid" });
      for (const url of [
        "/ws?wsTicket=not-a-ticket",
        "/ws",
        // The ticket is for `/ws` only: another path, a full URL and a traversal are refused.
        `/api/auth/session?wsTicket=${other.ticket}`,
        `http://evil.example/ws?wsTicket=${other.ticket}`,
        `/ws/../ws/x?wsTicket=${other.ticket}`,
      ]) {
        expect(yield* refusal({ session: loginAt(url) }), url).toMatchObject({
          t: "close",
          reason: "session-invalid",
        });
      }
      // A login with no proof is not a login: the answer an unknown key always got.
      expect(yield* refusal({ session: { url: other.url } })).toMatchObject({
        t: "close",
        reason: "device-unknown",
      });
      // The version is checked after the login, so only a real login learns it.
      expect(
        yield* refusal({ session: login.login, op: ORCHESTRATION_PROTOCOL_VERSION + 1 }),
      ).toMatchObject({
        t: "close",
        reason: "protocol-incompatible",
      });
      expect(
        yield* refusal({
          session: loginAt("/ws?wsTicket=x"),
          op: ORCHESTRATION_PROTOCOL_VERSION + 1,
        }),
      ).toMatchObject({ t: "close", reason: "session-invalid" });
      expect(server.contexts).toHaveLength(0);
      expect(yield* deviceCount(server)).toBe(0);
    }),
  ),
);

const upgradeStatus = (server: Server, query: Record<string, string>) =>
  Effect.promise(() =>
    fetch(`http://127.0.0.1:${server.port}/ws?${new URLSearchParams(query)}`).then(
      (response) => response.status,
    ),
  );

it.live("attack: a login read out of one handshake opens nothing anywhere else", () =>
  withServer((server) =>
    Effect.gen(function* () {
      // Attack covered (security review F2): on a first connection someone on the path answers
      // with a key of their own, decrypts message 3, and takes the login to the real Mac
      // before the client does. What they hold is a ticket and a proof.
      const victim = yield* issueLogin(server);
      // The transcript of the handshake the client ran with the attacker: any but the Mac's.
      const withAttacker = Buffer.from(primitives.randomBytes(32)).toString("base64url");
      const stolen = victim.login(withAttacker);

      // Into the attacker's own handshake with the Mac: the proof names another transcript.
      const replay = yield* Effect.promise(() => connect(server.port, { session: stolen }));
      expect(replay.transcript).not.toBe(withAttacker);
      expect(yield* Effect.promise(replay.first)).toMatchObject({
        t: "close",
        reason: "session-invalid",
      });
      replay.close();
      // Onto the plaintext socket: the proof names the encrypted one, and a handshake.
      expect(yield* upgradeStatus(server, { wsTicket: victim.ticket, dpop: stolen.dpop })).toBe(
        401,
      );
      // Naming `/ws` instead does not help: no proof that names a handshake passes there.
      expect(
        yield* upgradeStatus(server, {
          wsTicket: victim.ticket,
          dpop: victim.proof({ handshake: withAttacker, path: "/ws" }),
        }),
      ).toBe(401);
      expect(server.contexts).toHaveLength(0);

      // The ticket itself is unspent by all of that: the client's own handshake still opens.
      const client = yield* Effect.promise(() => connect(server.port, { session: victim.login }));
      expect(yield* Effect.promise(client.first)).toMatchObject({ t: "ready" });
      client.close();
    }),
  ),
);

it.live("attack: only a proof made for this handshake carries a login into it", () =>
  withServer((server) =>
    Effect.gen(function* () {
      const refused = (session: Payload["session"]) =>
        Effect.promise(async () => {
          const client = await connect(server.port, { session });
          const first = await client.first();
          client.close();
          return first;
        });
      // The proof `/ws` takes, as a client from before the binding sent it. It is exactly what
      // could be replayed, so it is not accepted here.
      const plain = yield* issueLogin(server);
      const forWs = plain.proof({ path: "/ws" });
      expect(yield* refused({ url: `${plain.url}&dpop=${forWs}`, dpop: forWs })).toMatchObject({
        t: "close",
        reason: "session-invalid",
      });
      // Control: that same ticket with a proof for `/ws` is a good login on `/ws`.
      expect(
        yield* upgradeStatus(server, {
          wsTicket: plain.ticket,
          dpop: plain.proof({ path: "/ws" }),
        }),
      ).toBe(204);

      // A proof for the encrypted socket that names no handshake.
      const unbound = yield* issueLogin(server);
      expect(yield* refused({ url: unbound.url, dpop: unbound.proof({}) })).toMatchObject({
        t: "close",
        reason: "session-invalid",
      });
      // Another key's proof for the right handshake.
      const other = yield* issueLogin(server);
      expect(
        yield* refused((handshake: string) => ({
          url: unbound.url,
          dpop: other.proof({ handshake, token: unbound.ticket }),
        })),
      ).toMatchObject({ t: "close", reason: "session-invalid" });
      // A login with no key at all has nothing to tie it to a handshake.
      const bearer = yield* server.auth
        .issueSession({ subject: "fixture-owner" })
        .pipe(Effect.orDie);
      const bearerTicket = yield* server.auth
        .issueWebSocketTicket(bearer, { use: "rpc" })
        .pipe(Effect.orDie);
      expect(
        yield* refused((handshake: string) => ({
          url: `/ws?wsTicket=${encodeURIComponent(bearerTicket.ticket)}`,
          dpop: other.proof({ handshake, token: bearerTicket.ticket }),
        })),
      ).toMatchObject({ t: "close", reason: "session-invalid" });
      expect(server.contexts).toHaveLength(0);

      // The same proof twice: the second handshake cannot be the first, and the proof is spent.
      const once = yield* issueLogin(server);
      const first = yield* Effect.promise(() => connect(server.port, { session: once.login }));
      expect(yield* Effect.promise(first.first)).toMatchObject({ t: "ready" });
      first.close();
    }),
  ),
);

it.live(
  "a phone's login, an access token in place of a ticket, rides the handshake the same way",
  () =>
    withServer((server) =>
      Effect.gen(function* () {
        const login = yield* issueLogin(server);
        const header = (handshake: string) => ({
          url: "/ws",
          authorization: `DPoP ${login.session.token}`,
          dpop: login.proof({ handshake, token: login.session.token }),
        });
        const client = yield* Effect.promise(() => connect(server.port, { session: header }));
        expect(yield* Effect.promise(client.first)).toMatchObject({ t: "ready" });
        expect(server.contexts[0]?.session?.sessionId).toBe(login.session.sessionId);
        client.close();
        // The same token with a proof for another handshake is refused.
        const elsewhere = yield* Effect.promise(() =>
          connect(server.port, { session: header("another-transcript") }),
        );
        expect(yield* Effect.promise(elsewhere.first)).toMatchObject({
          t: "close",
          reason: "session-invalid",
        });
        elsewhere.close();
      }),
    ),
);

it.live(
  "attack: a key that connects here encrypted is refused on plain /ws unless its user chose it",
  () =>
    withServer((server) =>
      Effect.gen(function* () {
        // Attack covered (security review F1): whoever carries the connection blocks the
        // encrypted socket, and the client's same login arrives on `/ws` in plaintext. The
        // client now refuses to do that; this is the server's half, for a client that does it
        // anyway.
        const login = yield* issueLogin(server);
        const plain = (claims: { readonly plaintextChosen?: true } = {}) =>
          upgradeStatus(server, {
            wsTicket: login.ticket,
            dpop: login.proof({ path: "/ws", ...claims }),
          });
        const refusals = () => server.logged.filter((line) => line.includes("Refused an unenc"));
        // Before it has ever connected encrypted, `/ws` takes it as it always did.
        expect(yield* plain()).toBe(204);
        expect(refusals()).toEqual([]);

        const client = yield* Effect.promise(() => connect(server.port, { session: login.login }));
        expect(yield* Effect.promise(client.first)).toMatchObject({ t: "ready" });
        client.close();

        // From then on a plaintext socket from that key is refused, and the log says so.
        expect(yield* plain()).toBe(401);
        expect(refusals()).toHaveLength(1);
        // The same holds for a phone's login on its upgrade headers.
        const headers = (claims: { readonly plaintextChosen?: true } = {}) =>
          Effect.promise(() =>
            fetch(`http://127.0.0.1:${server.port}/ws`, {
              headers: {
                authorization: `DPoP ${login.session.token}`,
                dpop: login.proof({ path: "/ws", token: login.session.token, ...claims }),
              },
            }).then((response) => response.status),
          );
        expect(yield* headers()).toBe(401);
        expect(refusals()).toHaveLength(2);

        // The one way through is the user's own choice, signed by the device's key: whoever
        // carries the connection cannot add it. It is logged too.
        expect(yield* plain({ plaintextChosen: true })).toBe(204);
        expect(yield* headers({ plaintextChosen: true })).toBe(204);
        expect(refusals()).toHaveLength(2);
        expect(server.logged.filter((line) => line.includes("chose an unencrypted"))).toHaveLength(
          2,
        );

        // Another device, which has not connected encrypted, is not affected.
        const other = yield* issueLogin(server);
        expect(
          yield* upgradeStatus(server, {
            wsTicket: other.ticket,
            dpop: other.proof({ path: "/ws" }),
          }),
        ).toBe(204);
        // Nor is the first device at another address of this server, a LAN or tailnet one:
        // nobody else carries that connection. The proof names the address it dialed.
        expect(
          yield* Effect.promise(() =>
            fetch(
              `http://localhost:${server.port}/ws?${new URLSearchParams({
                wsTicket: login.ticket,
                dpop: login.proof({ path: "/ws", host: "localhost" }),
              })}`,
            ).then((response) => response.status),
          ),
        ).toBe(204);
        // It still connects encrypted afterwards.
        const again = yield* Effect.promise(() => connect(server.port, { session: login.login }));
        expect(yield* Effect.promise(again.first)).toMatchObject({ t: "ready" });
        again.close();
      }),
    ),
);

it.live("revoking the login closes its encrypted socket, as it closes /ws", () =>
  withServer((server) =>
    Effect.gen(function* () {
      const login = yield* issueLogin(server);
      const client = yield* Effect.promise(() => connect(server.port, { session: login.login }));
      expect(yield* Effect.promise(client.first)).toMatchObject({ t: "ready" });
      expect((yield* Effect.promise(() => client.request({ p: PROBE }))).head?.s).toBe(200);
      yield* server.auth.revokeSession(login.session.sessionId).pipe(Effect.orDie);
      expect(yield* Effect.promise(() => client.control("close"))).toMatchObject({
        reason: "session-invalid",
      });
      client.close();
    }),
  ),
);

it.live(
  "a login's open session hears when the encrypted-only switch changes, and nothing else",
  () =>
    withServer((server) =>
      Effect.gen(function* () {
        const login = yield* issueLogin(server);
        const client = yield* Effect.promise(() => connect(server.port, { session: login.login }));
        yield* Effect.addFinalizer(() => Effect.sync(client.close));
        expect(yield* Effect.promise(client.first)).toMatchObject({ t: "ready", require: false });
        // Not for a login: which web address or guest link the owner allowed.
        yield* server.store
          .updatePolicy(() => ({ allowedWebOrigins: ["https://fixture.example"] }))
          .pipe(Effect.orDie);
        yield* server.store.updatePolicy(() => ({ require: true })).pipe(Effect.orDie);
        expect(yield* Effect.promise(() => client.control("require-changed"))).toEqual({
          t: "require-changed",
          require: true,
        });
        expect(client.controls.map((message) => message.t)).toEqual(["ready", "require-changed"]);
      }),
    ),
);

it.live("keys that can't be saved don't tell a login the encrypted-only switch was turned on", () =>
  withServer((server) =>
    Effect.gen(function* () {
      const login = yield* issueLogin(server);
      const client = yield* Effect.promise(() => connect(server.port, { session: login.login }));
      yield* Effect.addFinalizer(() => Effect.sync(client.close));
      yield* Effect.promise(client.first);
      // The store locks and says `require-on`; with the switch off it still refuses nobody.
      yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.chmodSync(server.secretsDir, 0o500)),
        () => Effect.sync(() => NodeFS.chmodSync(server.secretsDir, 0o700)),
      );
      yield* server.store.updatePolicy(() => ({ guestsAllowed: true })).pipe(Effect.ignore);
      expect((yield* server.store.state).status).toBe("locked");
      expect(yield* Effect.promise(() => client.control("require-changed"))).toEqual({
        t: "require-changed",
        require: false,
      });
    }),
  ),
);

it.live("while require is on, a login is refused here exactly as on /ws", () =>
  withServer((server) =>
    Effect.gen(function* () {
      const login = yield* issueLogin(server);
      const at = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 }));
      yield* server.store
        .updatePolicy(() => ({
          require: true,
          requireOnAt: at,
          revokedAt: at,
          notValidBefore: at,
          plainSessions: [],
          plainLinks: [],
        }))
        .pipe(Effect.orDie);
      const client = yield* Effect.promise(() => connect(server.port, { session: login.login }));
      expect(yield* Effect.promise(client.first)).toMatchObject({
        t: "close",
        reason: "session-invalid",
      });
      client.close();
      expect(server.contexts).toHaveLength(0);
    }),
  ),
);

// --- Protocol version 2: the hybrid handshake ------------------------------------------------

/** How a connection attempt ended when the server closed the socket instead of answering. */
const closedWith = (attempt: Promise<unknown>) =>
  attempt.then(
    () => "answered" as const,
    (error) => (error instanceof SocketEnded ? error.code : `threw: ${String(error)}`),
  );

it.live(
  "version 2: the hybrid handshake opens the same session, and both versions say what they are",
  () =>
    withServer((server) =>
      Effect.gen(function* () {
        for (const version of [2, 1] as const) {
          const login = yield* issueLogin(server);
          const client = yield* Effect.promise(() =>
            connect(server.port, { session: login.login }, { version }),
          );
          // Message 2, sealed under the server's key, names the version in use and the newest.
          expect(client.offered).toEqual({ v: version, vmax: 2 });
          expect(yield* Effect.promise(client.first)).toMatchObject({
            t: "ready",
            v: version,
            vmax: 2,
          });
          // The session keys agree: a request goes through and comes back.
          const reply = yield* Effect.promise(() =>
            client.request({ p: PROBE }, encoder.encode("body")),
          );
          expect(reply.head?.s).toBe(200);
          expect(json(reply)).toMatchObject({ sessionId: login.session.sessionId, bodyBytes: 4 });
          // Header (7 or 6), X25519 ephemeral, and for version 2 the ML-KEM key and ciphertext.
          expect(client.sizes).toEqual(
            version === 2
              ? { message1: 7 + 32 + 1184, message2: 1 + 32 + (1088 + 16) + 48 + 16 + 16 }
              : { message1: 6 + 32, message2: 1 + 32 + 48 + 16 + 16 },
          );
          client.close();
        }
        expect(server.contexts).toHaveLength(2);
      }),
    ),
);

it.live("attack: a client able to run version 2 cannot be kept on version 1", () =>
  withServer((server) =>
    Effect.gen(function* () {
      // Message 2 told it the server runs version 2. A client that finishes version 1 anyway
      // is broken or is being steered; with a real login the socket still closes, no reason.
      const cases: ReadonlyArray<readonly [1 | 2, Record<string, unknown>]> = [
        [1, { vmax: 2 }],
        [1, { vmax: 9 }],
        [1, { v: 2, vmax: 2 }],
        [2, { v: 1, vmax: 2 }],
      ];
      for (const [version, claim] of cases) {
        const login = yield* issueLogin(server);
        const outcome = yield* Effect.promise(() =>
          closedWith(
            connect(server.port, { session: login.login, ...claim }, { version }).then((c) =>
              c.first(),
            ),
          ),
        );
        expect(outcome, JSON.stringify([version, claim])).toBe(1002);
      }
      expect(server.contexts).toHaveLength(0);
      // The honest ones, for contrast: a version 1 client that knows no newer version, and a
      // version 2 client, both open.
      for (const [version, claim] of [
        [1, { vmax: 1 }],
        [2, { vmax: 2 }],
        [2, { vmax: 5 }],
      ] as const) {
        const login = yield* issueLogin(server);
        const client = yield* Effect.promise(() =>
          connect(server.port, { session: login.login, ...claim }, { version }),
        );
        expect(yield* Effect.promise(client.first)).toMatchObject({ t: "ready" });
        client.close();
      }
      expect(server.contexts).toHaveLength(3);
    }),
  ),
);

it.live("attack: a changed offer or a malformed version 2 message 1 goes nowhere", () =>
  withServer((server) =>
    Effect.gen(function* () {
      const login = yield* issueLogin(server);
      // The offered version is hashed into both transcripts: the server answers, with keys
      // the client does not share, so message 2 cannot be read.
      const flipped = yield* Effect.promise(() =>
        connect(server.port, { session: login.login }, { version: 2, headerOffer: 3 }).then(
          () => "opened",
          (error) => String(error),
        ),
      );
      expect(flipped).toContain("Noise handshake operation failed");
      // Framing: each of these closes at once, with no message 2. One byte too many is past
      // the size any first message may have, which the frame reader answers with a reset.
      const framing: ReadonlyArray<readonly [number, (built: Uint8Array) => Uint8Array]> = [
        [1002, (built) => built.subarray(0, built.length - 1)],
        [1006, (built) => Uint8Array.of(...built, 0)],
        // Enrollment has no version 2.
        [1002, (built) => Uint8Array.of(...built.subarray(0, 5), 2, ...built.subarray(6))],
        // An offer below the version in use.
        [1002, (built) => Uint8Array.of(...built.subarray(0, 6), 1, ...built.subarray(7))],
        // A version this server does not know.
        [1002, (built) => Uint8Array.of(...built.subarray(0, 4), 3, ...built.subarray(5))],
      ];
      for (const [code, message1] of framing) {
        expect(
          yield* Effect.promise(() =>
            closedWith(connect(server.port, { session: login.login }, { version: 2, message1 })),
          ),
        ).toBe(code);
      }
      // And an unknown key with no login is told exactly what version 1 tells it.
      const stranger = yield* Effect.promise(() => connect(server.port, {}, { version: 2 }));
      expect(yield* Effect.promise(stranger.first)).toMatchObject({
        t: "close",
        reason: "device-unknown",
      });
      stranger.close();
      expect(server.contexts).toHaveLength(0);
    }),
  ),
);

// --- The shared client against the real socket ---------------------------------------------

const realClock: StreamClock = {
  now: () => performance.now(),
  schedule: (delay, run) => {
    const timer = setTimeout(run, delay);
    return () => clearTimeout(timer);
  },
};

/** One run of the client every app uses, with an in-memory key store. */
const runSharedClient = (
  port: number,
  items: Map<string, string | Uint8Array>,
  login: (handshake: string) => { readonly url: string; readonly dpop: string },
) => {
  const events: E2eClientEvent[] = [];
  const sockets = { opened: 0 };
  let opened!: (version: number) => void;
  /** Resolves with the protocol version the session runs. */
  const open = new Promise<number>((resolve) => (opened = resolve));
  const client = startE2eClient({
    // Not loopback, so the client takes the encrypted route; the socket below dials the port.
    address: "https://mac.session-mode.invalid",
    environmentId,
    primitives,
    trust: createClientTrustStore({
      keyFormat: "bytes",
      transact: async (_keys, _mode, operation) =>
        operation({
          get: (key) => items.get(key),
          set: (key, value) => {
            items.set(key, typeof value === "string" ? value : value.slice());
          },
          delete: (key) => {
            items.delete(key);
          },
        }),
      announcePinChange: () => {},
      watchPin: () => () => {},
    }),
    clock: realClock,
    enrolledAt: () => "2026-12-03T00:00:00.000Z",
    openSocket: () => {
      sockets.opened++;
      return wireFromWebSocket(new WebSocket(`ws://127.0.0.1:${port}${E2E_SOCKET_PATH}`));
    },
    orchestrationProtocol: ORCHESTRATION_PROTOCOL_VERSION,
    client: { surface: "mobile", appVersion: "fixture" },
    retryDelay: () => undefined,
    session: async (handshake) => login(handshake),
    onEvent: (event) => {
      events.push(event);
      if (event.type === "open") opened(event.ready.version);
    },
  });
  return { client, events, open, sockets };
};

it.live(
  "the shared client and the real socket agree on session mode, twice, and on a changed key",
  () =>
    withServer((server) =>
      Effect.gen(function* () {
        const items = new Map<string, string | Uint8Array>();
        for (const round of [1, 2]) {
          const login = yield* issueLogin(server);
          const run = runSharedClient(server.port, items, login.login);
          // The second round expects the key the first remembered. Both run the hybrid
          // handshake: the first learns of it from message 2 of a version 1 attempt, which it
          // drops before message 3; the second starts with it.
          expect(yield* Effect.promise(() => run.open)).toBe(2);
          expect(run.sockets.opened).toBe(round === 1 ? 2 : 1);
          expect(server.contexts).toHaveLength(round);
          expect(server.contexts[round - 1]!.session?.sessionId).toBe(login.session.sessionId);
          run.client.close();
          expect(yield* Effect.promise(() => run.client.done)).toEqual({ state: "stopped" });
        }
        expect([...items.keys()].sort()).toEqual([
          `t3code.e2e.seen.${environmentId}`,
          `t3code.e2e.version.${environmentId}`,
        ]);
        expect(yield* deviceCount(server)).toBe(0);
        expect(server.switched).toEqual([]);

        // Attack: a server with another key (a relay answering for the Mac) gets no login.
        const other = yield* Effect.orDie(startServer);
        const login = yield* issueLogin(other);
        const run = runSharedClient(other.port, items, login.login);
        expect(yield* Effect.promise(() => run.client.done)).toEqual({
          state: "blocked",
          reason: "identity-changed",
        });
        expect(other.contexts).toHaveLength(0);
      }),
    ),
);

it.live(
  "a trusted phone streams one tab, a watch grant cannot drive, and session revocation closes the viewer",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const output = yield* Queue.make<ServerBrowser.ServerBrowserViewerOutput>();
        const received = Promise.withResolvers<Uint8Array | string>();
        const released = Promise.withResolvers<void>();
        const acked = Promise.withResolvers<void>();
        const inputs: unknown[] = [];
        const permissions: boolean[] = [];
        const browser = ServerBrowser.ServerBrowser.of({
          attachViewer: ({ canOperate }) =>
            Effect.gen(function* () {
              permissions.push(canOperate);
              yield* Effect.addFinalizer(() => Effect.sync(() => released.resolve()));
              return { output, input: (message) => Effect.sync(() => void inputs.push(message)) };
            }),
          clearProfile: () => Effect.void,
          reportProfiles: () => Effect.void,
          answerFileChooser: () => Effect.succeed(false),
          openDownload: () => Effect.succeedNone,
        });
        const server = yield* makeServer(browser);
        const owner = yield* issueLogin(server, AuthOwnerConnectScopes, "cloud-connect");
        const other = yield* issueLogin(server, AuthOwnerConnectScopes, "cloud-connect");
        OwnerKeys.loadTrustedOwnerKeys(server.directory + "/owner-test.json");
        yield* Effect.addFinalizer(() => Effect.sync(OwnerKeys.resetTrustedOwnerKeysForTest));
        const { code } = OwnerKeys.startOwnerPhonePairing();
        const key = owner.proofKeyThumbprint;
        expect(
          OwnerKeys.claimOwnerPhonePairing(key, OwnerKeys.ownerPhonePairingProof(code, key)),
        ).toBe("trusted");
        const grant = (login: typeof owner.login) =>
          Effect.gen(function* () {
            const run = runSharedClient(server.port, new Map(), login);
            yield* Effect.addFinalizer(() => Effect.sync(run.client.close));
            yield* Effect.promise(() => run.open);
            const event = run.events.find((event) => event.type === "open")!;
            const view = new AbortController();
            yield* Effect.addFinalizer(() => Effect.sync(() => view.abort()));
            return yield* Effect.tryPromise(() =>
              event.session.grantPreview!(
                { threadId: "thread", tabId: "tab", interactive: false },
                view.signal,
              ),
            );
          });
        yield* Effect.flip(grant(other.login));
        const granted = yield* grant(owner.login);
        const frame = primitives.randomBytes(48 * 1024);
        yield* Queue.offer(output, {
          _tag: "frame",
          data: frame,
          ack: Effect.sync(() => acked.resolve()),
        });
        const relay = yield* Effect.promise(() => startRelay(server.port));
        yield* Effect.addFinalizer(() => Effect.sync(relay.close));
        const channel = startPreviewChannel(granted, {
          primitives,
          clock: realClock,
          openSocket: () =>
            wireFromWebSocket(new WebSocket(`ws://127.0.0.1:${relay.port}${E2E_SOCKET_PATH}`)),
          onEvent: (event) => {
            if (event.type === "open") {
              // Omitting interactive normally asks to drive. The watch grant wins.
              void event.session
                .openStream({
                  m: "GET",
                  p: "/api/preview-stream/ws?threadId=thread&tabId=tab",
                  ws: true,
                  h: [],
                })
                .catch(received.reject);
            } else if (event.type === "message") {
              event.take();
              received.resolve(event.message);
              void event.stream
                .writeMessage('{"type":"takeControl"}')
                .then(() => event.stream.writeMessage('{"type":"ack"}'))
                .catch(acked.reject);
            }
          },
        });
        yield* Effect.addFinalizer(() => Effect.sync(channel.close));
        expect(yield* Effect.promise(() => received.promise)).toEqual(frame);
        yield* Effect.promise(() => acked.promise);
        expect(permissions).toEqual([false]);
        expect(inputs).toEqual([]);
        const sent = readWebSocket(relay.fromClient);
        expect(sent.head).toContain("GET /api/e2e/ws HTTP/1.1");
        expect(sent.head).not.toContain("wsTicket");
        const relayed = Buffer.concat([...sent.frames, ...readWebSocket(relay.fromServer).frames]);
        for (const marker of [
          "/api/preview-stream/ws",
          "takeControl",
          owner.ticket,
          frame.subarray(0, 64),
        ]) {
          expect(relayed.indexOf(marker)).toBe(-1);
        }
        yield* server.auth.revokeSession(owner.session.sessionId);
        yield* Effect.promise(() => channel.done);
        yield* Effect.promise(() => released.promise);
        expect(yield* deviceCount(server)).toBe(0);
      }),
    ),
);

// --- What the relay sees ---------------------------------------------------------------------

/** The same request with no encrypted session: the login as a bearer, the body in the clear. */
const plainPost = (port: number, path: string, token: string, body: Uint8Array) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body,
  }).then((response) => response.text());

/** A relay between the client and the Mac: forwards every byte and keeps a copy of each side. */
const startRelay = (target: number) =>
  new Promise<{
    readonly port: number;
    readonly fromClient: Buffer[];
    readonly fromServer: Buffer[];
    readonly close: () => void;
  }>((resolve) => {
    const fromClient: Buffer[] = [];
    const fromServer: Buffer[] = [];
    const sockets = new Set<NodeNet.Socket>();
    const relay = NodeNet.createServer((client) => {
      const upstream = NodeNet.connect(target, "127.0.0.1");
      sockets.add(client).add(upstream);
      client.on("data", (chunk) => {
        fromClient.push(chunk);
        upstream.write(chunk);
      });
      upstream.on("data", (chunk) => {
        fromServer.push(chunk);
        client.write(chunk);
      });
      const end = () => {
        client.destroy();
        upstream.destroy();
      };
      client.on("close", end).on("error", end);
      upstream.on("close", end).on("error", end);
    });
    relay.listen(0, "127.0.0.1", () =>
      resolve({
        port: (relay.address() as NodeNet.AddressInfo).port,
        fromClient,
        fromServer,
        close: () => {
          for (const socket of sockets) socket.destroy();
          relay.close();
        },
      }),
    );
  });

/**
 * One direction of a WebSocket as the relay can read it: the HTTP head, then every frame's
 * payload with the client's masking removed (the mask key travels in the frame, so it hides
 * nothing from the relay).
 */
const readWebSocket = (chunks: ReadonlyArray<Buffer>) => {
  const bytes = Buffer.concat(chunks);
  const headEnd = bytes.indexOf("\r\n\r\n") + 4;
  const frames: Buffer[] = [];
  let at = headEnd;
  while (at + 2 <= bytes.length) {
    const opcode = bytes[at]! & 0x0f;
    const masked = (bytes[at + 1]! & 0x80) !== 0;
    let length = bytes[at + 1]! & 0x7f;
    at += 2;
    if (length === 126) {
      length = bytes.readUInt16BE(at);
      at += 2;
    } else if (length === 127) {
      length = Number(bytes.readBigUInt64BE(at));
      at += 8;
    }
    const mask = masked ? bytes.subarray(at, at + 4) : undefined;
    if (masked) at += 4;
    if (at + length > bytes.length) break;
    const payload = Buffer.from(bytes.subarray(at, at + length));
    if (mask)
      for (let index = 0; index < payload.length; index++) payload[index]! ^= mask[index % 4]!;
    // Data frames only (binary, and a continuation of one); pings and the close are not payload.
    if (opcode === 2 || opcode === 0) frames.push(payload);
    at += length;
  }
  return { head: bytes.subarray(0, headEnd).toString("latin1"), frames };
};

it.live(
  "a login inside the handshake reads its own scopes inside the session, where the relay cannot",
  () =>
    withServer((server) =>
      Effect.gen(function* () {
        // Bug (12-03, a phone with only its T3 Connect route): a client asks `/api/auth/session`
        // what it may do. Inside a session that answered 404, so a client whose one route was
        // encrypted never learned its scopes and its chat stayed read-only (Send disabled).
        // A full login may operate; one issued read-only may not, and is told so.
        for (const [scopes, mayOperate] of [
          [AuthStandardClientScopes, true],
          [[AuthOrchestrationReadScope], false],
        ] as const) {
          const login = yield* issueLogin(server, scopes);
          const relay = yield* Effect.promise(() => startRelay(server.port));
          yield* Effect.addFinalizer(() => Effect.sync(relay.close));
          const client = yield* Effect.promise(() =>
            connect(relay.port, { session: login.login }, { version: 2 }),
          );
          expect(yield* Effect.promise(client.first)).toMatchObject({ t: "ready" });
          const reply = yield* Effect.promise(() =>
            client.request({ m: "GET", p: "/api/auth/session" }),
          );
          expect(reply.head?.s).toBe(200);
          const state = json(reply) as AuthSessionState;
          // The session the socket carries: no header, cookie or ticket rode this request.
          expect(state).toMatchObject({ authenticated: true, sessionMethod: "dpop-access-token" });
          expect(sessionGrantsScope(state, AuthOrchestrationReadScope)).toBe(true);
          expect(sessionGrantsScope(state, AuthOrchestrationOperateScope)).toBe(mayOperate);
          client.close();
          // The relay carried the answer and could read none of it.
          const carried = Buffer.concat([...relay.fromClient, ...relay.fromServer]);
          for (const readable of ["/api/auth/session", "authenticated", "orchestration:"]) {
            expect(carried.indexOf(readable), readable).toBe(-1);
          }
        }
      }),
    ),
);

it.live(
  "the relay sees the upgrade, the handshake and padded ciphertext; never the login, an upload or media",
  () =>
    withServer((server) =>
      Effect.gen(function* () {
        const login = yield* issueLogin(server);
        // One login for each protocol version: a ticket is spent by the socket it opens.
        const logins = { 1: login, 2: yield* issueLogin(server) };
        // The plaintext control's login: a bearer token, which needs no proof.
        const bearer = yield* server.auth
          .issueSession({ subject: "fixture-owner" })
          .pipe(Effect.orDie);
        const upload = encoder.encode(`UPLOAD-MARKER-${"file contents ".repeat(4_000)}`);
        const media = `MEDIA-MARKER-${"pixels".repeat(400)}`;
        const secrets = [
          login.ticket,
          login.session.token,
          logins[2].ticket,
          logins[2].session.token,
          bearer.token,
          "UPLOAD-MARKER",
          "MEDIA-MARKER",
          "file contents",
          "fixture-owner",
          "wsTicket",
          PROBE,
        ];
        const holds = (bytes: Buffer) =>
          secrets.filter(
            (secret) =>
              bytes.includes(secret) || bytes.includes(Buffer.from(secret).toString("base64")),
          );

        // Control: the same upload and download in plaintext through the same relay. The
        // recorder does catch what is readable, so the empty result below means something.
        const plainRelay = yield* Effect.promise(() => startRelay(server.port));
        yield* Effect.addFinalizer(() => Effect.sync(plainRelay.close));
        const plain = yield* Effect.promise(() =>
          plainPost(plainRelay.port, `${PROBE}?media=${media}`, bearer.token, upload),
        );
        expect(plain).toBe(media);
        expect(holds(Buffer.concat(plainRelay.fromClient)).toSorted()).toEqual(
          [bearer.token, "UPLOAD-MARKER", "MEDIA-MARKER", "file contents", PROBE].toSorted(),
        );
        expect(holds(Buffer.concat(plainRelay.fromServer))).toEqual(["MEDIA-MARKER"]);

        // The same through an encrypted session carrying a login, on each protocol version: what
        // an older client runs, and the hybrid handshake a current one negotiates.
        for (const version of [1, 2] as const) {
          const relay = yield* Effect.promise(() => startRelay(server.port));
          yield* Effect.addFinalizer(() => Effect.sync(relay.close));
          const before = server.uploads.length;
          const client = yield* Effect.promise(() =>
            connect(relay.port, { session: logins[version].login }, { version }),
          );
          expect(yield* Effect.promise(client.first)).toMatchObject({ t: "ready", v: version });
          const identity = json(yield* Effect.promise(() => client.request({ p: PROBE }, upload)));
          expect(identity).toMatchObject({ subject: "fixture-owner", bodyBytes: upload.length });
          const download = yield* Effect.promise(() =>
            client.request({ p: `${PROBE}?media=${media}` }),
          );
          expect(new TextDecoder().decode(download.body)).toBe(media);
          // The Mac received the file whole.
          expect(Buffer.from(server.uploads[before]!).equals(Buffer.from(upload))).toBe(true);
          client.close();

          const sent = readWebSocket(relay.fromClient);
          const received = readWebSocket(relay.fromServer);
          // The upgrade names the socket and carries no credential.
          expect(sent.head.split("\r\n")[0]).toBe(`GET ${E2E_SOCKET_PATH} HTTP/1.1`);
          expect(sent.head.toLowerCase()).not.toMatch(/authorization|cookie|dpop|wsticket/);
          // The handshake is visible as a handshake: the reader does read real payloads.
          expect(sent.frames[0]!.subarray(0, 6)).toEqual(
            Buffer.from([0x54, 0x33, 0x45, 0x32, version, 1]),
          );
          expect(sent.frames[0]).toHaveLength(version === 2 ? 7 + 32 + 1184 : 6 + 32);
          expect(received.frames[0]![0]).toBe(2);
          expect(sent.frames[1]![0]).toBe(3);
          // Everything after it is a padded record (§5.2): 16 bytes of tag over a multiple of 32.
          const records = [...sent.frames.slice(2), ...received.frames.slice(1)];
          expect(records.length).toBeGreaterThan(8);
          for (const record of records) {
            expect(record.length).toBeGreaterThanOrEqual(48);
            expect((record.length - 16) % 32).toBe(0);
          }
          const everything = Buffer.concat([
            Buffer.from(sent.head, "latin1"),
            ...sent.frames,
            Buffer.from(received.head, "latin1"),
            ...received.frames,
            // And the raw bytes, in case a payload slipped past the frame reader.
            ...relay.fromClient,
            ...relay.fromServer,
          ]);
          expect(holds(everything)).toEqual([]);
          // The payload did cross: the relay carried at least the upload's size in ciphertext.
          expect(Buffer.concat(sent.frames).length).toBeGreaterThan(upload.length);
        }
      }),
    ),
);

it.live(
  "owner phone trust is bound to the handshake: early removal invalidates immediately and pre-trust sockets cannot mint preview grants",
  () =>
    withServer((server) =>
      Effect.gen(function* () {
        OwnerKeys.loadTrustedOwnerKeys(server.directory + "/owner-race.json");
        yield* Effect.addFinalizer(() => Effect.sync(OwnerKeys.resetTrustedOwnerKeysForTest));

        // 1. Trusted at login, removed before `invalidated` is awaited: must resolve immediately
        // instead of hanging forever on `Effect.never`.
        const trustedPhone = yield* issueLogin(server, AuthOwnerConnectScopes, "cloud-connect");
        const { code: code1 } = OwnerKeys.startOwnerPhonePairing();
        expect(
          OwnerKeys.claimOwnerPhonePairing(
            trustedPhone.proofKeyThumbprint,
            OwnerKeys.ownerPhonePairingProof(code1, trustedPhone.proofKeyThumbprint),
          ),
        ).toBe("trusted");
        const handshake = Buffer.alloc(32, 7).toString("base64url");
        const credential = trustedPhone.login(handshake);
        const rawOuter = HttpServerRequest.fromWeb(
          new Request(`http://127.0.0.1:${server.port}${E2E_SOCKET_PATH}`),
        );
        const outer = Object.create(rawOuter, {
          headers: { value: { host: `127.0.0.1:${server.port}` } },
        }) as HttpServerRequest.HttpServerRequest;
        const login = yield* E2eSessionLogin.authenticate(credential, handshake).pipe(
          Effect.provideService(EnvironmentAuth.EnvironmentAuth, server.auth),
          Effect.provideService(SessionStore.SessionStore, server.sessions),
          Effect.provideService(HttpServerRequest.HttpServerRequest, outer),
        );
        expect(login).toBeDefined();
        expect(OwnerKeys.removeOwnerKey(trustedPhone.proofKeyThumbprint)).toBe(true);
        const invalidatedEarly = yield* login!.invalidated.pipe(
          Effect.as(true),
          Effect.timeoutOrElse({ duration: "200 millis", orElse: () => Effect.succeed(false) }),
        );
        expect(invalidatedEarly).toBe(true);

        // 2. Untrusted at login, then added while the socket stays open: must NOT be allowed to
        // mint a preview grant on the pre-trust socket (whose `invalidated` does not watch key removal).
        const latePhone = yield* issueLogin(server, AuthOwnerConnectScopes, "cloud-connect");
        const run = runSharedClient(server.port, new Map(), latePhone.login);
        yield* Effect.addFinalizer(() => Effect.sync(run.client.close));
        yield* Effect.promise(() => run.open);
        const openEvent = run.events.find((event) => event.type === "open")!;
        const { code: code2 } = OwnerKeys.startOwnerPhonePairing();
        expect(
          OwnerKeys.claimOwnerPhonePairing(
            latePhone.proofKeyThumbprint,
            OwnerKeys.ownerPhonePairingProof(code2, latePhone.proofKeyThumbprint),
          ),
        ).toBe("trusted");
        const view = new AbortController();
        yield* Effect.addFinalizer(() => Effect.sync(() => view.abort()));
        const minted = yield* Effect.tryPromise(() =>
          openEvent.session.grantPreview!(
            { threadId: "thread", tabId: "tab", interactive: false },
            view.signal,
          ),
        ).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
        expect(minted).toBe(false);
      }),
    ),
);

it.live("a phone whose login was checked just before its key is added is one to reconnect", () =>
  withServer((server) =>
    Effect.gen(function* () {
      OwnerKeys.loadTrustedOwnerKeys(server.directory + "/owner-late-trust.json");
      yield* Effect.addFinalizer(() => Effect.sync(OwnerKeys.resetTrustedOwnerKeysForTest));
      const phone = yield* issueLogin(server, AuthOwnerConnectScopes, "cloud-connect");
      const handshake = Buffer.alloc(32, 9).toString("base64url");
      const outer = Object.create(
        HttpServerRequest.fromWeb(new Request(`http://127.0.0.1:${server.port}${E2E_SOCKET_PATH}`)),
        { headers: { value: { host: `127.0.0.1:${server.port}` } } },
      ) as HttpServerRequest.HttpServerRequest;
      const login = yield* E2eSessionLogin.authenticate(phone.login(handshake), handshake).pipe(
        Effect.provideService(EnvironmentAuth.EnvironmentAuth, server.auth),
        Effect.provideService(SessionStore.SessionStore, server.sessions),
        Effect.provideService(HttpServerRequest.HttpServerRequest, outer),
      );
      expect(login?.trustedOwnerPhone).toBe(false);
      // Added before this socket opened: only ending its session gives it owner rights.
      expect(OwnerKeys.setOwnerPhoneFromMac(phone.proofKeyThumbprint)).toBe("changed");
      expect(OwnerKeys.ownerKeySessions(phone.proofKeyThumbprint)).toEqual([
        login!.session.sessionId,
      ]);
    }),
  ),
);
