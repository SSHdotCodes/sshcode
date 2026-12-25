/**
 * Same-origin proxy in front of expo-device-hub.
 *
 * The hub binds loopback and requires its own session token, which only this
 * server holds: serve-sim exposes a shell-exec route and serve-emu has action
 * routes, and loopback alone keeps out neither another local program nor a
 * browser page. So the
 * only way to a device stream is through this route, which requires an
 * environment session with read scope (operate scope for input and tuning). Reusing the T3
 * origin is also what makes remote connections work unchanged — Tailscale and
 * T3 Connect already carry `/api/*` and WebSocket upgrades for the app itself.
 *
 * Only the routes the Device panel needs are forwarded. Anything under the
 * hub's dashboard, exec, or WebRTC surface is rejected here.
 */
import { AuthOrchestrationReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientRequest, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as SessionInvalidation from "../auth/SessionInvalidation.ts";
import type * as SessionStore from "../auth/SessionStore.ts";
import * as NodeSocket from "@effect/platform-node/NodeSocket";

import { authenticateMediaRequest } from "../auth/http.ts";
import { defineDispatch, registerRoute } from "../http/routeRegistry.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { makeStreamScrubber, scrubFrame, scrubHeaders } from "./DeviceHubTokenScrub.ts";
import * as DeviceService from "./DeviceService.ts";

interface HubRoute {
  /** Its route registry entry. */
  readonly entry: string;
  /** Anchored; a capture group, when present, is the device serial. */
  readonly pattern: RegExp;
  /** Accepts methods other than GET and HEAD (screenshot captures, stream tuning). */
  readonly mutable?: true;
}

// Never `/vendor/serve-sim/api`: with --require-token it returns the hub's
// session token as `execToken`, and no SSHCode client reads it.
const HUB_HTTP_ROUTES: ReadonlyArray<HubRoute> = [
  { entry: "deviceHub.devices", pattern: /^\/api\/devices$/ },
  {
    entry: "deviceHub.simScreenshot",
    pattern: /^\/vendor\/serve-sim\/api\/screenshot$/,
    mutable: true,
  },
  { entry: "deviceHub.simEventLog", pattern: /^\/vendor\/serve-sim\/api\/event-log$/ },
  {
    entry: "deviceHub.simEventLogEvents",
    pattern: /^\/vendor\/serve-sim\/api\/event-log\/events$/,
  },
  {
    entry: "deviceHub.simStreamMjpeg",
    pattern: /^\/vendor\/serve-sim\/helper\/([^/]+)\/stream\.mjpeg$/,
  },
  {
    entry: "deviceHub.simStreamAvcc",
    pattern: /^\/vendor\/serve-sim\/helper\/([^/]+)\/stream\.avcc$/,
  },
  { entry: "deviceHub.simConfig", pattern: /^\/vendor\/serve-sim\/helper\/([^/]+)\/config$/ },
  { entry: "deviceHub.simHealth", pattern: /^\/vendor\/serve-sim\/helper\/([^/]+)\/health$/ },
  { entry: "deviceHub.simAccessibility", pattern: /^\/vendor\/serve-sim\/helper\/([^/]+)\/ax$/ },
  {
    entry: "deviceHub.simForeground",
    pattern: /^\/vendor\/serve-sim\/helper\/([^/]+)\/foreground$/,
  },
  {
    entry: "deviceHub.simPanelStream1",
    pattern: /^\/vendor\/serve-sim\/helper\/([^/]+)\/panel\/1\/stream\.avcc$/,
  },
  {
    entry: "deviceHub.simPanelStream3",
    pattern: /^\/vendor\/serve-sim\/helper\/([^/]+)\/panel\/3\/stream\.avcc$/,
  },
  { entry: "deviceHub.simAppState", pattern: /^\/vendor\/serve-sim\/appstate$/ },
  { entry: "deviceHub.emuDevices", pattern: /^\/vendor\/serve-emu\/api\/devices$/ },
  {
    entry: "deviceHub.emuScreenshot",
    pattern: /^\/vendor\/serve-emu\/api\/screenshot$/,
    mutable: true,
  },
  {
    entry: "deviceHub.emuStreamMode",
    pattern: /^\/vendor\/serve-emu\/api\/stream-mode$/,
    mutable: true,
  },
  {
    entry: "deviceHub.emuStreamSettings",
    pattern: /^\/vendor\/serve-emu\/api\/stream-settings$/,
    mutable: true,
  },
  { entry: "deviceHub.emuAccessibility", pattern: /^\/vendor\/serve-emu\/api\/accessibility$/ },
  { entry: "deviceHub.emuFold", pattern: /^\/vendor\/serve-emu\/api\/fold$/, mutable: true },
  { entry: "deviceHub.emuHealth", pattern: /^\/vendor\/serve-emu\/health$/ },
];

const HUB_WS_ROUTES: ReadonlyArray<HubRoute> = [
  { entry: "deviceHub.devicesSocket", pattern: /^\/api\/devices\/ws$/ },
  { entry: "deviceHub.simInputSocket", pattern: /^\/vendor\/serve-sim\/helper\/ws$/ },
  { entry: "deviceHub.emuSocket", pattern: /^\/vendor\/serve-emu\/ws$/ },
];

const SAFE_UDID_SEGMENT = /^[A-Za-z0-9._:-]+$/;

/**
 * The proxy's dispatch, which the handler branches on and the route guard
 * reads: the hub path, its entry, and the host and device the request selects.
 * A serial in the path is `udid` (the raw segment, as forwarded); otherwise the
 * `device` query. More than one `device` is refused: the hub would see values
 * the grant never checked, and no client sends two.
 */
export const dispatchDeviceHub = (method: string, url: URL, upgrade: boolean) => {
  const hubPath = url.pathname.slice(DeviceService.DEVICE_HUB_ROUTE_PREFIX.length) || "/";
  let udid: string | undefined;
  const route = (upgrade ? HUB_WS_ROUTES : HUB_HTTP_ROUTES).find(({ pattern }) => {
    const match = pattern.exec(hubPath);
    udid = match?.[1];
    return match !== null;
  });
  if (
    route === undefined ||
    (udid !== undefined && (!SAFE_UDID_SEGMENT.test(udid) || udid === "." || udid === ".."))
  ) {
    return { branch: "not-found", entry: null } as const;
  }
  const readOnly = method === "GET" || method === "HEAD";
  if (!upgrade && !readOnly && route.mutable !== true) {
    return { branch: "method-not-allowed", entry: null } as const;
  }
  const devices = url.searchParams.getAll("device");
  if (devices.length > 1) return { branch: "bad-request", entry: null } as const;
  return {
    branch: "forward",
    entry: route.entry,
    hubPath,
    readOnly,
    hostId: url.searchParams.get("hostId") ?? undefined,
    serial: udid === undefined ? { device: devices[0] } : { udid },
  } as const;
};

/** Hop-by-hop and origin headers that must not cross the proxy. */
const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  "cookie",
  "authorization",
  "dpop",
  "content-length",
  "accept-encoding",
]);

const isWebSocketUpgrade = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers.upgrade?.toLowerCase() === "websocket";

const forwardHeaders = (
  request: HttpServerRequest.HttpServerRequest,
  hub: DeviceHost.DeviceHubEndpoint,
) => {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (DROPPED_REQUEST_HEADERS.has(name) || value === undefined) continue;
    headers[name] = value;
  }
  // serve-emu refuses mutations whose Origin differs from the request origin.
  if (request.headers.origin !== undefined) headers.origin = hub.origin;
  // The client's own credential was dropped above; this one is the hub's.
  return { ...headers, ...DeviceHost.hubAuthorization(hub) };
};

/**
 * Pipe a client WebSocket to the hub's with no framing changes. Frames are
 * opaque: H.264 access units one way, input packets the other.
 */
const proxyWebSocket = Effect.fn("DeviceHubProxy.proxyWebSocket")(function* (
  request: HttpServerRequest.HttpServerRequest,
  upstreamUrl: string,
  hub: DeviceHost.DeviceHubEndpoint,
) {
  const transport = NodeHttpServerRequest.toIncomingMessage(request).socket;
  yield* Effect.addFinalizer(() => Effect.sync(() => transport.destroy()));
  const client = yield* request.upgrade;
  const upstream = yield* Socket.makeWebSocket(upstreamUrl, {
    openTimeout: "10 seconds",
    headers: DeviceHost.hubAuthorization(hub),
  }).pipe(Effect.provide(NodeSocket.layerWebSocketConstructor));
  yield* Effect.scoped(
    Effect.gen(function* () {
      const writeToClient = yield* client.writer;
      const writeToUpstream = yield* upstream.writer;
      // Whichever side closes first ends the other via scope teardown: a close
      // fails the pull with a SocketError, which loses the race.
      return yield* Effect.raceFirst(
        pumpFrames(upstream, writeToClient, (frame) =>
          scrubFrame(Redacted.value(hub.token), frame),
        ),
        pumpFrames(client, writeToUpstream, (frame) => frame),
      );
    }),
  ).pipe(Effect.ignoreCause);
  return HttpServerResponse.empty();
});

const pumpFrames = (
  source: Socket.Socket,
  sink: Socket.Writer,
  filter: (frame: string | Uint8Array) => string | Uint8Array,
) =>
  Effect.gen(function* () {
    const { pull } = yield* source.reader;
    while (true) {
      const [first, ...rest] = yield* pull;
      yield* sink.writeAll([filter(first), ...rest.map(filter)]);
    }
  });

const proxyHttp = Effect.fn("DeviceHubProxy.proxyHttp")(function* (
  request: HttpServerRequest.HttpServerRequest,
  upstreamUrl: string,
  hub: DeviceHost.DeviceHubEndpoint,
  invalidated: Effect.Effect<void>,
) {
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const method = request.method;
  const upstreamRequest = HttpClientRequest.make(method)(upstreamUrl).pipe(
    HttpClientRequest.setHeaders(forwardHeaders(request, hub)),
    method === "GET" || method === "HEAD"
      ? (self) => self
      : HttpClientRequest.bodyStream(request.stream),
  );
  const response = yield* httpClient.execute(upstreamRequest);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers)) {
    if (
      name === "content-encoding" ||
      name === "transfer-encoding" ||
      name === "connection" ||
      // The hub's own session cookie carries its token; it stays here.
      name === "set-cookie"
    ) {
      continue;
    }
    if (value !== undefined) headers[name] = value;
  }
  // Long-lived MJPEG and AVCC responses must not be buffered by compression.
  headers["cache-control"] = "no-store, no-transform";
  const token = Redacted.value(hub.token);
  const scrubber = makeStreamScrubber(token);
  const body = response.stream.pipe(
    Stream.map(scrubber.push),
    Stream.concat(Stream.suspend(() => Stream.make(scrubber.flush()))),
    Stream.filter((chunk) => chunk.length > 0),
    Stream.interruptWhen(invalidated),
  );
  const safeHeaders = scrubHeaders(token, headers);
  return HttpServerResponse.stream(body, {
    status: response.status,
    headers: safeHeaders,
    ...(safeHeaders["content-type"] ? { contentType: safeHeaders["content-type"] } : {}),
  });
});

const handler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = HttpServerRequest.toURL(request);
  if (Option.isNone(url)) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }
  const upgrade = isWebSocketUpgrade(request);
  const dispatch = dispatchDeviceHub(request.method, url.value, upgrade);
  if (dispatch.branch === "not-found") {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  if (dispatch.branch === "method-not-allowed") {
    return HttpServerResponse.text("Method Not Allowed", { status: 405 });
  }
  if (dispatch.branch === "bad-request") {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }
  const { hubPath, readOnly } = dispatch;
  const controlsDevice =
    (upgrade && hubPath !== "/api/devices/ws") ||
    (!readOnly && /\/api\/(stream-(mode|settings)|fold)$/.test(hubPath));
  const session = yield* authenticateMediaRequest(
    controlsDevice ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope,
  );
  // Inside the encrypted socket the login or paired device decides, not a `SessionStore` row.
  // Bound to this request's context: a streamed body may run outside it.
  const context = yield* Effect.context<SessionStore.SessionStore>();
  const invalidated = SessionInvalidation.awaitFor(session).pipe(
    Effect.ignore,
    Effect.provideContext(context),
  );
  const devices = yield* DeviceService.DeviceService;
  const ready = yield* devices.currentReadiness(dispatch.hostId);
  if (!ready) {
    return HttpServerResponse.text("Device hub is not running", { status: 503 });
  }
  // The hub runs in standalone mode at its origin root; the panel builds every
  // stream and socket URL itself, so nothing depends on the hub knowing the
  // T3 prefix.
  // The ticket authenticates here and must not travel on to the hub.
  const upstreamSearch = new URLSearchParams(url.value.search);
  upstreamSearch.delete("wsTicket");
  upstreamSearch.delete("hostId");
  const search = upstreamSearch.size > 0 ? `?${upstreamSearch.toString()}` : "";
  const upstreamPath = `${hubPath}${search}`;
  if (upgrade) {
    return yield* Effect.scoped(
      proxyWebSocket(
        request,
        `${ready.hub.origin.replace(/^http/, "ws")}${upstreamPath}`,
        ready.hub,
      ).pipe(Effect.raceFirst(invalidated.pipe(Effect.as(HttpServerResponse.empty())))),
    );
  }
  return yield* proxyHttp(
    request,
    `${ready.hub.origin}${upstreamPath}`,
    ready.hub,
    invalidated,
  ).pipe(Effect.raceFirst(invalidated.pipe(Effect.as(HttpServerResponse.empty()))));
});

defineDispatch("deviceHub", (request) => {
  const url = HttpServerRequest.toURL(request);
  if (Option.isNone(url)) return { entry: null };
  const dispatch = dispatchDeviceHub(request.method, url.value, isWebSocketUpgrade(request));
  return dispatch.branch === "forward"
    ? { entry: dispatch.entry, bound: { hostId: dispatch.hostId, ...dispatch.serial } }
    : { entry: null };
});

export const layer = registerRoute(
  "deviceHub",
  "*",
  `${DeviceService.DEVICE_HUB_ROUTE_PREFIX}/*`,
  handler,
);
