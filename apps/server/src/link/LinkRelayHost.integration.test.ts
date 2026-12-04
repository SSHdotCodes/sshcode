// @effect-diagnostics nodeBuiltinImport:off - two-server relay proxy simulation uses loopback Node HTTP/HTTPS/Net and FS mode checks.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
  CommandId,
  type ThreadId,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import {
  CLOUD_ENDPOINT_HTTP_BASE_URL,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
} from "../cloud/config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as RemoteLinkService from "../orchestration-v2/RemoteLinkService.ts";
import * as WorkingThreadsHttp from "../orchestration-v2/WorkingThreadsHttp.ts";
import { httpRequestProvenance, isDirectLocalRequest } from "../requestProvenance.ts";
import * as ServerSettings from "../serverSettings.ts";
import { TEST_HOST_CERT, TEST_HOST_KEY } from "./fakeLinkHost.test-utils.ts";
import {
  LINK_HOST_INVITE_TTL_MS,
  LINK_HOST_STATE_FILE,
  LinkHost,
  makeLinkHost,
} from "./LinkHost.ts";
import {
  LINK_HOST_SOCKET_PATH,
  LinkHostRateLimit,
  makeLinkHostHttpLayers,
} from "./LinkHostHttp.ts";
import { linkCredentialSecretName } from "./LinkRemoteStore.ts";
import { LinkRuntime } from "./LinkRuntime.ts";
import * as LinkServices from "./LinkServices.ts";
import {
  HOST_NAME,
  ThreadIds,
  awaitRemote,
  awaitThread,
  createChat,
  makeRelayStackLayer,
  makeSideState,
  on,
  startDialerOnlyStack,
  type DialerOnlyStack,
  type SideState,
} from "./testkit/LinkRelayHost.testkit.ts";

/**
 * Two-server integration tests for the T3 Connect `LinkHost`.
 *
 * A loopback TLS proxy simulates the T3 Connect relay (forwarding HTTP + WebSocket upgrades from
 * 127.0.0.1 with realistic Cloudflare/relay headers: CF-Connecting-IP, X-Forwarded-For,
 * X-Forwarded-Proto, CF-Ray, Host: <managed-endpoint>).
 */

const TIMEOUT = 60_000;
const remote = Effect.service(RemoteLinkService.RemoteLinkService);
let seq = 0;
const commandId = (what: string) => CommandId.make(`relay-host-${what}-${++seq}`);
const utf8 = (value: string) => new TextEncoder().encode(value);

interface RelayHostStack {
  readonly name: "host";
  readonly context: DialerOnlyStack["context"];
  readonly mainPort: number;
  readonly stop: Effect.Effect<void>;
}

/**
 * Simulates the T3 Connect relay + cloudflared tunnel: accepts TLS on loopback (as `HOST_NAME`)
 * and forwards HTTP requests + WebSocket upgrades over loopback `127.0.0.1` to the host's main
 * HTTP server, injecting Cloudflare/relay forwarding headers on every forwarded request.
 */
const makeSimulatedRelayProxy = Effect.gen(function* () {
  let backendPort: number | undefined;
  let defaultClientIp = "203.0.113.42";

  const server = NodeHttps.createServer(
    { key: TEST_HOST_KEY, cert: TEST_HOST_CERT },
    (req, res) => {
      if (backendPort === undefined) {
        res.writeHead(502);
        res.end("No backend");
        return;
      }
      const clientIp =
        (typeof req.headers["x-test-client-ip"] === "string"
          ? req.headers["x-test-client-ip"]
          : undefined) ?? defaultClientIp;
      const forwardHeaders: NodeHttp.OutgoingHttpHeaders = {
        ...req.headers,
        host: req.headers.host ?? HOST_NAME,
        "cf-connecting-ip": clientIp,
        "x-forwarded-for": clientIp,
        "x-forwarded-proto": "https",
        "cf-ray": "simulated-relay-ray-1",
      };
      delete forwardHeaders["x-test-client-ip"];

      const upstream = NodeHttp.request(
        {
          hostname: "127.0.0.1",
          port: backendPort,
          method: req.method,
          path: req.url,
          headers: forwardHeaders,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
    },
  );

  server.on("upgrade", (req, clientSocket, head) => {
    if (backendPort === undefined) {
      clientSocket.destroy();
      return;
    }
    const clientIp =
      (typeof req.headers["x-test-client-ip"] === "string"
        ? req.headers["x-test-client-ip"]
        : undefined) ?? defaultClientIp;
    const upstream = NodeNet.connect(backendPort, "127.0.0.1", () => {
      const headerLines: Array<string> = [`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/1.1`];
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined || name.toLowerCase() === "x-test-client-ip") continue;
        const vals = Array.isArray(value) ? value : [value];
        for (const v of vals) headerLines.push(`${name}: ${v}`);
      }
      headerLines.push(`cf-connecting-ip: ${clientIp}`);
      headerLines.push(`x-forwarded-for: ${clientIp}`);
      headerLines.push("x-forwarded-proto: https");
      headerLines.push("cf-ray: simulated-relay-ws-1");
      upstream.write(`${headerLines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    clientSocket.on("error", () => upstream.destroy());
    upstream.on("error", () => clientSocket.destroy());
  });

  yield* Effect.acquireRelease(
    Effect.promise(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))),
    () => Effect.sync(() => server.close()),
  );

  return {
    port: (server.address() as NodeNet.AddressInfo).port,
    setBackend: (port: number | undefined) => {
      backendPort = port;
    },
    setClientIp: (ip: string) => {
      defaultClientIp = ip;
    },
  };
});

/** Sends an HTTPS request through the simulated relay proxy. */
const proxyRequest = (input: {
  readonly port: number;
  readonly method?: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}) =>
  Effect.promise(
    () =>
      new Promise<{
        readonly status: number;
        readonly headers: NodeHttp.IncomingHttpHeaders;
        readonly body: string;
      }>((resolve, reject) => {
        const bodyBytes = input.body !== undefined ? Buffer.from(input.body, "utf8") : undefined;
        const req = NodeHttps.request(
          {
            hostname: "127.0.0.1",
            port: input.port,
            servername: HOST_NAME,
            ca: TEST_HOST_CERT,
            rejectUnauthorized: true,
            method: input.method ?? "GET",
            path: input.path,
            headers: {
              Host: HOST_NAME,
              ...(bodyBytes !== undefined
                ? { "Content-Length": String(bodyBytes.byteLength) }
                : {}),
              ...input.headers,
            },
          },
          (res) => {
            const chunks: Array<Buffer> = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            );
          },
        );
        req.on("error", reject);
        if (bodyBytes !== undefined) req.write(bodyBytes);
        req.end();
      }),
  );

const startRelayHostedStack = (
  input: {
    readonly home: string;
    readonly cwd: string;
    readonly tlsPort: number;
    readonly remoteLinks?: boolean;
    readonly signedInToT3Connect?: boolean;
    readonly ownerTokenHits?: Array<string>;
  },
  side: SideState,
) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const serviceLayer = yield* makeRelayStackLayer(
      {
        home: input.home,
        cwd: input.cwd,
        tlsPort: input.tlsPort,
        remoteLinks: input.remoteLinks ?? true,
        withRelayLinkHost: true,
      },
      side,
    );

    const limiter = new LinkHostRateLimit();
    const { layerRoutes, layerTokenMiddleware } = makeLinkHostHttpLayers(limiter);

    // Minimal main-server routes alongside LinkHostHttp:
    // - WorkingThreadsHttp (`GET /api/local/activity`) proves relay loopback is never treated as local.
    // - Owner `POST /oauth/token` echo route proves owner bootstrap requests pass through with body intact.
    // - Owner-auth check route proves `LinkHost` bearer tokens are never accepted by `SessionStore`.
    const ownerRoutes = Layer.mergeAll(
      HttpRouter.add(
        "POST",
        "/oauth/token",
        Effect.gen(function* () {
          const req = yield* HttpServerRequest.HttpServerRequest;
          const body = yield* req.text;
          input.ownerTokenHits?.push(body);
          const form = new URLSearchParams(body);
          if (
            form.get("subject_token_type") !== AuthEnvironmentBootstrapTokenType ||
            form.get("requested_token_type") !== AuthAccessTokenType
          ) {
            return HttpServerResponse.jsonUnsafe({ error: "invalid_request" }, { status: 400 });
          }
          return HttpServerResponse.jsonUnsafe({
            owner_passthrough: true,
            subject_token: form.get("subject_token"),
          });
        }),
      ),
      HttpRouter.add(
        "GET",
        "/api/owner-check",
        Effect.gen(function* () {
          const req = yield* HttpServerRequest.HttpServerRequest;
          const sessions = yield* SessionStore.SessionStore;
          const auth = req.headers.authorization;
          if (!auth?.startsWith("Bearer ")) {
            return HttpServerResponse.empty({ status: 401 });
          }
          const verified = yield* sessions.verify(auth.slice(7)).pipe(Effect.result);
          return verified._tag === "Success"
            ? HttpServerResponse.jsonUnsafe({ ok: true })
            : HttpServerResponse.empty({ status: 401 });
        }),
      ),
      HttpRouter.add(
        "GET",
        "/api/test-local-check",
        Effect.gen(function* () {
          const req = yield* HttpServerRequest.HttpServerRequest;
          const provenance = httpRequestProvenance(req);
          return isDirectLocalRequest(provenance)
            ? HttpServerResponse.jsonUnsafe({ local: true })
            : HttpServerResponse.jsonUnsafe(
                { local: false, proxied: provenance.proxied, hostLocal: provenance.hostLocal },
                { status: 403 },
              );
        }),
      ),
    );

    const mainServerLayer = HttpRouter.serve(
      Layer.mergeAll(layerRoutes, WorkingThreadsHttp.layer, ownerRoutes).pipe(
        Layer.provide(layerTokenMiddleware),
      ),
      { disableLogger: true },
    ).pipe(
      Layer.provide(Layer.succeed(SqlClient.SqlClient, {} as SqlClient.SqlClient)),
      Layer.provideMerge(
        NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
      ),
      Layer.provideMerge(serviceLayer),
    );

    const context = yield* Layer.buildWithScope(mainServerLayer, scope);
    // Ensure LinkRuntime and LinkHost are instantiated.
    Context.get(context as unknown as Context.Context<LinkRuntime>, LinkRuntime);
    Context.get(context as unknown as Context.Context<LinkHost>, LinkHost);

    // Seed T3 Connect managed endpoint secrets when signed in.
    if (input.signedInToT3Connect !== false) {
      const secrets = Context.get(
        context as unknown as Context.Context<ServerSecretStore.ServerSecretStore>,
        ServerSecretStore.ServerSecretStore,
      );
      yield* secrets.set(CLOUD_ENDPOINT_HTTP_BASE_URL, utf8(`https://${HOST_NAME}`));
      yield* secrets.set(
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        utf8('{"providerKind":"cloudflare_tunnel"}'),
      );
    }

    const server = Context.get(
      context as unknown as Context.Context<HttpServer.HttpServer>,
      HttpServer.HttpServer,
    );
    const address = server.address;
    if (typeof address === "string" || !("port" in address)) {
      throw new Error("Expected TCP listening address");
    }

    return {
      name: "host" as const,
      context: context as unknown as DialerOnlyStack["context"],
      mainPort: address.port,
      stop: Scope.close(scope, Exit.void),
    } satisfies RelayHostStack;
  });

type AnyRelayStack = RelayHostStack | DialerOnlyStack;

const commandOn = (
  stack: AnyRelayStack,
  input: Parameters<RemoteLinkService.RemoteLinkServiceShape["command"]>[0],
  caller?: Parameters<RemoteLinkService.RemoteLinkServiceShape["command"]>[1],
) =>
  on(
    stack,
    Effect.flatMap(remote, (service) => service.command(input, caller)),
  );

const sendOn = (
  stack: AnyRelayStack,
  threadId: ThreadId,
  linkId: CommandId,
  text: string,
  key: string,
) =>
  on(
    stack,
    Effect.flatMap(remote, (service) => service.send({ threadId, linkId, text, key })),
  );

const messagesOf = (threadId: ThreadId) =>
  Effect.flatMap(Effect.service(Orchestrator.OrchestratorV2), (orchestrator) =>
    Effect.map(orchestrator.getThreadProjection(threadId), (projection) => projection.messages),
  );

const linkedMessages = (stack: AnyRelayStack, threadId: ThreadId, count: number) =>
  on(
    stack,
    awaitThread(
      threadId,
      Effect.map(messagesOf(threadId), (messages) => {
        const linked = messages.filter((message) => message.linkedPeer !== undefined);
        return linked.length >= count ? linked : undefined;
      }),
    ),
  );

const runLive = <E>(
  name: string,
  body: () => Effect.Effect<void, E, Scope.Scope | NodeServices.NodeServices>,
) => it.live(name, () => body().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), TIMEOUT);

runLive(
  "T3 Connect relay-hosted LinkHost works end-to-end, enforces hashed one-time secrets, Approve gate, provenance, path/Origin checks, rate limits, and 404 when off",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const relay = yield* makeSimulatedRelayProxy;
      const hostHome = yield* fs.makeTempDirectoryScoped({ prefix: "link-relay-host-" });
      const dialerHome = yield* fs.makeTempDirectoryScoped({ prefix: "link-relay-dialer-" });
      const hostCwd = yield* checkpointWorkspace("link-relay-host");
      const dialerCwd = yield* checkpointWorkspace("link-relay-dialer");
      const sides = { host: yield* makeSideState, dialer: yield* makeSideState };
      const ownerTokenHits: Array<string> = [];

      const host = yield* startRelayHostedStack(
        {
          home: hostHome,
          cwd: hostCwd,
          tlsPort: relay.port,
          signedInToT3Connect: true,
          ownerTokenHits,
        },
        sides.host,
      );
      relay.setBackend(host.mainPort);
      const dialer = yield* startDialerOnlyStack(
        { home: dialerHome, cwd: dialerCwd, tlsPort: relay.port, remoteLinks: true },
        sides.dialer,
      );
      yield* Effect.addFinalizer(() => Effect.all([dialer.stop, host.stop], { discard: true }));

      assert.isTrue(Option.isSome(Context.getOption(host.context, LinkHost)));

      // 2. Capability `threadLinksRemoteInvites` reports "ok" when signed in to T3 Connect.
      const inviteStatus = yield* on(
        host,
        Effect.flatMap(Effect.service(LinkServices.RemoteLinkInvites), (inv) => inv.status),
      );
      assert.strictEqual(inviteStatus, "ok");

      // 3. Before any invite is live, /link, /link.js, and /api/link/v1/ws all return 404.
      assert.strictEqual((yield* proxyRequest({ port: relay.port, path: "/link" })).status, 404);
      assert.strictEqual((yield* proxyRequest({ port: relay.port, path: "/link.js" })).status, 404);
      assert.strictEqual(
        (yield* proxyRequest({ port: relay.port, path: LINK_HOST_SOCKET_PATH })).status,
        404,
      );

      // 4. Relay provenance check: direct loopback passes `isDirectLocalRequest` (200), while
      //    requests forwarded from loopback by the simulated relay proxy (with CF-Connecting-IP,
      //    X-Forwarded-For, Host: <managed-endpoint>) are NEVER treated as local (403 on both
      //    `/api/test-local-check` and real `WorkingThreadsHttp` `/api/local/activity`).
      const directLocalStatus = yield* Effect.promise(
        () =>
          new Promise<number>((resolve, reject) => {
            const req = NodeHttp.get(
              { hostname: "127.0.0.1", port: host.mainPort, path: "/api/test-local-check" },
              (res) => {
                res.resume();
                resolve(res.statusCode ?? 0);
              },
            );
            req.on("error", reject);
          }),
      );
      assert.strictEqual(directLocalStatus, 200);
      const relayLocalCheck = yield* proxyRequest({
        port: relay.port,
        path: "/api/test-local-check",
      });
      assert.strictEqual(relayLocalCheck.status, 403);
      assert.deepStrictEqual(JSON.parse(relayLocalCheck.body), {
        local: false,
        proxied: true,
        hostLocal: false,
      });
      const activityCheck = yield* proxyRequest({ port: relay.port, path: "/api/local/activity" });
      assert.strictEqual(activityCheck.status, 403);

      // 5. Create chats and host invite over T3 Connect endpoint URL.
      yield* on(host, createChat(ThreadIds.host, "Relay host chat", hostCwd));
      yield* on(dialer, createChat(ThreadIds.dialer, "Relay dialer chat", dialerCwd));
      yield* fs.writeFileString(
        NodePath.join(hostCwd, "relay-hello.txt"),
        "hello from relay host\n",
      );

      const created = yield* commandOn(host, {
        action: "create-invite",
        commandId: commandId("create"),
        threadId: ThreadIds.host,
        audience: "own",
      });
      assert.isDefined(created.linkId);
      assert.isDefined(created.inviteUrl);
      assert.isTrue(created.inviteUrl!.startsWith(`https://${HOST_NAME}/link#v=1&s=`));
      const inviteSecret = decodeURIComponent(created.inviteUrl!.split("&s=")[1]!);

      // 6. On-disk state file `link-host.json` is 0600 and stores ONLY hashed invite secret (never plaintext).
      const stateFile = NodePath.join(hostHome, "userdata", LINK_HOST_STATE_FILE);
      const stat = NodeFS.statSync(stateFile);
      assert.strictEqual(stat.mode & 0o777, 0o600);
      const stateText = NodeFS.readFileSync(stateFile, "utf8");
      assert.notInclude(stateText, inviteSecret);

      // 7. /link and /link.js serve CSP-hardened HTML + history-scrubbing script while invite is live;
      //    extra paths return 404.
      const linkPage = yield* proxyRequest({ port: relay.port, path: "/link" });
      assert.strictEqual(linkPage.status, 200);
      assert.include(linkPage.headers["content-security-policy"] ?? "", "script-src 'self'");
      assert.strictEqual(linkPage.headers["referrer-policy"], "no-referrer");
      assert.strictEqual(linkPage.headers["x-frame-options"], "DENY");
      const linkJs = yield* proxyRequest({ port: relay.port, path: "/link.js" });
      assert.strictEqual(linkJs.status, 200);
      assert.include(linkJs.body, "history.replaceState");
      assert.strictEqual(
        (yield* proxyRequest({ port: relay.port, path: "/link/extra" })).status,
        404,
      );

      // 8. Host refuses pasting its own invite.
      const selfPaste = yield* Effect.flip(
        commandOn(host, {
          action: "paste-invite",
          commandId: commandId("self-paste"),
          threadId: ThreadIds.host,
          inviteUrl: created.inviteUrl!,
          audience: "own",
        }),
      );
      assert.include(selfPaste.message, "another computer");

      // 9. Owner POST /oauth/token (with subject_token_type + requested_token_type) passes through
      //    linkHostToken middleware untouched with body intact.
      const ownerTokenRes = yield* proxyRequest({
        port: relay.port,
        method: "POST",
        path: "/oauth/token",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: AuthTokenExchangeGrantType,
          subject_token: "owner-bootstrap-token-xyz",
          subject_token_type: AuthEnvironmentBootstrapTokenType,
          requested_token_type: AuthAccessTokenType,
        }).toString(),
      });
      assert.strictEqual(ownerTokenRes.status, 200);
      assert.deepStrictEqual(JSON.parse(ownerTokenRes.body), {
        owner_passthrough: true,
        subject_token: "owner-bootstrap-token-xyz",
      });
      assert.strictEqual(ownerTokenHits.length, 1);

      // 10. Dialer pastes the invite through the simulated loopback relay proxy.
      const pasted = yield* commandOn(dialer, {
        action: "paste-invite",
        commandId: commandId("paste"),
        threadId: ThreadIds.dialer,
        inviteUrl: created.inviteUrl!,
        audience: "own",
      });
      assert.isDefined(pasted.linkId);
      assert.match(pasted.matchCode ?? "", /^\d{4}$/);

      // 11. One-time secret invariant: redeeming the same invite secret a second time fails (404).
      const replayRedeem = yield* proxyRequest({
        port: relay.port,
        method: "POST",
        path: "/oauth/token",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: AuthTokenExchangeGrantType,
          subject_token: inviteSecret,
        }).toString(),
      });
      assert.strictEqual(replayRedeem.status, 404);

      // 12. Approve gate: host shows pending request with matching 4-digit matchCode, and link stays
      //     pending (never auto-approved).
      const hostLink = created.linkId!;
      const dialerLink = pasted.linkId!;
      const hostPending = yield* on(
        host,
        awaitRemote(
          ThreadIds.host,
          hostLink,
          (link) =>
            link.state === "pending" && link.matchCode !== undefined && link.peerName !== "",
        ),
      );
      assert.strictEqual(hostPending.matchCode, pasted.matchCode);

      // Verify bearer token on disk is ONLY hashed (never plaintext) and cannot authenticate owner routes.
      const dialerSecrets = Context.get(
        dialer.context as Context.Context<ServerSecretStore.ServerSecretStore>,
        ServerSecretStore.ServerSecretStore,
      );
      const dialerBearerOpt = yield* dialerSecrets.get(linkCredentialSecretName(dialerLink));
      assert.isTrue(Option.isSome(dialerBearerOpt));
      const dialerBearer = new TextDecoder().decode(Option.getOrThrow(dialerBearerOpt));
      assert.notInclude(NodeFS.readFileSync(stateFile, "utf8"), dialerBearer);

      // Link bearer token is isolated from SessionStore: owner route rejects it with 401.
      const ownerRouteWithLinkToken = yield* proxyRequest({
        port: relay.port,
        path: "/api/owner-check",
        headers: { Authorization: `Bearer ${dialerBearer}` },
      });
      assert.strictEqual(ownerRouteWithLinkToken.status, 401);

      // Origin header (even empty string) on /api/link/v1/ws is rejected with 404.
      const originRejected = yield* proxyRequest({
        port: relay.port,
        path: LINK_HOST_SOCKET_PATH,
        headers: {
          Authorization: `Bearer ${dialerBearer}`,
          Origin: "",
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version": "13",
        },
      });
      assert.strictEqual(originRejected.status, 404);

      // 13. Host owner approves -> both sides transition active and exchange messages + folder reads.
      yield* commandOn(host, {
        action: "approve",
        commandId: commandId("approve"),
        threadId: ThreadIds.host,
        linkId: hostLink,
      });
      yield* on(
        host,
        awaitRemote(ThreadIds.host, hostLink, (link) => link.state === "active"),
      );
      yield* on(
        dialer,
        awaitRemote(ThreadIds.dialer, dialerLink, (link) => link.state === "active"),
      );

      yield* sendOn(dialer, ThreadIds.dialer, dialerLink, "Hello via T3 Connect relay!", "r1");
      const hostMsgs = yield* linkedMessages(host, ThreadIds.host, 1);
      assert.strictEqual(hostMsgs[0]?.text, "Hello via T3 Connect relay!");

      yield* sendOn(host, ThreadIds.host, hostLink, "Reply from relay-hosted computer.", "r2");
      const dialerMsgs = yield* linkedMessages(dialer, ThreadIds.dialer, 1);
      assert.strictEqual(dialerMsgs[0]?.text, "Reply from relay-hosted computer.");

      // Folder read through the relay-hosted link works end-to-end.
      yield* on(
        dialer,
        awaitRemote(ThreadIds.dialer, dialerLink, (link) => link.peerFolder?.access === "read"),
      );
      const readRes = yield* on(
        dialer,
        Effect.flatMap(remote, (service) =>
          service.readFiles({
            threadId: ThreadIds.dialer,
            linkId: dialerLink,
            request: { op: "read", args: { path: "relay-hello.txt" } },
          }),
        ),
      );
      assert.isTrue(readRes.response.ok, `readFiles failed: ${JSON.stringify(readRes.response)}`);
      if (readRes.response.ok && "text" in readRes.response.result) {
        assert.include(readRes.response.result.text, "hello from relay host");
      } else {
        assert.fail("expected file read text from relay host");
      }

      // 14. Rate-limit test: 5 failed pairing attempts from one CF-Connecting-IP (forwarded from
      //     loopback!) lock out that IP with 429 on the 6th attempt.
      relay.setClientIp("198.51.100.77");
      for (let i = 0; i < 5; i++) {
        const res = yield* proxyRequest({
          port: relay.port,
          method: "POST",
          path: "/oauth/token",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: AuthTokenExchangeGrantType,
            subject_token: `wrong-secret-${i}`,
          }).toString(),
        });
        assert.strictEqual(res.status, 404);
      }
      const lockedOut = yield* proxyRequest({
        port: relay.port,
        method: "POST",
        path: "/oauth/token",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: AuthTokenExchangeGrantType,
          subject_token: "wrong-secret-6",
        }).toString(),
      });
      assert.strictEqual(lockedOut.status, 429);

      // 15. Switch off -> immediately ends live link and returns 404 on EVERY Link route (even with
      //     the previously active bearer token).
      relay.setClientIp("203.0.113.99");
      yield* on(
        host,
        Effect.flatMap(Effect.service(LinkServices.RemoteLinksSwitch), (sw) => sw.turnOff!),
      );
      yield* on(
        host,
        Effect.flatMap(Effect.service(ServerSettings.ServerSettingsService), (s) =>
          Effect.map(s.getSettings, (v) => assert.isFalse(v.remoteLinks === true)),
        ),
      );
      assert.strictEqual((yield* proxyRequest({ port: relay.port, path: "/link" })).status, 404);
      assert.strictEqual((yield* proxyRequest({ port: relay.port, path: "/link.js" })).status, 404);
      const wsWhileOff = yield* proxyRequest({
        port: relay.port,
        path: LINK_HOST_SOCKET_PATH,
        headers: {
          Authorization: `Bearer ${dialerBearer}`,
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version": "13",
        },
      });
      assert.strictEqual(wsWhileOff.status, 404);
    }),
);

runLive(
  "threadLinksRemoteInvites reports no-guest-address without T3 Connect, ok with T3 Connect, and encryption-required under E2E require",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const relay = yield* makeSimulatedRelayProxy;
      const hostHome = yield* fs.makeTempDirectoryScoped({ prefix: "link-relay-cap-" });
      const hostCwd = yield* checkpointWorkspace("link-relay-cap");
      const side = yield* makeSideState;

      // Signed out of T3 Connect -> "no-guest-address".
      const host = yield* startRelayHostedStack(
        {
          home: hostHome,
          cwd: hostCwd,
          tlsPort: relay.port,
          signedInToT3Connect: false,
        },
        side,
      );
      yield* Effect.addFinalizer(() => host.stop);
      yield* on(host, createChat(ThreadIds.host, "Cap host chat", hostCwd));

      const readInvites = on(
        host,
        Effect.flatMap(Effect.service(LinkServices.RemoteLinkInvites), (inv) => inv.status),
      );
      assert.strictEqual(yield* readInvites, "no-guest-address");
      const refused = yield* Effect.flip(
        commandOn(host, {
          action: "create-invite",
          commandId: commandId("no-connect"),
          threadId: ThreadIds.host,
          audience: "own",
        }),
      );
      assert.strictEqual(refused.reason, "no-guest-address");

      // Sign in to T3 Connect -> immediately reports "ok" and creates invite.
      const secrets = Context.get(
        host.context as Context.Context<ServerSecretStore.ServerSecretStore>,
        ServerSecretStore.ServerSecretStore,
      );
      yield* secrets.set(CLOUD_ENDPOINT_HTTP_BASE_URL, utf8(`https://${HOST_NAME}`));
      yield* secrets.set(
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        utf8('{"providerKind":"cloudflare_tunnel"}'),
      );
      assert.strictEqual(yield* readInvites, "ok");

      const created = yield* commandOn(host, {
        action: "create-invite",
        commandId: commandId("with-connect"),
        threadId: ThreadIds.host,
        audience: "own",
      });
      assert.isDefined(created.inviteUrl);

      // Revoking T3 Connect returns to "no-guest-address".
      yield* secrets.set(CLOUD_LINK_REVOKED, utf8("revoked"));
      assert.strictEqual(yield* readInvites, "no-guest-address");
      yield* secrets.remove(CLOUD_LINK_REVOKED);
      assert.strictEqual(yield* readInvites, "ok");

      // Requiring end-to-end encryption flips to "encryption-required" and ends live invites.
      yield* Ref.set(side.require, "on");
      yield* PubSub.publish(side.requireChanges, {
        t: "devices-changed",
        change: "require-on",
        label: "test",
        at: "2026-12-03T00:00:00.000Z",
      });
      assert.strictEqual(yield* readInvites, "encryption-required");
    }),
);

runLive(
  "ended relay-hosted link returns 401 for revoked bearer token while switch is on and 404 for unknown token",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const relay = yield* makeSimulatedRelayProxy;
      const hostHome = yield* fs.makeTempDirectoryScoped({ prefix: "link-relay-end-host-" });
      const dialerHome = yield* fs.makeTempDirectoryScoped({ prefix: "link-relay-end-dialer-" });
      const hostCwd = yield* checkpointWorkspace("link-relay-end-host");
      const dialerCwd = yield* checkpointWorkspace("link-relay-end-dialer");
      const sides = { host: yield* makeSideState, dialer: yield* makeSideState };

      const host = yield* startRelayHostedStack(
        { home: hostHome, cwd: hostCwd, tlsPort: relay.port, signedInToT3Connect: true },
        sides.host,
      );
      relay.setBackend(host.mainPort);
      const dialer = yield* startDialerOnlyStack(
        { home: dialerHome, cwd: dialerCwd, tlsPort: relay.port, remoteLinks: true },
        sides.dialer,
      );
      yield* Effect.addFinalizer(() => Effect.all([dialer.stop, host.stop], { discard: true }));

      yield* on(host, createChat(ThreadIds.host, "End host chat", hostCwd));
      yield* on(dialer, createChat(ThreadIds.dialer, "End dialer chat", dialerCwd));
      const created = yield* commandOn(host, {
        action: "create-invite",
        commandId: commandId("end-create"),
        threadId: ThreadIds.host,
        audience: "own",
      });
      const pasted = yield* commandOn(dialer, {
        action: "paste-invite",
        commandId: commandId("end-paste"),
        threadId: ThreadIds.dialer,
        inviteUrl: created.inviteUrl!,
        audience: "own",
      });
      const hostLink = created.linkId!;
      const dialerLink = pasted.linkId!;
      yield* on(
        host,
        awaitRemote(ThreadIds.host, hostLink, (link) => link.matchCode !== undefined),
      );
      const dialerSecrets = Context.get(
        dialer.context as Context.Context<ServerSecretStore.ServerSecretStore>,
        ServerSecretStore.ServerSecretStore,
      );
      const dialerBearer = new TextDecoder().decode(
        Option.getOrThrow(yield* dialerSecrets.get(linkCredentialSecretName(dialerLink))),
      );

      // Decline on host -> ends the link; switch remains ON.
      yield* commandOn(host, {
        action: "decline",
        commandId: commandId("end-decline"),
        threadId: ThreadIds.host,
        linkId: hostLink,
      });

      const upgradeHeaders = (token: string) => ({
        Authorization: `Bearer ${token}`,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
      });
      // Ended credential gets 401 so an offline dialer learns immediately; unknown credential gets 404.
      const revokedRes = yield* proxyRequest({
        port: relay.port,
        path: LINK_HOST_SOCKET_PATH,
        headers: upgradeHeaders(dialerBearer),
      });
      assert.strictEqual(revokedRes.status, 401);
      const unknownRes = yield* proxyRequest({
        port: relay.port,
        path: LINK_HOST_SOCKET_PATH,
        headers: upgradeHeaders("t3link_totally_unknown_token"),
      });
      assert.strictEqual(unknownRes.status, 404);
    }),
);

it.effect(
  "LinkHost expires unapproved invites at 24h and boots locked down on corrupt state file",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-host-unit-" });
      const host = yield* makeLinkHost({
        stateDir,
        endpointOrigin: Effect.succeed(`https://${HOST_NAME}`),
      });

      const invite = yield* host.seam.createInvite({
        linkId: CommandId.make("ignored"),
        threadId: ThreadIds.host,
        audience: "own",
      });
      const secret = decodeURIComponent(invite.inviteUrl.split("&s=")[1]!);
      assert.isTrue(yield* host.anyLiveLink);

      // Advance TestClock past 24h invite TTL -> invite expires and cannot be redeemed.
      yield* TestClock.adjust(`${LINK_HOST_INVITE_TTL_MS + 1} millis`);
      assert.isFalse(yield* host.anyLiveLink);
      const expiredRedeem = yield* host.redeemInvite(secret).pipe(Effect.result);
      assert.strictEqual(expiredRedeem._tag, "Failure");

      // Corrupt state file -> new LinkHost instance boots fail-closed (invitesReady=false, refuses all).
      const corruptDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-host-corrupt-" });
      yield* fs.writeFileString(NodePath.join(corruptDir, LINK_HOST_STATE_FILE), "{not valid json");
      const locked = yield* makeLinkHost({
        stateDir: corruptDir,
        endpointOrigin: Effect.succeed(`https://${HOST_NAME}`),
      });
      assert.isFalse(yield* locked.invitesReady);
      assert.isFalse(yield* locked.anyLiveLink);
      const refusedCreate = yield* locked.seam
        .createInvite({
          linkId: CommandId.make("corrupt"),
          threadId: ThreadIds.host,
          audience: "own",
        })
        .pipe(Effect.result);
      assert.strictEqual(refusedCreate._tag, "Failure");
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, LinkServices.layerFixed("on"))),
    ),
);
