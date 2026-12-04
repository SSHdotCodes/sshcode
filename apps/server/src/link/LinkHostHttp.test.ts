// @effect-diagnostics nodeBuiltinImport:off - real loopback HTTP server probes for LinkHostHttp middleware.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { NodeWS } from "@effect/platform-node-shared/NodeSocket";
import { assert, it } from "@effect/vitest";
import { LINK_LIMITS } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";

import { LinkHost, LinkHostRedeemError, type LinkHostShape } from "./LinkHost.ts";
import {
  LINK_HOST_MAX_SOCKETS,
  LINK_HOST_SOCKET_PATH,
  LinkHostRateLimit,
  linkClientBucket,
  makeLinkHostHttpLayers,
} from "./LinkHostHttp.ts";
import { LinkRuntime, type LinkRuntimeService } from "./LinkRuntime.ts";
import { RemoteLinksSwitch } from "./RemoteLinksSwitch.ts";

const REAL_SECRET = "real-invite-secret-192bit";
const RELAY_HOST = "env-test.t3.codes";

const makeStubHost = (options?: {
  readonly live?: () => boolean;
  readonly endpointHost?: string | null;
}) =>
  ({
    anyLiveLink: Effect.sync(() => options?.live?.() ?? true),
    isEndedInvite: () => Effect.succeed(false),
    ...(options && "endpointHost" in options
      ? { endpointHost: Effect.succeed(options.endpointHost ?? null) }
      : {}),
    redeemInvite: (secret: string) =>
      secret === REAL_SECRET
        ? Effect.succeed({
            access_token: "t3link_test_access_token",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "Bearer" as const,
            expires_in: 60,
            scope: "orchestration:read",
            match_code: "1234",
          })
        : Effect.fail(new LinkHostRedeemError({ reason: "invalid" })),
  }) as unknown as LinkHostShape;

const postTokenExchange = (port: number, secret: string, headers: Record<string, string> = {}) =>
  Effect.promise(
    () =>
      new Promise<number>((resolve, reject) => {
        const body = new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          subject_token: secret,
        }).toString();
        const req = NodeHttp.request(
          {
            hostname: "127.0.0.1",
            port,
            method: "POST",
            path: "/oauth/token",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              "content-length": String(Buffer.byteLength(body)),
              ...headers,
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end(body);
      }),
  );

const fakeRequest = (input: {
  readonly remoteAddress?: string;
  readonly headers: Record<string, string>;
}): HttpServerRequest.HttpServerRequest =>
  ({
    url: "/oauth/token",
    originalUrl: "/oauth/token",
    method: "POST",
    headers: input.headers,
    remoteAddress:
      input.remoteAddress === undefined ? Option.none() : Option.some(input.remoteAddress),
  }) as unknown as HttpServerRequest.HttpServerRequest;

it.live(
  "anonymous failed token exchanges across multiple IPs do not lock out legitimate invite redemptions",
  () =>
    Effect.gen(function* () {
      let live = false;
      const limiter = new LinkHostRateLimit();
      const { layerRoutes, layerTokenMiddleware } = makeLinkHostHttpLayers(limiter);
      const app = HttpRouter.serve(
        Layer.mergeAll(
          layerRoutes,
          HttpRouter.add("POST", "/oauth/token", HttpServerResponse.text("owner", { status: 400 })),
        ).pipe(Layer.provide(layerTokenMiddleware)),
        { disableLogger: true },
      ).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
        ),
        Layer.provideMerge(
          Layer.succeed(LinkHost, makeStubHost({ live: () => live, endpointHost: RELAY_HOST })),
        ),
        Layer.provideMerge(
          Layer.succeed(RemoteLinksSwitch, {
            enabled: Effect.succeed(true),
            state: Effect.succeed("on" as const),
            changes: Stream.empty,
          }),
        ),
      );
      const context = yield* Layer.build(app);
      const port = (Context.get(context, HttpServer.HttpServer).address as { port: number }).port;

      const relayHeaders = (ip: string) => ({
        host: RELAY_HOST,
        "cf-connecting-ip": ip,
        "x-forwarded-for": ip,
        "x-forwarded-proto": "https",
        "cf-ray": "test-ray-1",
      });

      // Attack BEFORE any invite even exists: 4 IPs x 5 junk secrets = 20 anonymous failures.
      for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.3", "198.51.100.4"]) {
        for (let i = 0; i < 5; i++) {
          assert.strictEqual(
            yield* postTokenExchange(port, `junk-before-${i}`, relayHeaders(ip)),
            404,
          );
        }
      }

      // Now the owner creates an invite (`live = true`).
      live = true;

      // Attacker's own IPs remain locked out (per-source limit still enforced).
      assert.strictEqual(
        yield* postTokenExchange(port, "junk-after", relayHeaders("198.51.100.1")),
        429,
      );

      // Legitimate recipient from a fresh IP redeems the valid one-time secret -> 200, never 429.
      assert.strictEqual(
        yield* postTokenExchange(port, REAL_SECRET, relayHeaders("203.0.113.77")),
        200,
      );

      // Even more distributed junk while live (another 4 IPs x 5 = 20 failures) still cannot
      // block a valid redemption from another fresh IP.
      for (const ip of ["198.51.100.11", "198.51.100.12", "198.51.100.13", "198.51.100.14"]) {
        for (let i = 0; i < 5; i++) {
          assert.strictEqual(
            yield* postTokenExchange(port, `junk-live-${i}`, relayHeaders(ip)),
            404,
          );
        }
      }
      assert.strictEqual(
        yield* postTokenExchange(port, REAL_SECRET, relayHeaders("203.0.113.88")),
        200,
      );
    }).pipe(Effect.scoped),
);

it("linkClientBucket ignores forwarded-IP headers from LAN/tailnet, direct loopback, and non-relay hosts", () => {
  // Direct LAN sender spoofing CF-Connecting-IP and X-Forwarded-For -> must bucket by peer socket IP.
  const lanReq = fakeRequest({
    remoteAddress: "192.168.1.50",
    headers: {
      host: RELAY_HOST,
      "cf-connecting-ip": "203.0.113.9",
      "x-forwarded-for": "203.0.113.10",
      "cf-ray": "spoofed-ray",
    },
  });
  assert.strictEqual(linkClientBucket(lanReq, RELAY_HOST), "192.168.1.50");

  // Direct Tailnet sender spoofing headers -> must bucket by Tailscale peer IP.
  const tailnetReq = fakeRequest({
    remoteAddress: "::ffff:100.64.12.34",
    headers: {
      host: RELAY_HOST,
      "cf-connecting-ip": "198.51.100.99",
      "x-forwarded-for": "198.51.100.99",
    },
  });
  assert.strictEqual(linkClientBucket(tailnetReq, RELAY_HOST), "100.64.12.34");

  // Direct loopback request with loopback Host (not through relay) -> ignore spoofed headers.
  const directLoopback = fakeRequest({
    remoteAddress: "127.0.0.1",
    headers: {
      host: "127.0.0.1:3773",
      "cf-connecting-ip": "203.0.113.55",
      "x-forwarded-for": "203.0.113.55",
    },
  });
  assert.strictEqual(linkClientBucket(directLoopback, RELAY_HOST), "127.0.0.1");

  // Loopback proxy for a different Host (e.g. Tailscale Serve) -> ignore spoofed CF-Connecting-IP.
  const tailscaleServe = fakeRequest({
    remoteAddress: "127.0.0.1",
    headers: {
      host: "macbook.tail1234.ts.net",
      "cf-connecting-ip": "203.0.113.55",
      "x-forwarded-for": "100.64.9.9",
    },
  });
  assert.strictEqual(linkClientBucket(tailscaleServe, RELAY_HOST), "127.0.0.1");

  // Genuine T3 Connect relay request (loopback socket + matching managed endpoint Host + proxy headers).
  const relayCf = fakeRequest({
    remoteAddress: "127.0.0.1",
    headers: {
      host: RELAY_HOST,
      "cf-connecting-ip": "203.0.113.42",
      "x-forwarded-for": "198.51.100.1, 203.0.113.42",
      "cf-ray": "abc123",
    },
  });
  assert.strictEqual(linkClientBucket(relayCf, RELAY_HOST), "203.0.113.42");

  // Relay fallback to X-Forwarded-For uses the rightmost hop (proxy-appended), not spoofed leftmost.
  const relayXff = fakeRequest({
    remoteAddress: "::ffff:127.0.0.1",
    headers: {
      host: RELAY_HOST,
      "x-forwarded-for": "198.51.100.1, 203.0.113.43",
    },
  });
  assert.strictEqual(linkClientBucket(relayXff, RELAY_HOST), "203.0.113.43");

  // When not signed in to T3 Connect (trustedRelayHost === null), never trust forwarded headers.
  assert.strictEqual(linkClientBucket(relayCf, null), "127.0.0.1");
});

it.live(
  "direct loopback caller without relay Host cannot rotate CF-Connecting-IP to evade per-source lockout",
  () =>
    Effect.gen(function* () {
      const limiter = new LinkHostRateLimit();
      const { layerRoutes, layerTokenMiddleware } = makeLinkHostHttpLayers(limiter);
      const app = HttpRouter.serve(
        Layer.mergeAll(
          layerRoutes,
          HttpRouter.add("POST", "/oauth/token", HttpServerResponse.text("owner", { status: 400 })),
        ).pipe(Layer.provide(layerTokenMiddleware)),
        { disableLogger: true },
      ).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
        ),
        Layer.provideMerge(Layer.succeed(LinkHost, makeStubHost({ endpointHost: RELAY_HOST }))),
        Layer.provideMerge(
          Layer.succeed(RemoteLinksSwitch, {
            enabled: Effect.succeed(true),
            state: Effect.succeed("on" as const),
            changes: Stream.empty,
          }),
        ),
      );
      const context = yield* Layer.build(app);
      const port = (Context.get(context, HttpServer.HttpServer).address as { port: number }).port;

      // 5 bad attempts directly to 127.0.0.1:<port>, each forging a different CF-Connecting-IP.
      for (let i = 0; i < 5; i++) {
        assert.strictEqual(
          yield* postTokenExchange(port, `bad-${i}`, {
            "cf-connecting-ip": `198.51.100.${i + 1}`,
          }),
          404,
        );
      }
      // 6th attempt with yet another forged IP must STILL hit 429 because all 6 bucketed as 127.0.0.1.
      assert.strictEqual(
        yield* postTokenExchange(port, "bad-5", {
          "cf-connecting-ip": "198.51.100.99",
        }),
        429,
      );
    }).pipe(Effect.scoped),
);

const startPendingWsServer = (options?: {
  readonly onAttach?: (input: {
    readonly linkId: string;
    readonly socket: {
      readonly onMessage: (h: (d: string | Uint8Array, isBinary: boolean) => void) => void;
      readonly onClose: (h: (code: number, reason: string) => void) => void;
    };
  }) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const stubHost = {
      anyLiveLink: Effect.succeed(true),
      endpointHost: Effect.succeed(RELAY_HOST),
      authorizeSocket: (token: string) => {
        if (!token.startsWith("t3link_")) return Effect.succeed("unknown" as const);
        return Effect.succeed({
          shareId: token.slice("t3link_".length),
          sessionId: `sess-${token}`,
          matchCode: "1234",
          approved: false,
        });
      },
      recordContact: () => Effect.void,
      awaitApproval: () => Effect.never,
      awaitInvalidation: () => Effect.never,
      unlinkFromPeer: () => Effect.void,
    } as unknown as LinkHostShape;

    const stubRuntime = {
      attachHostSocket: (input: {
        readonly linkId: string;
        readonly socket: {
          readonly onMessage: (h: (d: string | Uint8Array, isBinary: boolean) => void) => void;
          readonly onClose: (h: (code: number, reason: string) => void) => void;
        };
      }) => (options?.onAttach ? options.onAttach(input) : Effect.void),
      getLink: () => Effect.succeed(undefined),
      notifyHostApproved: () => Effect.void,
    } as unknown as LinkRuntimeService;

    const { layerRoutes, layerTokenMiddleware } = makeLinkHostHttpLayers(new LinkHostRateLimit());
    const app = HttpRouter.serve(layerRoutes.pipe(Layer.provide(layerTokenMiddleware)), {
      disableLogger: true,
    }).pipe(
      // Match server.ts:416 main-server WebSocket options (perMessageDeflate on, default 100 MiB maxPayload).
      Layer.provideMerge(
        NodeHttpServer.layer(NodeHttp.createServer, {
          host: "127.0.0.1",
          port: 0,
          websocket: { perMessageDeflate: true },
        }),
      ),
      Layer.provideMerge(Layer.succeed(LinkHost, stubHost)),
      Layer.provideMerge(Layer.succeed(LinkRuntime, stubRuntime)),
      Layer.provideMerge(
        Layer.succeed(RemoteLinksSwitch, {
          enabled: Effect.succeed(true),
          state: Effect.succeed("on" as const),
          changes: Stream.empty,
        }),
      ),
    );
    const context = yield* Layer.build(app);
    const port = (Context.get(context, HttpServer.HttpServer).address as { port: number }).port;
    return { port };
  });

const openLinkWs = (
  port: number,
  token: string,
  extraHeaders: Record<string, string> = {},
  perMessageDeflate = false,
) =>
  new Promise<
    | {
        readonly kind: "open";
        readonly ws: NodeWS.WebSocket;
        readonly headers: NodeHttp.IncomingHttpHeaders;
      }
    | { readonly kind: "http"; readonly status: number }
  >((resolve, reject) => {
    let settled = false;
    let upgradeHeaders: NodeHttp.IncomingHttpHeaders = {};
    const ws = new NodeWS.WebSocket(`ws://127.0.0.1:${port}${LINK_HOST_SOCKET_PATH}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        ...extraHeaders,
      },
      perMessageDeflate,
    });
    ws.once("upgrade", (res) => {
      upgradeHeaders = res.headers;
    });
    ws.once("open", () => {
      if (settled) return;
      settled = true;
      resolve({ kind: "open", ws, headers: upgradeHeaders });
    });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      ws.terminate();
      if (settled) return;
      settled = true;
      resolve({ kind: "http", status: res.statusCode ?? 0 });
    });
    ws.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });

it.live(
  "main-server Link WebSocket disables permessage-deflate and rejects frames over LINK_LIMITS.frameBytes before the handler",
  () =>
    Effect.gen(function* () {
      const received: Array<number> = [];
      const firstFrameSeen = yield* Deferred.make<void>();
      const { port } = yield* startPendingWsServer({
        onAttach: (input) =>
          Effect.sync(() => {
            input.socket.onMessage((data) => {
              received.push(typeof data === "string" ? data.length : data.byteLength);
              Deferred.doneUnsafe(firstFrameSeen, Effect.void);
            });
          }),
      });

      // Connect offering permessage-deflate; server must NOT negotiate compression.
      const conn = yield* Effect.promise(() => openLinkWs(port, "t3link_pending-frame", {}, true));
      assert.strictEqual(conn.kind, "open");
      if (conn.kind !== "open") return;
      yield* Effect.addFinalizer(() => Effect.sync(() => conn.ws.terminate()));

      assert.isUndefined(
        conn.headers["sec-websocket-extensions"],
        "Link WebSocket must not negotiate permessage-deflate",
      );

      // A valid frame within LINK_LIMITS.frameBytes reaches the handler.
      const validPayload = "x".repeat(1024);
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            conn.ws.send(validPayload, (err) => (err ? reject(err) : resolve()));
          }),
      );
      yield* Deferred.await(firstFrameSeen);
      assert.deepStrictEqual(received, [1024]);

      // A payload just above LINK_LIMITS.frameBytes must be rejected at the ws layer with 1009 and
      // never delivered to onMessage.
      const closeCode = yield* Effect.promise(
        () =>
          new Promise<number>((resolve) => {
            conn.ws.once("close", (code) => resolve(code));
            conn.ws.send("a".repeat(LINK_LIMITS.frameBytes + 1), () => {});
          }),
      );
      assert.strictEqual(closeCode, 1009);
      assert.deepStrictEqual(received, [1024]);

      // A 20 MiB compressible payload (review probe) with client perMessageDeflate offered is also
      // rejected with 1009 (never compressed/accepted) and 0 bytes reach onMessage.
      const bomb = yield* Effect.promise(() => openLinkWs(port, "t3link_pending-bomb", {}, true));
      assert.strictEqual(bomb.kind, "open");
      if (bomb.kind !== "open") return;
      yield* Effect.addFinalizer(() => Effect.sync(() => bomb.ws.terminate()));
      assert.isUndefined(bomb.headers["sec-websocket-extensions"]);
      const bombClose = yield* Effect.promise(
        () =>
          new Promise<number>((resolve) => {
            bomb.ws.once("close", (code) => resolve(code));
            bomb.ws.send("a".repeat(20 * 1024 * 1024), () => {});
          }),
      );
      assert.strictEqual(bombClose, 1009);
      assert.deepStrictEqual(received, [1024]);
    }).pipe(Effect.scoped),
);

it.live(
  "concurrent pending link sockets per share are bounded and superseded sockets close promptly",
  () =>
    Effect.gen(function* () {
      let currentOpen = 0;
      let peakOpen = 0;
      const closeWaiters: Array<() => void> = [];
      const { port } = yield* startPendingWsServer({
        onAttach: (input) =>
          Effect.sync(() => {
            currentOpen += 1;
            if (currentOpen > peakOpen) peakOpen = currentOpen;
            input.socket.onClose(() => {
              currentOpen -= 1;
              for (const notify of closeWaiters.splice(0)) notify();
            });
          }),
      });
      const waitForOpenCount = (target: number) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              const check = () => {
                if (currentOpen === target) resolve();
                else closeWaiters.push(check);
              };
              check();
            }),
        );

      // 1. Parallel burst: 8 simultaneous upgrades for the same pending share.
      const burst = yield* Effect.promise(() =>
        Promise.all(Array.from({ length: 8 }, () => openLinkWs(port, "t3link_burst-share"))),
      );
      const opened = burst.filter((r) => r.kind === "open");
      const rejected = burst.filter((r) => r.kind === "http");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const item of opened) item.ws.terminate();
        }),
      );
      assert.isAtLeast(opened.length, 1);
      assert.isAtLeast(
        rejected.length,
        1,
        "concurrent burst should reject excess upgrades with 503",
      );
      for (const item of rejected) {
        assert.strictEqual(item.status, 503);
      }
      // Every earlier upgraded socket in the burst is evicted so only 1 stays open and peak stays <= 2.
      yield* waitForOpenCount(1);
      assert.isAtMost(peakOpen, 2);
      const survivor = opened.find((item) => item.ws.readyState === NodeWS.WebSocket.OPEN);
      assert.isDefined(survivor);

      // 2. Sequential reconnect against a peer that stops reading (ignores Close 4001): the
      //    superseded socket is still forcibly destroyed promptly (within ~100ms, not 30s) and
      //    a 3rd socket arriving while the 1st is draining is rejected with 503.
      (survivor!.ws as unknown as { _socket: { pause: () => void } })._socket.pause();
      const second = yield* Effect.promise(() => openLinkWs(port, "t3link_burst-share"));
      assert.strictEqual(second.kind, "open");
      if (second.kind === "open") {
        yield* Effect.addFinalizer(() => Effect.sync(() => second.ws.terminate()));
      }
      const thirdWhileDraining = yield* Effect.promise(() =>
        openLinkWs(port, "t3link_burst-share"),
      );
      if (thirdWhileDraining.kind === "open") {
        thirdWhileDraining.ws.terminate();
      } else {
        assert.strictEqual(thirdWhileDraining.status, 503);
      }
      // Even though survivor paused reads and never sent a Close reply, server tears it down.
      yield* waitForOpenCount(1);
      assert.isAtMost(peakOpen, 2);

      // 3. Per-share pending upgrade rate cap: rotating through 15 distinct relay IPs for the same
      //    pending share hits 429 after 10 upgrades in one minute.
      const statuses: Array<number> = [];
      for (let i = 0; i < 15; i++) {
        const res = yield* Effect.promise(() =>
          openLinkWs(port, "t3link_churn-share", {
            host: RELAY_HOST,
            "cf-connecting-ip": `203.0.113.${i + 1}`,
            "x-forwarded-for": `203.0.113.${i + 1}`,
            "cf-ray": `ray-${i}`,
          }),
        );
        if (res.kind === "open") {
          statuses.push(101);
          res.ws.terminate();
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                if (res.ws.readyState === NodeWS.WebSocket.CLOSED) resolve();
                else res.ws.once("close", () => resolve());
              }),
          );
        } else {
          statuses.push(res.status);
        }
      }
      assert.strictEqual(
        statuses.filter((s) => s === 101).length,
        10,
        `expected 10 allowed upgrades for pending share, got ${JSON.stringify(statuses)}`,
      );
      assert.strictEqual(statuses[10], 429);
    }).pipe(Effect.scoped),
);

it.live(
  "LinkHost caps total concurrent link sockets at LINK_HOST_MAX_SOCKETS while still allowing an existing share to replace its own slot",
  () =>
    Effect.gen(function* () {
      const { port } = yield* startPendingWsServer();
      const sockets: Array<NodeWS.WebSocket> = [];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const ws of sockets) ws.terminate();
        }),
      );

      for (let i = 0; i < LINK_HOST_MAX_SOCKETS; i++) {
        const res = yield* Effect.promise(() =>
          openLinkWs(port, `t3link_cap-${i}`, {
            host: RELAY_HOST,
            "cf-connecting-ip": `203.0.113.${i + 1}`,
            "x-forwarded-for": `203.0.113.${i + 1}`,
            "cf-ray": `cap-ray-${i}`,
          }),
        );
        assert.strictEqual(res.kind, "open", `socket ${i} should open`);
        if (res.kind === "open") sockets.push(res.ws);
      }

      // A 33rd distinct pending share is rejected with 503.
      const overflow = yield* Effect.promise(() =>
        openLinkWs(port, "t3link_cap-overflow", {
          host: RELAY_HOST,
          "cf-connecting-ip": "203.0.113.200",
          "x-forwarded-for": "203.0.113.200",
          "cf-ray": "cap-ray-overflow",
        }),
      );
      assert.strictEqual(overflow.kind, "http");
      if (overflow.kind === "http") assert.strictEqual(overflow.status, 503);

      // Reconnecting an existing share still succeeds by replacing its own slot.
      const replaced = yield* Effect.promise(() =>
        openLinkWs(port, "t3link_cap-0", {
          host: RELAY_HOST,
          "cf-connecting-ip": "203.0.113.1",
          "x-forwarded-for": "203.0.113.1",
          "cf-ray": "cap-ray-replace",
        }),
      );
      assert.strictEqual(replaced.kind, "open");
      if (replaced.kind === "open") sockets.push(replaced.ws);
    }).pipe(Effect.scoped),
);
