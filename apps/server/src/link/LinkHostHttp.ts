import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { NodeWS } from "@effect/platform-node-shared/NodeSocket";
import { LINK_LIMITS } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { routedPath } from "../auth/mcpOAuthHttp.ts";
import { registerRoute, routeMiddleware } from "../http/routeRegistry.ts";
import { httpRequestProvenance } from "../requestProvenance.ts";
import { wrapNodeWebSocket } from "./LinkDialerTransport.ts";
import { LinkHost, type LinkHostAuthorizedDevice, type LinkHostShape } from "./LinkHost.ts";
import { LINK_INVITE_HTML, LINK_INVITE_SCRIPT } from "./linkInvitePage.ts";
import { LinkRuntime, type LinkRuntimeService } from "./LinkRuntime.ts";
import { LINK_SOCKET_REPLACED_CLOSE_CODE } from "./LinkSocketSession.ts";
import { RemoteLinksSwitch } from "./RemoteLinksSwitch.ts";

/**
 * Main-server HTTP and WebSocket routes for the T3 Connect `LinkHost`.
 *
 * Routes:
 * - `GET /link` — static CSP-safe invite page (404 when off or no `LinkHost` invite/link is live)
 * - `GET /link.js` — self-hosted fragment parser + history scrubber (404 when off or none live)
 * - `GET /api/link/v1/ws` — bearer-authenticated `sshcode-link/1` socket (404 when off, rejects
 *   any `Origin` header, 401 for ended credentials while switch is on)
 * - `POST /oauth/token` (middleware) — redeems one-time Link invite secrets ONLY when `remoteLinks`
 *   is on and the request is a Link token exchange (no `DPoP`, no `Origin`, no owner
 *   `subject_token_type`/`requested_token_type`). Never treats loopback/relay requests as local.
 */

export const LINK_HOST_SOCKET_PATH = "/api/link/v1/ws";
/** Global concurrent LinkHost WebSocket ceiling. */
export const LINK_HOST_MAX_SOCKETS = 32;
/** Max concurrent in-flight sockets per share (1 active + at most 1 draining on replacement). */
const LINK_HOST_MAX_SOCKETS_PER_SHARE_IN_FLIGHT = 2;
/** Grace period for a superseded socket to finish its 4001 close handshake before hard destroy. */
const LINK_HOST_EVICT_GRACE_MS = 100;
/** `ws` close handshake timeout on LinkHost sockets so stalled peers cannot linger for 30 s. */
const LINK_HOST_WS_CLOSE_TIMEOUT_MS = 1_000;
const LINK_TOKEN_EXCHANGE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:token-exchange";
const LINK_TOKEN_MAX_BODY_BYTES = 8; // KiB

const LINK_PAGE_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'none'; connect-src 'none'; img-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
} as const;

const notFound = () => HttpServerResponse.text("Not Found", { status: 404 });

const isWebSocketUpgrade = (request: HttpServerRequest.HttpServerRequest): boolean => {
  const upgrade = request.headers.upgrade;
  const connection = request.headers.connection;
  return (
    typeof upgrade === "string" &&
    upgrade.toLowerCase() === "websocket" &&
    typeof connection === "string" &&
    connection
      .toLowerCase()
      .split(",")
      .some((token) => token.trim() === "upgrade")
  );
};

/**
 * Returns true only when `request` arrived over loopback from a local proxy for this computer's
 * T3 Connect relay host (never directly from a LAN/tailnet peer or a direct loopback Host).
 * When `trustedRelayHost` is `null` (not signed in to T3 Connect), always returns `false`.
 */
export function arrivedThroughRelayProxy(
  request: HttpServerRequest.HttpServerRequest,
  trustedRelayHost?: string | null,
): boolean {
  if (trustedRelayHost === null) return false;
  const provenance = httpRequestProvenance(request);
  if (!provenance.socketLocal || !provenance.proxied || provenance.hostLocal) return false;
  if (trustedRelayHost !== undefined) {
    const url = Option.getOrUndefined(HttpServerRequest.toURL(request));
    const requestHost = url?.hostname.toLowerCase();
    if (!requestHost || requestHost !== trustedRelayHost.toLowerCase()) return false;
  }
  return true;
}

const rightmostForwardedIp = (header: string | undefined): string | undefined => {
  if (!header) return undefined;
  const parts = header.split(",");
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const candidate = parts[i]?.trim();
    if (candidate && candidate.length > 0) return candidate;
  }
  return undefined;
};

/**
 * Rate-limit client bucket derived from the socket peer address (IPv6 collapsed to `/64`).
 * Forwarded headers (`cf-connecting-ip`, rightmost `x-forwarded-for`) are ONLY trusted when the
 * request genuinely arrived through the T3 Connect relay proxy on loopback, never from direct
 * LAN/tailnet or direct loopback callers.
 */
export function linkClientBucket(
  request: HttpServerRequest.HttpServerRequest,
  trustedRelayHost?: string | null,
): string {
  const fromRelay = arrivedThroughRelayProxy(request, trustedRelayHost);
  const cfIp = fromRelay ? request.headers["cf-connecting-ip"]?.trim() : undefined;
  const xff = fromRelay ? rightmostForwardedIp(request.headers["x-forwarded-for"]) : undefined;
  const raw =
    (cfIp && cfIp.length > 0 ? cfIp : undefined) ??
    xff ??
    Option.getOrElse(request.remoteAddress, () => "unknown");
  const value = raw.toLowerCase().split("%")[0]!.slice(0, 128);
  if (value.startsWith("::ffff:") && value.includes(".")) return value.slice(7);
  if (!value.includes(":")) return value;
  const [left = "", right] = value.split("::");
  const head = left ? left.split(":") : [];
  const tail = right ? right.split(":") : [];
  const parts =
    right === undefined
      ? head
      : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail];
  return (
    parts
      .slice(0, 4)
      .map((part) => part.padStart(4, "0"))
      .join(":") + "::/64"
  );
}

const RATE_WINDOW_MS = 60_000;
const HTTP_LIMIT_PER_MIN = 60;
const PAIR_LIMIT_PER_MIN = 10;
const PAIR_FAIL_LIMIT = 5;
const PAIR_FAIL_WINDOW_MS = 10 * 60_000;
const PAIR_LOCKOUT_MS = 15 * 60_000;
const PENDING_SHARE_SOCKET_LIMIT_PER_MIN = 10;
const APPROVED_SHARE_SOCKET_LIMIT_PER_MIN = 60;
const MAX_RATE_BUCKETS = 4_096;

interface LinkHostRateEntry {
  since: number;
  count: number;
  fails: number;
  failSince: number;
  until: number;
}

/**
 * Per-source and per-share rate limiter for `LinkHostHttp`:
 * - HTTP routes (`/link`, `/link.js`, `/api/link/v1/ws`): 60 requests/min per source bucket.
 * - Pairing (`POST /oauth/token`): 10 requests/min per source bucket, plus a 15-minute per-source
 *   lockout after 5 failed redemptions within 10 minutes.
 * - Socket upgrades per share: 10/min while pending (not yet approved), 60/min once approved,
 *   independent of source IP so rotating IPs with one bearer token cannot churn sockets.
 *
 * Deliberately has NO global failure lockout: invite secrets carry 192 bits of entropy (making
 * distributed brute force moot), whereas a global failure lockout lets anonymous bad requests
 * lock out legitimate invite redemptions for every recipient.
 */
export class LinkHostRateLimit {
  private readonly entries = new Map<string, LinkHostRateEntry>();
  private readonly shares = new Map<string, { since: number; count: number }>();

  private touchEntry(key: string, nowMs: number): LinkHostRateEntry {
    let entry = this.entries.get(key);
    if (entry) {
      // Refresh LRU order.
      this.entries.delete(key);
      this.entries.set(key, entry);
      return entry;
    }
    if (this.entries.size >= MAX_RATE_BUCKETS) {
      // Prefer evicting the oldest non-locked bucket so attackers cannot flush active lockouts.
      let evictKey: string | undefined;
      for (const [candidateKey, candidate] of this.entries) {
        if (candidate.until <= nowMs) {
          evictKey = candidateKey;
          break;
        }
      }
      evictKey ??= this.entries.keys().next().value;
      if (evictKey !== undefined) this.entries.delete(evictKey);
    }
    entry = { since: nowMs, count: 0, fails: 0, failSince: nowMs, until: 0 };
    this.entries.set(key, entry);
    return entry;
  }

  allow(bucket: string, nowMs: number, pairing: boolean): boolean {
    const key = `${bucket}:${pairing ? "pair" : "http"}`;
    const entry = this.touchEntry(key, nowMs);
    if (nowMs < entry.until) return false;
    if (nowMs - entry.since >= RATE_WINDOW_MS) {
      entry.since = nowMs;
      entry.count = 0;
    }
    entry.count += 1;
    const cap = pairing ? PAIR_LIMIT_PER_MIN : HTTP_LIMIT_PER_MIN;
    return entry.count <= cap;
  }

  allowShareSocket(shareId: string, nowMs: number, pending: boolean): boolean {
    let entry = this.shares.get(shareId);
    if (!entry || nowMs - entry.since >= RATE_WINDOW_MS) {
      for (const [id, candidate] of this.shares) {
        if (nowMs - candidate.since >= RATE_WINDOW_MS) this.shares.delete(id);
      }
      if (!this.shares.has(shareId) && this.shares.size >= MAX_RATE_BUCKETS) {
        const oldestKey = this.shares.keys().next().value;
        if (oldestKey !== undefined) this.shares.delete(oldestKey);
      }
      entry = { since: nowMs, count: 0 };
      this.shares.set(shareId, entry);
    }
    entry.count += 1;
    const cap = pending ? PENDING_SHARE_SOCKET_LIMIT_PER_MIN : APPROVED_SHARE_SOCKET_LIMIT_PER_MIN;
    return entry.count <= cap;
  }

  recordPairFailure(bucket: string, nowMs: number): void {
    const key = `${bucket}:pair`;
    const entry = this.touchEntry(key, nowMs);
    if (nowMs - entry.failSince >= PAIR_FAIL_WINDOW_MS) {
      entry.failSince = nowMs;
      entry.fails = 0;
    }
    entry.fails += 1;
    if (entry.fails >= PAIR_FAIL_LIMIT) {
      entry.until = nowMs + PAIR_LOCKOUT_MS;
      entry.fails = 0;
    }
  }
}

interface ActiveLinkSocketSlot {
  readonly id: number;
  readonly evict: () => void;
}

const isNodeUpgradeRequest = (
  incoming: ReturnType<typeof NodeHttpServerRequest.toIncomingMessage>,
): boolean => (incoming as { readonly upgrade?: boolean }).upgrade === true;

const upgradeWithLinkWss = (
  linkWss: NodeWS.WebSocketServer,
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<Option.Option<NodeWS.WebSocket>> => {
  const incoming = NodeHttpServerRequest.toIncomingMessage(request);
  if (!isNodeUpgradeRequest(incoming)) return Effect.succeed(Option.none());
  const raw = incoming.socket;
  return Effect.callback<Option.Option<NodeWS.WebSocket>>((resume) => {
    let settled = false;
    const finish = (value: Option.Option<NodeWS.WebSocket>) => {
      if (settled) return;
      settled = true;
      raw.off("close", onClose);
      raw.off("error", onClose);
      resume(Effect.succeed(value));
    };
    const onClose = () => finish(Option.none());
    if (raw.destroyed || !raw.readable || !raw.writable) {
      finish(Option.none());
      return;
    }
    raw.once("close", onClose);
    raw.once("error", onClose);
    try {
      linkWss.handleUpgrade(incoming, raw, Buffer.alloc(0), (ws) => {
        finish(Option.some(ws));
      });
    } catch {
      finish(Option.none());
    }
  });
};

const serveLinkSocket = (
  request: HttpServerRequest.HttpServerRequest,
  linkWss: NodeWS.WebSocketServer,
  linkHost: LinkHostShape,
  runtime: LinkRuntimeService,
  device: LinkHostAuthorizedDevice,
  connId: number,
  activeSockets: Map<string, ActiveLinkSocketSlot>,
  onUpgradeSettled: () => void,
) =>
  Effect.gen(function* () {
    const incoming = NodeHttpServerRequest.toIncomingMessage(request);
    if (!isNodeUpgradeRequest(incoming)) {
      onUpgradeSettled();
      return HttpServerResponse.empty({ status: 426 });
    }
    const raw = incoming.socket;
    const upgraded = yield* upgradeWithLinkWss(linkWss, request);
    onUpgradeSettled();
    if (Option.isNone(upgraded)) {
      // `ws` already wrote a 400 handshake rejection and destroyed `raw`, or the client dropped.
      return HttpServerResponse.empty();
    }
    const ws = upgraded.value;
    let sawFrame = false;
    let approved = device.approved;

    // Register teardown immediately after upgrade so interruption can never leak `ws` or `raw`.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (activeSockets.get(device.shareId)?.id === connId) {
          activeSockets.delete(device.shareId);
        }
        try {
          ws.terminate();
        } catch {
          // Ignore if already closed.
        }
        raw.destroy();
        if (sawFrame) {
          yield* linkHost.recordContact(device.shareId, device.sessionId).pipe(Effect.ignore);
        }
        const link = yield* runtime.getLink(device.shareId).pipe(Effect.option);
        const reason = Option.isSome(link) ? link.value?.endedReason : undefined;
        if (Option.isSome(link) && link.value?.state === "ended" && reason?.startsWith("remote-")) {
          yield* linkHost
            .unlinkFromPeer(
              device.shareId,
              device.sessionId,
              reason === "remote-encryption-required" ? "encryption" : "unlinked",
            )
            .pipe(Effect.ignore);
        }
      }),
    );

    const closed = yield* Deferred.make<void>();
    const evicted = yield* Deferred.make<void>();

    // Attach message/error/close observers immediately before handing the socket to LinkRuntime.
    ws.on("message", () => {
      sawFrame = true;
    });
    const socket = wrapNodeWebSocket(ws);
    socket.onClose(() => {
      Deferred.doneUnsafe(closed, Effect.void);
    });

    const slot: ActiveLinkSocketSlot = {
      id: connId,
      evict: () => {
        if (
          ws.readyState === NodeWS.WebSocket.OPEN ||
          ws.readyState === NodeWS.WebSocket.CONNECTING
        ) {
          ws.close(LINK_SOCKET_REPLACED_CLOSE_CODE, "Replaced by a new connection");
        }
        Deferred.doneUnsafe(evicted, Effect.void);
      },
    };

    // Evict any earlier live socket for this share so at most 1 active socket exists per share.
    const previous = activeSockets.get(device.shareId);
    activeSockets.set(device.shareId, slot);
    if (previous && previous.id !== connId) {
      previous.evict();
    }

    yield* linkHost.recordContact(device.shareId, device.sessionId).pipe(Effect.ignore);
    yield* runtime.attachHostSocket({
      linkId: device.shareId,
      socket,
      initialState: approved ? "active" : "pending",
      ...(approved ? {} : { matchCode: device.matchCode }),
      onEnded: (reason) =>
        reason === "version-mismatch"
          ? linkHost
              .unlinkFromPeer(device.shareId, device.sessionId, "unlinked")
              .pipe(Effect.ignore)
          : Effect.void,
    });

    if (!approved) {
      yield* linkHost.awaitApproval(device.shareId, device.sessionId).pipe(
        Effect.andThen(
          Effect.sync(() => {
            approved = true;
          }),
        ),
        Effect.andThen(runtime.notifyHostApproved(device.shareId)),
        Effect.ignore,
        Effect.forkScoped,
      );
    }

    yield* Effect.gen(function* () {
      if (!sawFrame) return;
      sawFrame = false;
      yield* linkHost.recordContact(device.shareId, device.sessionId).pipe(Effect.ignore);
    }).pipe(Effect.repeat(Schedule.spaced("10 minutes")), Effect.forkScoped);

    const revoked = linkHost
      .awaitInvalidation(device.shareId, device.sessionId)
      .pipe(
        Effect.andThen(Deferred.await(closed).pipe(Effect.timeout("2 seconds"), Effect.ignore)),
      );

    // On replacement, give a well-behaved peer a brief grace window to finish the 4001 close
    // handshake before our finalizer destroys the TCP socket.
    const replaced = Deferred.await(evicted).pipe(
      Effect.andThen(
        Deferred.await(closed).pipe(
          Effect.timeout(`${LINK_HOST_EVICT_GRACE_MS} millis`),
          Effect.ignore,
        ),
      ),
    );

    yield* Effect.raceAllFirst([Deferred.await(closed), revoked, replaced]);
    return HttpServerResponse.empty();
  }).pipe(Effect.scoped);

/**
 * Builds the main-server Link host routes (`/link`, `/link.js`, `/api/link/v1/ws`) and the
 * `POST /oauth/token` middleware sharing one rate limiter instance.
 */
export function makeLinkHostHttpLayers(limiter = new LinkHostRateLimit()) {
  // Dedicated noServer WebSocketServer for `/api/link/v1/ws` so Link sockets NEVER inherit the
  // main server's `perMessageDeflate: true` or 100 MiB default `maxPayload` (server.ts:416).
  // `ws@8.22` supports `closeTimeout` on ServerOptions at runtime even though `@types/ws` omits it.
  const linkWssOptions = {
    noServer: true,
    clientTracking: false,
    maxPayload: LINK_LIMITS.frameBytes,
    perMessageDeflate: false,
    closeTimeout: LINK_HOST_WS_CLOSE_TIMEOUT_MS,
  } as NodeWS.ServerOptions;
  const linkWss = new NodeWS.WebSocketServer(linkWssOptions);
  const upgradingShares = new Set<string>();
  const activeSockets = new Map<string, ActiveLinkSocketSlot>();
  const socketsPerShare = new Map<string, number>();
  let totalSocketCount = 0;
  let nextConnId = 1;

  const checkLinksOn = Effect.gen(function* () {
    const sw = yield* Effect.serviceOption(RemoteLinksSwitch);
    return Option.isSome(sw) && (yield* sw.value.enabled);
  });

  const handleLinkAsset = (kind: "html" | "script") =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (!(yield* checkLinksOn)) return notFound();
      const linkHost = yield* Effect.serviceOption(LinkHost);
      if (Option.isNone(linkHost)) return notFound();
      const live = yield* linkHost.value.anyLiveLink;
      const trustedRelayHost = linkHost.value.endpointHost
        ? yield* linkHost.value.endpointHost
        : undefined;
      const nowMs = yield* Clock.currentTimeMillis;
      const allowed = limiter.allow(linkClientBucket(request, trustedRelayHost), nowMs, false);
      if (!live) return notFound();
      if (!allowed) return HttpServerResponse.empty({ status: 429 });
      return kind === "html"
        ? HttpServerResponse.text(LINK_INVITE_HTML, {
            contentType: "text/html; charset=utf-8",
            headers: LINK_PAGE_HEADERS,
          })
        : HttpServerResponse.text(LINK_INVITE_SCRIPT, {
            contentType: "application/javascript; charset=utf-8",
            headers: LINK_PAGE_HEADERS,
          });
    });

  const layerPage = registerRoute("linkHostPage", "GET", "/link", handleLinkAsset("html"));
  const layerScript = registerRoute("linkHostScript", "GET", "/link.js", handleLinkAsset("script"));

  const layerSocket = registerRoute(
    "linkHostSocket",
    "GET",
    LINK_HOST_SOCKET_PATH,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (!(yield* checkLinksOn)) return notFound();
      // Link sockets never come from a browser; reject any Origin header (even empty string).
      if (request.headers.origin !== undefined || !isWebSocketUpgrade(request)) return notFound();
      const linkHost = yield* Effect.serviceOption(LinkHost);
      const runtime = yield* Effect.serviceOption(LinkRuntime);
      if (Option.isNone(linkHost) || Option.isNone(runtime)) return notFound();
      const live = yield* linkHost.value.anyLiveLink;
      const trustedRelayHost = linkHost.value.endpointHost
        ? yield* linkHost.value.endpointHost
        : undefined;
      const nowMs = yield* Clock.currentTimeMillis;
      const allowed = limiter.allow(linkClientBucket(request, trustedRelayHost), nowMs, false);
      if (!allowed) {
        return live
          ? HttpServerResponse.empty({
              status: 429,
              headers: { "content-length": "0", connection: "close" },
            })
          : notFound();
      }
      const authHeader = request.headers.authorization;
      if (!authHeader?.startsWith("Bearer ")) return notFound();
      const token = authHeader.slice("Bearer ".length).trim();
      if (token.length === 0) return notFound();
      const auth = yield* linkHost.value.authorizeSocket(token);
      if (auth === "unknown") return notFound();
      if (auth === "ended") {
        return HttpServerResponse.empty({
          status: 401,
          headers: { "content-length": "0", connection: "close" },
        });
      }
      if (!limiter.allowShareSocket(auth.shareId, nowMs, !auth.approved)) {
        return HttpServerResponse.empty({
          status: 429,
          headers: { "content-length": "0", connection: "close" },
        });
      }
      const shareInFlight = socketsPerShare.get(auth.shareId) ?? 0;
      const replacingOwnSlot = activeSockets.has(auth.shareId);
      if (
        upgradingShares.has(auth.shareId) ||
        shareInFlight >= LINK_HOST_MAX_SOCKETS_PER_SHARE_IN_FLIGHT ||
        (!replacingOwnSlot && totalSocketCount >= LINK_HOST_MAX_SOCKETS)
      ) {
        return HttpServerResponse.empty({
          status: 503,
          headers: { "content-length": "0", connection: "close" },
        });
      }
      upgradingShares.add(auth.shareId);
      socketsPerShare.set(auth.shareId, shareInFlight + 1);
      totalSocketCount += 1;
      const connId = nextConnId++;
      let upgradePending = true;
      const clearUpgrading = () => {
        if (!upgradePending) return;
        upgradePending = false;
        upgradingShares.delete(auth.shareId);
      };
      return yield* serveLinkSocket(
        request,
        linkWss,
        linkHost.value,
        runtime.value,
        auth,
        connId,
        activeSockets,
        clearUpgrading,
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            clearUpgrading();
            const remaining = (socketsPerShare.get(auth.shareId) ?? 1) - 1;
            if (remaining <= 0) socketsPerShare.delete(auth.shareId);
            else socketsPerShare.set(auth.shareId, remaining);
            totalSocketCount = Math.max(0, totalSocketCount - 1);
          }),
        ),
      );
    }),
  );

  const layerTokenMiddleware = routeMiddleware(
    "linkHostToken",
    HttpRouter.middleware(
      (httpEffect) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.method !== "POST" || routedPath(request.url) !== "/oauth/token") {
            return yield* httpEffect;
          }
          // Fast path when remoteLinks is off, LinkHost is absent, or request carries browser/DPoP
          // headers: pass straight through to owner auth with zero body read and zero oracle.
          if (
            request.headers.dpop !== undefined ||
            request.headers.origin !== undefined ||
            !(yield* checkLinksOn)
          ) {
            return yield* httpEffect;
          }
          const linkHost = yield* Effect.serviceOption(LinkHost);
          if (Option.isNone(linkHost)) return yield* httpEffect;

          const bodyText = yield* request.text.pipe(
            Effect.provideService(
              HttpServerRequest.MaxBodySize,
              ByteSize.kibibytes(LINK_TOKEN_MAX_BODY_BYTES),
            ),
            Effect.orElseSucceed(() => undefined),
          );
          if (bodyText === undefined) return yield* httpEffect;
          const form = new URLSearchParams(bodyText);
          // Owner bootstrap exchanges always declare subject_token_type / requested_token_type.
          if (form.has("subject_token_type") || form.has("requested_token_type")) {
            return yield* httpEffect;
          }
          const grantType = form.get("grant_type");
          const subjectToken = form.get("subject_token");
          if (grantType !== LINK_TOKEN_EXCHANGE_GRANT_TYPE || !subjectToken) {
            return yield* httpEffect;
          }

          const trustedRelayHost = linkHost.value.endpointHost
            ? yield* linkHost.value.endpointHost
            : undefined;
          const bucket = linkClientBucket(request, trustedRelayHost);
          const nowMs = yield* Clock.currentTimeMillis;
          const live = yield* linkHost.value.anyLiveLink;
          const allowed = limiter.allow(bucket, nowMs, true);
          if (!allowed) {
            return live ? HttpServerResponse.empty({ status: 429 }) : notFound();
          }
          if (!live) {
            const ended = yield* linkHost.value.isEndedInvite(subjectToken);
            if (!ended) limiter.recordPairFailure(bucket, nowMs);
            return ended ? HttpServerResponse.empty({ status: 401 }) : notFound();
          }

          const redeemed = yield* linkHost.value.redeemInvite(subjectToken).pipe(Effect.result);
          if (redeemed._tag === "Success") {
            return HttpServerResponse.jsonUnsafe(redeemed.success, {
              headers: { "Cache-Control": "no-store" },
            });
          }
          limiter.recordPairFailure(bucket, nowMs);
          if (redeemed.failure.reason === "ended") {
            return HttpServerResponse.empty({ status: 401 });
          }
          return notFound();
        }),
      { global: true },
    ),
  );

  return {
    layerRoutes: Layer.mergeAll(layerPage, layerScript, layerSocket),
    layerTokenMiddleware,
  };
}

const defaultLayers = makeLinkHostHttpLayers();
export const layerRoutes = defaultLayers.layerRoutes;
export const layerTokenMiddleware = defaultLayers.layerTokenMiddleware;
