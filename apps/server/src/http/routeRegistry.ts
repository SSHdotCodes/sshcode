/**
 * Every HTTP and WebSocket route the server exposes, as data, and the route
 * guard that names the entry each request reaches.
 *
 * This is the only module that calls the router: route files register through
 * `registerRoute`, `addRoute`, `useRouter`, `registerHttpApi` and
 * `registerMcpHttp`, each an in-place swap for the router call it replaces, so
 * route files keep their layout and upstream cherry-picks still apply. Global
 * middleware is named with `routeMiddleware`.
 *
 * Each entry carries its class under end-to-end "require" mode
 * (design v3 §9.4, §9.6 and amendments S4, A-E0a). Effect's router is the only
 * authority for which entry a request reaches: the guard runs after the router
 * picked a route, before the route's middleware and handler, so it never
 * re-derives the route from the target. The mode is configured when the server
 * is assembled (`RouteGate`, default `off`). In `off`, nothing is wrapped:
 * every registration installs the handler it was given. `observe` records each
 * decision and allows it. `require` enforces the route policy whenever
 * `isEnforced` returns true (wired live to `E2eRequire` when the encrypted
 * socket is mounted).
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as Types from "effect/Types";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- Mounts McpHttpServer's own transport in place; tools still register through its toolkitRegistration.
import { McpServer } from "effect/ai";
import * as FindMyWay from "effect/http/FindMyWay";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { structuralRefusalStatus } from "./routeGate.ts";

/** Classes under require mode, design v3 §9.6 with A-E7c.1's `mcp`. */
export type RouteAccess =
  /** `GET /api/e2e/ws`: the encrypted socket, authenticated inside (added by E5). */
  | "e2e-socket"
  /** `GET /.well-known/t3/environment`: no secret in it. */
  | "descriptor"
  /** The web bundle. */
  | "static"
  /** Routes the relay signs (the three of §9.6). */
  | "relay-signed"
  /** Credential exchanges: `/oauth/token`, `/api/auth/*` exchanges, websocket tickets. */
  | "bootstrap"
  /** Authenticated by a session credential. */
  | "session"
  /** `/api/hooks/:hookId/:token`. */
  | "hook"
  /** Outside-agent sign-in: `/oauth/mcp/*`, `/.well-known/oauth-*`, `/connect-agent`. */
  | "agent"
  /** `/mcp`: served; the MCP middleware decides by credential (A-E7c.1). */
  | "mcp"
  /** `/mcp/api-key`: one-use ticket. */
  | "ticket"
  /** `/api/debug-log/*`: refused under require. */
  | "debug"
  /** `/api/local/activity`: moves to the control channel (A-E0b). */
  | "local-activity"
  /** Control listener routes (E0c), never on the main listener. */
  | "control"
  /**
   * Answered without any route: the router's 404 and the static bundle's
   * fallback for reserved prefixes. Refused (404) under require.
   */
  | "unrouted";

export const ROUTE_ACCESS_CLASSES: ReadonlyArray<RouteAccess> = [
  "e2e-socket",
  "descriptor",
  "static",
  "relay-signed",
  "bootstrap",
  "session",
  "hook",
  "agent",
  "mcp",
  "ticket",
  "debug",
  "local-activity",
  "control",
  "unrouted",
];

export type RouteMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";

/** Methods `HttpRouter.add` accepts. */
export type RouterMethod = "*" | "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";

/**
 * The listener a route is served on. The gate runs on `main` only; the control
 * listener (E0c) and the T3 Connect CLI login callback are separate servers.
 */
export type RouteListener = "main" | "control" | "cli-login-callback" | "tool-gate";

/** One router call site (or middleware) that serves the entries pointing at it. */
export interface RouteRegistration {
  readonly id: string;
  /** Source file, relative to `apps/server/src`. */
  readonly file: string;
  readonly listener: RouteListener;
  /**
   * How the router sees it. `middleware`: global middleware named with
   * `routeMiddleware`, which may answer without a route. `router`: Effect's own
   * 404. `listener`: a separate server with its own handler.
   */
  readonly kind: "raw" | "typed-api" | "library" | "middleware" | "router" | "listener";
  /** Middleware only: whether it can answer a request itself instead of passing it on. */
  readonly answers?: boolean;
  /**
   * What the call adds to the router (raw and library kinds). Typed endpoints
   * are checked by reflection instead.
   */
  readonly routes?: ReadonlyArray<{ readonly method: RouterMethod; readonly path: string }>;
}

export interface RouteEntry {
  /** `group.endpoint` for typed endpoints, a dotted name otherwise. */
  readonly id: string;
  readonly registration: RouteRegistrationId;
  /** Methods answered. HEAD also matches GET entries, as the router does. */
  readonly methods: ReadonlyArray<RouteMethod>;
  /** Router pattern: literal segments, `:param`, and a trailing `*`. */
  readonly path: string;
  /** `required`: only WebSocket upgrades match; otherwise upgrades never match. */
  readonly upgrade?: "required";
  /**
   * First path segments (any case) the entry never serves. The static handler's
   * dispatch sends them to `web.reservedFallback` instead.
   */
  readonly excludeFirstSegments?: ReadonlyArray<string>;
  /** How the route authenticates today, for review. */
  readonly auth: string;
  readonly access: RouteAccess;
  /** Whether an inner request inside an E2E session may reach it (§8.2). */
  readonly inner: "allowed" | "denied";
  /** Inside a session: the chat socket's HTTP streams, or a channel socket (§7, S4). */
  readonly transport: "session" | "channel";
  readonly channelTarget?: "preview" | "device";
  /**
   * Path or query parameters a channel view grant fixes (A-E15a.1). Device
   * entries bind `hostId` with the device id: serials repeat across hosts, and an
   * absent `hostId` (this Mac) is bound as absent.
   */
  readonly bind?: ReadonlyArray<string>;
  /** Drives the target (input sockets, interactive previews, device tuning). */
  readonly operate?: boolean;
  /**
   * When true, require mode denies this route before its handler on a plaintext
   * connection and accepts it only through the encrypted inner route.
   */
  readonly requireEncrypted?: boolean;
}

export const ROUTE_REGISTRATIONS = {
  environmentHttpApi: {
    id: "environmentHttpApi",
    file: "server.ts",
    listener: "main",
    kind: "typed-api",
  },
  mcpTransport: {
    id: "mcpTransport",
    file: "mcp/McpHttpServer.ts",
    listener: "main",
    kind: "library",
    routes: [
      { method: "GET", path: "/mcp" },
      { method: "PUT", path: "/mcp" },
      { method: "PATCH", path: "/mcp" },
      { method: "OPTIONS", path: "/mcp" },
      { method: "DELETE", path: "/mcp" },
      { method: "POST", path: "/mcp" },
    ],
  },
  otlpTraces: {
    id: "otlpTraces",
    file: "http.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "POST", path: "/api/observability/v1/traces" }],
  },
  assets: {
    id: "assets",
    file: "http.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "GET", path: "/api/assets/*" }],
  },
  attachmentUpload: {
    id: "attachmentUpload",
    file: "http.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "POST", path: "/api/attachments/upload/*" }],
  },
  attachmentUploadStatus: {
    id: "attachmentUploadStatus",
    file: "http.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "GET", path: "/api/attachments/upload/*" }],
  },
  staticAndDev: {
    id: "staticAndDev",
    file: "http.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "GET", path: "*" }],
  },
  /** `HttpMiddleware.cors` in `layerBrowserApiCors` answers preflights before routing. */
  browserApiCors: {
    id: "browserApiCors",
    file: "http.ts",
    listener: "main",
    kind: "middleware",
    answers: true,
  },
  /** `layerOutsideAgentsGate` answers OAuth discovery and the approval page while Outside agents is off. */
  outsideAgentsGate: {
    id: "outsideAgentsGate",
    file: "auth/mcpOAuthHttp.ts",
    listener: "main",
    kind: "middleware",
    answers: true,
  },
  /** `layerTokenMiddleware` redeems T3 Connect Link invites on `POST /oauth/token` while `remoteLinks` is on. */
  linkHostToken: {
    id: "linkHostToken",
    file: "link/LinkHostHttp.ts",
    listener: "main",
    kind: "middleware",
    answers: true,
  },
  commandReadiness: {
    id: "commandReadiness",
    file: "server.ts",
    listener: "main",
    kind: "middleware",
    answers: false,
  },
  httpCompression: {
    id: "httpCompression",
    file: "http.ts",
    listener: "main",
    kind: "middleware",
    answers: false,
  },
  unloggedSignedRequests: {
    id: "unloggedSignedRequests",
    file: "http.ts",
    listener: "main",
    kind: "middleware",
    answers: false,
  },
  transportSecurity: {
    id: "transportSecurity",
    file: "httpSecurity.ts",
    listener: "main",
    kind: "middleware",
    answers: false,
  },
  /** Effect's router when no route matches (`RouteNotFound`, answered 404). */
  routerNotFound: {
    id: "routerNotFound",
    file: "http/routeRegistry.ts",
    listener: "main",
    kind: "router",
  },
  rpcWebSocket: {
    id: "rpcWebSocket",
    file: "ws.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "GET", path: "/ws" }],
  },
  apiKeyTicket: {
    id: "apiKeyTicket",
    file: "secrets/ApiKeyHttp.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "POST", path: "/mcp/api-key" }],
  },
  mcpCommandRelay: {
    id: "mcpCommandRelay",
    file: "mcp/CommandRelay.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "*", path: "/mcp/relay/:address" }],
  },
  localActivity: {
    id: "localActivity",
    file: "orchestration-v2/WorkingThreadsHttp.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "GET", path: "/api/local/activity" }],
  },
  debugLog: {
    id: "debugLog",
    file: "debug/DebugLogHttp.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "*", path: "/api/debug-log/*" }],
  },
  deviceHub: {
    id: "deviceHub",
    file: "device/DeviceHubProxy.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "*", path: "/api/device-hub/*" }],
  },
  previewStreamGet: {
    id: "previewStreamGet",
    file: "preview/ServerBrowserStream.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "GET", path: "/api/preview-stream/*" }],
  },
  previewStreamUpload: {
    id: "previewStreamUpload",
    file: "preview/ServerBrowserStream.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "POST", path: "/api/preview-stream/upload" }],
  },
  /** Mounted unless the `e2eSocket` server setting is `false` (E5). */
  e2eSocket: {
    id: "e2eSocket",
    file: "e2e/E2eSocketRoute.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "GET", path: "/api/e2e/ws" }],
  },
  /** Standalone T3 Connect Link host routes (404 while `remoteLinks` is off or no link is live). */
  linkHostPage: {
    id: "linkHostPage",
    file: "link/LinkHostHttp.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "GET", path: "/link" }],
  },
  linkHostScript: {
    id: "linkHostScript",
    file: "link/LinkHostHttp.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "GET", path: "/link.js" }],
  },
  linkHostSocket: {
    id: "linkHostSocket",
    file: "link/LinkHostHttp.ts",
    listener: "main",
    kind: "raw",
    routes: [{ method: "GET", path: "/api/link/v1/ws" }],
  },
  cliLoginCallback: {
    id: "cliLoginCallback",
    file: "cloud/CliTokenManager.ts",
    listener: "cli-login-callback",
    kind: "raw",
    routes: [{ method: "GET", path: "/callback" }],
  },
  /** One handler on the owner's Unix socket; its routes are below in OTHER_LISTENER_ENTRIES. */
  controlListener: {
    id: "controlListener",
    file: "control/ControlRoutes.ts",
    listener: "control",
    kind: "listener",
  },
  toolGateListener: {
    id: "toolGateListener",
    file: "secrets/ToolGate.ts",
    listener: "tool-gate",
    kind: "listener",
  },
} as const satisfies Record<string, RouteRegistration>;

export type RouteRegistrationId = keyof typeof ROUTE_REGISTRATIONS;

const ALL_METHODS: ReadonlyArray<RouteMethod> = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
];

const SESSION_AUTH = "session credential (cookie or bearer), scope checked by the handler";

const typed = (
  id: string,
  methods: ReadonlyArray<RouteMethod>,
  path: string,
  access: RouteAccess,
  auth: string,
  inner: "allowed" | "denied" = access === "session" || access === "descriptor"
    ? "allowed"
    : "denied",
): RouteEntry => ({
  id,
  registration: "environmentHttpApi",
  methods,
  path,
  auth,
  access,
  inner,
  transport: "session",
});

const DEVICE_HUB = "/api/device-hub";
const DEVICE_HUB_READ_AUTH = "session credential or media ticket with orchestration read scope";
const DEVICE_HUB_OPERATE_AUTH =
  "session credential or media ticket with orchestration operate scope";

const deviceHub = (
  id: string,
  methods: ReadonlyArray<RouteMethod>,
  hubPath: string,
  options: {
    readonly channel?: { readonly bind: ReadonlyArray<string> };
    readonly operate?: boolean;
    readonly upgrade?: "required";
  } = {},
): RouteEntry => ({
  id: `deviceHub.${id}`,
  registration: "deviceHub",
  methods,
  path: `${DEVICE_HUB}${hubPath}`,
  ...(options.upgrade ? { upgrade: options.upgrade } : {}),
  auth: options.operate ? DEVICE_HUB_OPERATE_AUTH : DEVICE_HUB_READ_AUTH,
  access: "session",
  inner: "allowed",
  ...(options.channel
    ? { transport: "channel", channelTarget: "device", bind: options.channel.bind }
    : { transport: "session" }),
  ...(options.operate ? { operate: true } : {}),
});

const GET_HEAD: ReadonlyArray<RouteMethod> = ["GET", "HEAD"];
const GET_HEAD_POST: ReadonlyArray<RouteMethod> = ["GET", "HEAD", "POST"];

/**
 * The main listener's routes. Order does not matter: the gate picks the most
 * specific match (literal over `:param` over `*`, segment by segment).
 */
export const ROUTE_ENTRIES: ReadonlyArray<RouteEntry> = [
  // --- Typed API (EnvironmentHttpApi), keyed group.endpoint ---------------
  typed(
    "metadata.descriptor",
    GET_HEAD,
    "/.well-known/t3/environment",
    "descriptor",
    "none (public descriptor)",
  ),
  typed(
    "auth.session",
    GET_HEAD,
    "/api/auth/session",
    "bootstrap",
    "optional session credential; reports state",
    // Inside a session it reports that session and reads no credential: it is how a client
    // whose route is encrypted learns its scopes. Denied, its chats stay read-only.
    "allowed",
  ),
  typed(
    "auth.browserSession",
    ["POST"],
    "/api/auth/browser-session",
    "bootstrap",
    "pairing or bootstrap credential, exchanged for a cookie",
  ),
  typed(
    "auth.token",
    ["POST"],
    "/oauth/token",
    "bootstrap",
    "pairing, bootstrap or cloud-connect grant, exchanged for a bearer",
  ),
  typed(
    "auth.ownerChallenge",
    ["POST"],
    "/api/auth/owner-challenge",
    "bootstrap",
    "none; single-use challenge for the trusted owner phone's direct sign-in",
  ),
  typed(
    "auth.ownerToken",
    ["POST"],
    "/api/auth/owner-token",
    "bootstrap",
    "DPoP proof over single-use challenge from a currently trusted owner phone key",
  ),
  typed("auth.webSocketTicket", ["POST"], "/api/auth/websocket-ticket", "bootstrap", SESSION_AUTH),
  typed(
    "auth.webSocketTicketFor",
    ["POST"],
    "/api/auth/websocket-ticket/:use",
    "bootstrap",
    SESSION_AUTH,
  ),
  typed(
    "auth.pairingCredential",
    ["POST"],
    "/api/auth/pairing-token",
    "session",
    SESSION_AUTH,
    "denied",
  ),
  typed(
    "auth.pairingLinks",
    GET_HEAD,
    "/api/auth/pairing-links",
    "session",
    SESSION_AUTH,
    "denied",
  ),
  typed(
    "auth.revokePairingLink",
    ["POST"],
    "/api/auth/pairing-links/revoke",
    "session",
    SESSION_AUTH,
    "denied",
  ),
  typed("auth.clients", GET_HEAD, "/api/auth/clients", "session", SESSION_AUTH, "denied"),
  typed(
    "auth.revokeClient",
    ["POST"],
    "/api/auth/clients/revoke",
    "session",
    SESSION_AUTH,
    "denied",
  ),
  typed(
    "auth.revokeOtherClients",
    ["POST"],
    "/api/auth/clients/revoke-others",
    "session",
    SESSION_AUTH,
    "denied",
  ),
  typed(
    "mcpOAuth.protectedResource",
    GET_HEAD,
    "/.well-known/oauth-protected-resource",
    "agent",
    "none (OAuth discovery; 404 while Outside agents is off)",
  ),
  typed(
    "mcpOAuth.mcpProtectedResource",
    GET_HEAD,
    "/.well-known/oauth-protected-resource/mcp",
    "agent",
    "none (OAuth discovery; 404 while Outside agents is off)",
  ),
  typed(
    "mcpOAuth.authorizationServer",
    GET_HEAD,
    "/.well-known/oauth-authorization-server",
    "agent",
    "none (OAuth discovery; 404 while Outside agents is off)",
  ),
  typed(
    "mcpOAuth.register",
    ["POST"],
    "/oauth/mcp/register",
    "agent",
    "none (dynamic client registration; refused while Outside agents is off)",
  ),
  typed(
    "mcpOAuth.authorize",
    GET_HEAD,
    "/oauth/mcp/authorize",
    "agent",
    "none (redirects to the approval page)",
  ),
  typed(
    "mcpOAuth.approval",
    ["POST"],
    "/oauth/mcp/approval",
    "agent",
    "approval request id; browser session for one-click",
  ),
  typed(
    "mcpOAuth.approvalStatus",
    ["POST"],
    "/oauth/mcp/approval-status",
    "agent",
    "approval request id",
  ),
  typed(
    "mcpOAuth.decision",
    ["POST"],
    "/oauth/mcp/decision",
    "agent",
    "browser session (one-click) or pairing code",
  ),
  typed(
    "mcpOAuth.token",
    ["POST"],
    "/oauth/mcp/token",
    "agent",
    "authorization code with PKCE, or refresh token",
  ),
  typed(
    "orchestration.shellSnapshot",
    GET_HEAD,
    "/api/orchestration/shell",
    "session",
    SESSION_AUTH,
  ),
  typed(
    "orchestration.threadSnapshot",
    GET_HEAD,
    "/api/orchestration/threads/:threadId",
    "session",
    SESSION_AUTH,
  ),
  typed(
    "orchestration.threadTranscript",
    GET_HEAD,
    "/api/orchestration/threads/:threadId/transcript",
    "session",
    SESSION_AUTH,
  ),
  typed(
    "orchestration.threadBoundedSnapshot",
    GET_HEAD,
    "/api/orchestration/threads/:threadId/bounded",
    "session",
    SESSION_AUTH,
  ),
  typed(
    "orchestration.threadMediaPage",
    GET_HEAD,
    "/api/orchestration/threads/:threadId/media",
    "session",
    SESSION_AUTH,
  ),
  typed(
    "orchestration.threadHistoryPage",
    GET_HEAD,
    "/api/orchestration/threads/:threadId/history",
    "session",
    SESSION_AUTH,
  ),
  typed("projects.snapshot", GET_HEAD, "/api/projects", "session", SESSION_AUTH),
  typed("projects.mutate", ["POST"], "/api/projects/mutate", "session", SESSION_AUTH),
  typed("pullRequests.diff", ["POST"], "/api/pull-requests/diff", "session", SESSION_AUTH),
  typed(
    "connect.linkProof",
    ["POST"],
    "/api/connect/link-proof",
    "session",
    `${SESSION_AUTH} (relay:write) and OwnerSession; with require off, OwnerSession or direct-local`,
    "denied",
  ),
  typed("connect.relayConfig", ["POST"], "/api/connect/relay-config", "session", SESSION_AUTH),
  typed("connect.linkState", GET_HEAD, "/api/connect/link-state", "session", SESSION_AUTH),
  typed("connect.unlink", ["POST"], "/api/connect/unlink", "session", SESSION_AUTH),
  typed("connect.preferences", ["POST"], "/api/connect/preferences", "session", SESSION_AUTH),
  typed("connect.health", ["POST"], "/api/t3-connect/health", "relay-signed", "relay signature"),
  typed(
    "connect.mintCredential",
    ["POST"],
    "/api/connect/mint-credential",
    "relay-signed",
    "relay signature",
  ),
  typed(
    "connect.t3MintCredential",
    ["POST"],
    "/api/t3-connect/mint-credential",
    "relay-signed",
    "relay signature",
  ),
  typed("webhooks.webhookPost", ["POST"], "/api/hooks/:hookId/:token", "hook", "URL token"),
  typed("webhooks.webhookPut", ["PUT"], "/api/hooks/:hookId/:token", "hook", "URL token"),
  typed("webhooks.webhookPatch", ["PATCH"], "/api/hooks/:hookId/:token", "hook", "URL token"),
  typed("webhooks.webhookGet", GET_HEAD, "/api/hooks/:hookId/:token", "hook", "URL token"),

  // --- MCP transport (McpServer.layerHttp registers every method) ---------
  {
    id: "mcp.transport",
    registration: "mcpTransport",
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    path: "/mcp",
    auth: "provider-session token or mcp-client session (bearer); POST and DELETE only, others 405",
    access: "mcp",
    inner: "denied",
    transport: "session",
  },

  // --- Raw routes ----------------------------------------------------------
  {
    id: "rpc.webSocket",
    registration: "rpcWebSocket",
    methods: GET_HEAD,
    path: "/ws",
    upgrade: "required",
    auth: "websocket ticket or session credential",
    access: "session",
    inner: "denied",
    transport: "session",
  },
  {
    id: "observability.traces",
    registration: "otlpTraces",
    methods: ["POST"],
    path: "/api/observability/v1/traces",
    auth: `${SESSION_AUTH} (orchestration operate)`,
    access: "session",
    inner: "allowed",
    transport: "session",
  },
  {
    id: "assets.read",
    registration: "assets",
    methods: GET_HEAD,
    path: "/api/assets/*",
    auth: "signed asset URL minted for a session",
    access: "session",
    inner: "allowed",
    transport: "session",
  },
  {
    id: "attachments.uploadStatus",
    registration: "attachmentUploadStatus",
    methods: GET_HEAD,
    path: "/api/attachments/upload/*",
    auth: "signed upload URL minted for a session",
    access: "session",
    inner: "allowed",
    transport: "session",
  },
  {
    id: "attachments.upload",
    registration: "attachmentUpload",
    methods: ["POST"],
    path: "/api/attachments/upload/*",
    auth: "signed upload URL minted for a session",
    access: "session",
    inner: "allowed",
    transport: "session",
  },
  {
    id: "apiKey.ticket",
    registration: "apiKeyTicket",
    methods: ["POST"],
    path: "/mcp/api-key",
    auth: "one-use ticket (bearer) and direct-local",
    access: "ticket",
    inner: "denied",
    transport: "session",
  },
  {
    id: "mcp.commandRelay",
    registration: "mcpCommandRelay",
    methods: ALL_METHODS,
    path: "/mcp/relay/:address",
    auth: "provider-session token (bearer) and direct-local; GET/POST/DELETE only, others 405",
    access: "mcp",
    inner: "denied",
    transport: "session",
  },
  {
    id: "local.activity",
    registration: "localActivity",
    methods: GET_HEAD,
    path: "/api/local/activity",
    auth: "none; direct-local only; 404 while require is on (moved to the control channel)",
    access: "local-activity",
    inner: "denied",
    transport: "session",
  },
  {
    id: "debugLog.capture",
    registration: "debugLog",
    methods: ALL_METHODS,
    path: "/api/debug-log/*",
    auth: "session id and token in the URL; POST only, OPTIONS 204, others 405",
    access: "debug",
    inner: "denied",
    transport: "session",
  },
  {
    id: "previewStream.ws",
    registration: "previewStreamGet",
    methods: GET_HEAD,
    path: "/api/preview-stream/ws",
    upgrade: "required",
    auth: "session credential or media ticket with orchestration read scope; preview operate to drive",
    access: "session",
    inner: "allowed",
    transport: "channel",
    channelTarget: "preview",
    bind: ["threadId", "tabId"],
    operate: true,
  },
  {
    id: "previewStream.download",
    registration: "previewStreamGet",
    methods: GET_HEAD,
    path: "/api/preview-stream/download",
    auth: "session credential or media ticket",
    access: "session",
    inner: "allowed",
    transport: "session",
  },
  {
    id: "previewStream.upload",
    registration: "previewStreamUpload",
    methods: ["POST"],
    path: "/api/preview-stream/upload",
    auth: "session credential or media ticket",
    access: "session",
    inner: "allowed",
    transport: "session",
  },

  // Device hub: one wildcard registration, split per sub-route (S4). Paths
  // mirror ALLOWED_PATHS, MUTABLE_PATHS and ALLOWED_WS_PATHS in DeviceHubProxy.ts.
  deviceHub("devices", GET_HEAD, "/api/devices"),
  deviceHub("devicesSocket", GET_HEAD, "/api/devices/ws", { upgrade: "required" }),
  deviceHub("simScreenshot", GET_HEAD_POST, "/vendor/serve-sim/api/screenshot"),
  deviceHub("simEventLog", GET_HEAD, "/vendor/serve-sim/api/event-log"),
  deviceHub("simEventLogEvents", GET_HEAD, "/vendor/serve-sim/api/event-log/events", {
    channel: { bind: ["hostId", "device"] },
  }),
  deviceHub("simStreamMjpeg", GET_HEAD, "/vendor/serve-sim/helper/:udid/stream.mjpeg", {
    channel: { bind: ["hostId", "udid"] },
  }),
  deviceHub("simStreamAvcc", GET_HEAD, "/vendor/serve-sim/helper/:udid/stream.avcc", {
    channel: { bind: ["hostId", "udid"] },
  }),
  deviceHub("simPanelStream1", GET_HEAD, "/vendor/serve-sim/helper/:udid/panel/1/stream.avcc", {
    channel: { bind: ["hostId", "udid"] },
  }),
  deviceHub("simPanelStream3", GET_HEAD, "/vendor/serve-sim/helper/:udid/panel/3/stream.avcc", {
    channel: { bind: ["hostId", "udid"] },
  }),
  deviceHub("simConfig", GET_HEAD, "/vendor/serve-sim/helper/:udid/config"),
  deviceHub("simHealth", GET_HEAD, "/vendor/serve-sim/helper/:udid/health"),
  deviceHub("simAccessibility", GET_HEAD, "/vendor/serve-sim/helper/:udid/ax"),
  deviceHub("simForeground", GET_HEAD, "/vendor/serve-sim/helper/:udid/foreground"),
  deviceHub("simAppState", GET_HEAD, "/vendor/serve-sim/appstate"),
  deviceHub("simInputSocket", GET_HEAD, "/vendor/serve-sim/helper/ws", {
    channel: { bind: ["hostId", "device"] },
    operate: true,
    upgrade: "required",
  }),
  deviceHub("emuDevices", GET_HEAD, "/vendor/serve-emu/api/devices"),
  deviceHub("emuScreenshot", GET_HEAD_POST, "/vendor/serve-emu/api/screenshot"),
  deviceHub("emuStreamMode", GET_HEAD_POST, "/vendor/serve-emu/api/stream-mode", {
    operate: true,
  }),
  deviceHub("emuStreamSettings", GET_HEAD_POST, "/vendor/serve-emu/api/stream-settings", {
    operate: true,
  }),
  deviceHub("emuAccessibility", GET_HEAD, "/vendor/serve-emu/api/accessibility"),
  deviceHub("emuFold", GET_HEAD_POST, "/vendor/serve-emu/api/fold", { operate: true }),
  deviceHub("emuHealth", GET_HEAD, "/vendor/serve-emu/health"),
  deviceHub("emuSocket", GET_HEAD, "/vendor/serve-emu/ws", {
    channel: { bind: ["hostId", "device"] },
    operate: true,
    upgrade: "required",
  }),

  // --- Standalone T3 Connect Link host routes ------------------------------
  {
    id: "link.invitePage",
    registration: "linkHostPage",
    methods: GET_HEAD,
    path: "/link",
    auth: "none while remoteLinks is on and a T3 Connect link invite/link is live (404 otherwise)",
    access: "bootstrap",
    inner: "denied",
    transport: "session",
  },
  {
    id: "link.inviteScript",
    registration: "linkHostScript",
    methods: GET_HEAD,
    path: "/link.js",
    auth: "none while remoteLinks is on and a T3 Connect link invite/link is live (404 otherwise)",
    access: "bootstrap",
    inner: "denied",
    transport: "session",
  },
  {
    id: "link.socket",
    registration: "linkHostSocket",
    methods: GET_HEAD,
    path: "/api/link/v1/ws",
    upgrade: "required",
    auth: "LinkHost bearer token (isolated from SessionStore); rejects any Origin header; 404 while off",
    access: "bootstrap",
    inner: "denied",
    transport: "session",
  },

  // --- Answered by middleware before routing ------------------------------
  {
    id: "cors.preflight",
    registration: "browserApiCors",
    methods: ["OPTIONS"],
    path: "/*",
    auth: "none (CORS preflight; no route runs, no data)",
    access: "bootstrap",
    inner: "denied",
    transport: "session",
  },

  // --- Static bundle (one GET * registration) ------------------------------
  {
    id: "web.connectAgent",
    registration: "staticAndDev",
    methods: GET_HEAD,
    path: "/connect-agent",
    auth: "none (approval page; served even while Outside agents is off, E7c refuses it then)",
    access: "agent",
    inner: "denied",
    transport: "session",
  },
  {
    id: "web.static",
    registration: "staticAndDev",
    methods: GET_HEAD,
    path: "/*",
    excludeFirstSegments: ["api", "oauth", "mcp", ".well-known", "ws"],
    auth: "none (web bundle)",
    access: "static",
    inner: "denied",
    transport: "session",
  },

  // --- End-to-end encrypted socket (E5; mounted only while switched on) -----
  {
    id: "e2e.socket",
    registration: "e2eSocket",
    methods: GET_HEAD,
    path: "/api/e2e/ws",
    upgrade: "required",
    auth: "none on the upgrade; Noise handshake and the device store inside (design v3 §4)",
    access: "e2e-socket",
    inner: "denied",
    transport: "session",
  },
];

/**
 * Main-listener answers that no registered route gives: global middleware that
 * responds itself, the router's 404, and the static handler's fallback for
 * reserved prefixes. Each has its guard where it answers (see `routeMiddleware`
 * and `guardRoutes`).
 */
export const RESPONDER_ENTRIES: ReadonlyArray<RouteEntry> = [
  {
    id: "outsideAgents.off",
    registration: "outsideAgentsGate",
    methods: ALL_METHODS,
    path: "/*",
    auth: "none; constant 403/404 for OAuth discovery, sign-in and the approval page while Outside agents is off",
    access: "agent",
    inner: "denied",
    transport: "session",
  },
  {
    id: "link.token",
    registration: "linkHostToken",
    methods: ["POST"],
    path: "/oauth/token",
    auth: "one-time hashed Link invite secret (no DPoP/Origin/subject_token_type), rate limited; passes through while off",
    access: "bootstrap",
    inner: "denied",
    transport: "session",
  },
  {
    id: "router.notFound",
    registration: "routerNotFound",
    methods: ALL_METHODS,
    path: "/*",
    auth: "none (404, no route)",
    access: "unrouted",
    inner: "denied",
    transport: "session",
  },
  {
    id: "web.reservedFallback",
    registration: "staticAndDev",
    methods: GET_HEAD,
    path: "/*",
    auth: "none (the packaged bundle's index.html for a reserved prefix no route serves)",
    access: "unrouted",
    inner: "denied",
    transport: "session",
  },
];

const controlEntry = (
  id: string,
  methods: ReadonlyArray<RouteMethod>,
  path: string,
  auth = "owner proof: a fresh challenge read from the owner's private directory",
): RouteEntry => ({
  id: `control.${id}`,
  registration: "controlListener",
  methods,
  path,
  auth,
  access: "control",
  inner: "denied",
  transport: "session",
});

/**
 * Routes on listeners the guard does not run on, each with its own handler and
 * credential boundary. Control paths mirror `ControlRoutes.ts`.
 */
export const OTHER_LISTENER_ENTRIES: ReadonlyArray<RouteEntry> = [
  {
    id: "toolGate.stream",
    registration: "toolGateListener",
    methods: ["GET"],
    path: "/connect",
    auth: "Direct loopback, sshcode-mcp upgrade with a one-use private chat ticket",
    access: "ticket",
    inner: "denied",
    transport: "session",
  },
  {
    id: "toolGate.model",
    registration: "toolGateListener",
    methods: ["GET", "POST"],
    path: "/*",
    auth: "Direct loopback, live private session handle for one approved model endpoint",
    access: "session",
    inner: "denied",
    transport: "session",
  },
  {
    id: "cliLogin.callback",
    registration: "cliLoginCallback",
    methods: GET_HEAD,
    path: "/callback",
    auth: "OAuth state value; loopback listener that lives only during `t3 connect` login",
    access: "bootstrap",
    inner: "denied",
    transport: "session",
  },
  controlEntry(
    "challenge",
    ["POST"],
    "/control/challenge",
    "none: issues a one-use challenge whose file only the socket's owner can read",
  ),
  controlEntry("status", ["GET"], "/e2e/status"),
  controlEntry("preflight", ["GET"], "/e2e/preflight"),
  controlEntry("devices", ["GET"], "/e2e/devices"),
  controlEntry("serverKey", ["GET"], "/e2e/server-key"),
  controlEntry("deviceRemove", ["DELETE"], "/e2e/devices/:deviceId"),
  controlEntry("enroll", ["POST"], "/e2e/enroll"),
  controlEntry("enrollKey", ["POST"], "/e2e/enroll-key"),
  controlEntry("enrollEvents", ["GET"], "/e2e/enroll/:enrollmentId/events"),
  controlEntry("enrollCancel", ["DELETE"], "/e2e/enroll/:enrollmentId"),
  controlEntry("require", ["POST"], "/e2e/require"),
  controlEntry("reset", ["POST"], "/e2e/reset"),
  controlEntry("webOrigins", ["POST"], "/e2e/web-origins"),
  controlEntry("outboundPlaintext", ["POST"], "/e2e/outbound-plaintext"),
  controlEntry("localPair", ["POST"], "/local/pair"),
  controlEntry("localConnectSession", ["POST"], "/local/connect-session"),
  controlEntry("localActivity", ["GET"], "/local/activity"),
  controlEntry("localRestartReview", ["GET"], "/local/restart-review"),
  controlEntry("localPlannedRestart", ["POST"], "/local/planned-restart"),
  controlEntry("localKeyChat", ["POST"], "/local/key-chat"),
];

const entriesByRegistration = new Map<string, ReadonlyArray<RouteEntry>>();

/** The entries a registration serves (one stable array per registration). */
export const entriesForRegistration = (registration: RouteRegistrationId) => {
  let entries = entriesByRegistration.get(registration);
  if (entries === undefined) {
    entries = [...ROUTE_ENTRIES, ...RESPONDER_ENTRIES, ...OTHER_LISTENER_ENTRIES].filter(
      (entry) => entry.registration === registration,
    );
    entriesByRegistration.set(registration, entries);
  }
  return entries;
};

// ---------------------------------------------------------------------------
// Assembly: the route guard

/** Effect's router skips a `:param` longer than this (`HTTP_ROUTER_CONFIG` in server.ts). */
export const ROUTER_MAX_PARAM_LENGTH = 512;

export type RouterConfig = Partial<FindMyWay.RouterConfig>;

/**
 * The main router's config: server.ts serves with it and inner requests
 * (E6) match the registry with it, so the two cannot drift.
 */
export const ROUTER_CONFIG: RouterConfig = { maxParamLength: ROUTER_MAX_PARAM_LENGTH };

/**
 * Inside an inner (end-to-end) request: the entry the registry matched. The
 * route guard answers 404 instead of running any route the router picked for
 * another entry (review R1-M2), whatever the mode.
 */
export class InnerRouteExpectation extends Context.Service<
  InnerRouteExpectation,
  { readonly entryId: string }
>()("t3/http/routeRegistry/InnerRouteExpectation") {}

const entriesById = new Map<string, RouteEntry>(
  [...ROUTE_ENTRIES, ...RESPONDER_ENTRIES].map((entry) => [entry.id, entry]),
);

/**
 * Policy decision for one route under `require` mode on a plaintext connection.
 * - `allow`: plaintext handler runs (the route's own auth/require rules apply).
 * - `deny`: refused with 404 before the route's middleware or handler runs.
 * - `require-encrypted`: refused with 404 on a plaintext connection before the
 *   handler runs; accepted inside an end-to-end encrypted session when the entry
 *   allows inner dispatch (`inner: "allowed"`).
 */
export type RoutePlaintextPolicy = "allow" | "deny" | "require-encrypted";

const PLAINTEXT_DENIED_ACCESS: ReadonlySet<RouteAccess> = new Set([
  "debug",
  "local-activity",
  "control",
  "unrouted",
]);

/**
 * Default require-mode policy for a registry entry on a plaintext connection.
 *
 * Routes refused under require (`debug`, `local-activity`, `control`,
 * `unrouted`) are denied before their handler runs. Entries marked
 * `requireEncrypted` are denied on plaintext and accepted only through the
 * encrypted inner route. Session, bootstrap, descriptor, static, relay-signed,
 * hook, agent, mcp, ticket, and e2e-socket entries remain reachable on
 * plaintext so desktop bootstrap, allow-listed `t3 pair` sessions, local
 * agents, webhooks, relay checks, and the E2E socket itself keep working while
 * `E2eRequire` enforces credentials.
 */
export const plaintextRequirePolicy = (entry: RouteEntry): RoutePlaintextPolicy => {
  if (entry.requireEncrypted) return "require-encrypted";
  if (PLAINTEXT_DENIED_ACCESS.has(entry.access)) return "deny";
  return "allow";
};

/**
 * `off`: the guard is not installed (the encrypted socket is switched off).
 * `observe`: every request's decision is recorded and allowed.
 * `require`: enforces the route policy while `isEnforced` returns true (default
 * true; wired to `E2eRequire` on a live server so toggling require takes effect
 * immediately without restart).
 */
export type RouteGateMode = "off" | "observe" | "require";

/** Request facts the guard reports beside the entry. */
export interface RouteTransport {
  /** Node emitted `upgrade` for this request; undefined when it did not come from Node. */
  readonly nodeUpgrade: boolean | undefined;
  /** `Upgrade: websocket`, the header the WebSocket handlers dispatch on. */
  readonly upgradeHeader: boolean;
}

/**
 * What the guard decided for one request. `entryId` names the entry that
 * answers, or is null where a wildcard handler answers 404/405 itself.
 * `problem` is set when the guard cannot name an entry it trusts; require mode
 * refuses those (fail closed).
 */
export interface RouteDecision {
  readonly kind: "route" | "middleware" | "not-found";
  readonly registration: RouteRegistrationId | undefined;
  readonly entryId: string | null;
  readonly problem?:
    | "unregistered"
    | "undeclared-route"
    | "foreign-entry"
    | "untagged-middleware"
    | "unexpected-answer"
    | "late-install";
  readonly method: string;
  /** The installed route the router selected (route decisions). */
  readonly route?: { readonly method: string; readonly path: string };
  /** HEAD answered by a GET route, the router's fallback. */
  readonly headFallback: boolean;
  /** Path parameters as the router resolved them (decoded). */
  readonly params: Readonly<Record<string, string | undefined>>;
  /** Values a wildcard handler resolved and uses (device host and serial, preview tab). */
  readonly bound?: Readonly<Record<string, string | undefined>>;
  readonly transport: RouteTransport;
  /** HTTP status sent when the guard refused the request before its handler. */
  readonly refused?: 400 | 404;
}

/** What the guard installed, reported once per route or middleware at assembly. */
export type RouteInstall =
  | {
      readonly kind: "route";
      readonly registration: RouteRegistrationId | undefined;
      readonly method: string;
      readonly path: string;
      /** The entry, or the registration's entries when its handler dispatches. */
      readonly entryIds: ReadonlyArray<string>;
      readonly problem?: RouteDecision["problem"];
    }
  | {
      readonly kind: "middleware";
      readonly registration: RouteRegistrationId | undefined;
      readonly problem?: RouteDecision["problem"];
    };

export interface RouteGateSettings {
  readonly mode: RouteGateMode;
  /**
   * For `mode: "require"`, whether enforcement is currently active. Defaults to
   * `true` when omitted; the live server wires this to `E2eRequire` so require
   * mode can be toggled without reassembling the router.
   */
  readonly isEnforced?: () => boolean;
  /**
   * Optional override for an entry's plaintext policy in `require` mode.
   * Defaults to `plaintextRequirePolicy`.
   */
  readonly policyFor?: (entry: RouteEntry) => RoutePlaintextPolicy;
  readonly onDecision?: (decision: RouteDecision) => void;
  readonly onInstall?: (install: RouteInstall) => void;
}

const OFF: RouteGateSettings = { mode: "off" };

/**
 * The guard's mode for the server being assembled: `require` wired to
 * `E2eRequire` while the encrypted socket is mounted
 * (`E2eSocketRoute.layerRouteGate`), otherwise the default, `off`.
 */
export const RouteGate = Context.Reference<RouteGateSettings>("t3/http/routeRegistry/RouteGate", {
  defaultValue: () => OFF,
});

/** A wildcard handler's own dispatch, as the guard reads it. */
export interface RouteDispatch {
  /** The entry the handler serves, or null where it answers 404/405 itself. */
  readonly entry: string | null;
  readonly bound?: Readonly<Record<string, string | undefined>>;
}

type DispatchFn = (
  request: HttpServerRequest.HttpServerRequest,
) => RouteDispatch | Effect.Effect<RouteDispatch>;

const dispatchers = new Map<RouteRegistrationId, DispatchFn>();

/**
 * Called at module load next to a wildcard handler. `dispatch` must be built on
 * the same function the handler branches on, so the two cannot drift.
 */
export const defineDispatch = (registration: RouteRegistrationId, dispatch: DispatchFn) => {
  dispatchers.set(registration, dispatch);
};

/** Node requests the gate saw as `upgrade` events (observe mode only). */
const nodeUpgrades = new WeakSet<object>();

/** Called by `gateRouteRequests` for each `upgrade` event in observe mode. */
export const markNodeUpgrade = (source: object) => {
  nodeUpgrades.add(source);
};

const nodeRequestSources = new WeakSet<object>();

/** Called by `gateRouteRequests` for each `request` and `upgrade` event in observe mode. */
export const markNodeRequest = (source: object) => {
  nodeRequestSources.add(source);
};

const transportOf = (request: HttpServerRequest.HttpServerRequest): RouteTransport => {
  const source = request.source;
  const fromNode = typeof source === "object" && source !== null && nodeRequestSources.has(source);
  return {
    nodeUpgrade: fromNode ? nodeUpgrades.has(source) : undefined,
    upgradeHeader: request.headers.upgrade?.toLowerCase() === "websocket",
  };
};

const MISMATCH_WARNING_INTERVAL_MS = 60_000;

/** Per request: whether a route or middleware already made this request's decision. */
class RequestDecided extends Context.Service<RequestDecided, { decided: boolean }>()(
  "t3/http/routeRegistry/RequestDecided",
) {}

type RecordDecision = (decision: RouteDecision) => Effect.Effect<void>;

const isRequireEnforced = (settings: RouteGateSettings): boolean =>
  settings.mode === "require" && (settings.isEnforced ? settings.isEnforced() : true);

const plaintextRefusalStatus = (
  settings: RouteGateSettings,
  decision: RouteDecision,
): 404 | undefined => {
  if (decision.problem !== undefined || decision.entryId === null) return 404;
  const entry = entriesById.get(decision.entryId);
  if (entry === undefined) return 404;
  if (entry.upgrade === "required") {
    if (decision.transport.nodeUpgrade === false || !decision.transport.upgradeHeader) {
      return 404;
    }
  } else if (decision.transport.nodeUpgrade === true || decision.transport.upgradeHeader) {
    return 404;
  }
  const policy = (settings.policyFor ?? plaintextRequirePolicy)(entry);
  return policy === "allow" ? undefined : 404;
};

/**
 * One guarded router's decision sink. Problems warn at most once a minute per
 * router, so a caller cannot drive the log rate.
 */
const makeRecord = (settings: RouteGateSettings): RecordDecision => {
  let lastProblemWarningAt = Number.NEGATIVE_INFINITY;
  const reportProblem = (decision: RouteDecision) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => {
      if (now - lastProblemWarningAt < MISMATCH_WARNING_INTERVAL_MS) return Effect.void;
      lastProblemWarningAt = now;
      return Effect.logWarning(
        isRequireEnforced(settings)
          ? "route guard refused unidentified request (require mode)"
          : "route guard could not name the entry (observe mode)",
        {
          registration: decision.registration,
          problem: decision.problem,
        },
      );
    });
  return (decision) =>
    Effect.withFiber((fiber) => {
      const mark = Context.getOrUndefined(fiber.context, RequestDecided);
      if (mark !== undefined) mark.decided = true;
      settings.onDecision?.(decision);
      return decision.problem === undefined ? Effect.void : reportProblem(decision);
    });
};

const methodsOf = (method: string): ReadonlyArray<string> =>
  method === "*" ? ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] : [method];

/** The entry an installed route serves, or its registration's entries when it dispatches. */
const installTarget = (
  registration: RouteRegistrationId | undefined,
  method: string,
  path: string,
): {
  readonly entryIds: ReadonlyArray<string>;
  readonly dispatch?: DispatchFn;
  readonly problem?: RouteDecision["problem"];
} => {
  if (registration === undefined) return { entryIds: [], problem: "unregistered" };
  const declaration: RouteRegistration = ROUTE_REGISTRATIONS[registration];
  const entries = entriesForRegistration(registration);
  if (declaration.kind === "typed-api") {
    const entry = entries.find(
      (candidate) => candidate.path === path && candidate.methods.includes(method as RouteMethod),
    );
    return entry === undefined
      ? { entryIds: [], problem: "undeclared-route" }
      : { entryIds: [entry.id] };
  }
  if (!declaration.routes?.some((route) => route.method === method && route.path === path)) {
    return { entryIds: [], problem: "undeclared-route" };
  }
  const dispatch = dispatchers.get(registration);
  if (dispatch !== undefined) return { entryIds: entries.map((entry) => entry.id), dispatch };
  const served = entries.filter((entry) =>
    methodsOf(method).every((each) => entry.methods.includes(each as RouteMethod)),
  );
  return served.length === 1
    ? { entryIds: [served[0]!.id] }
    : { entryIds: [], problem: "foreign-entry" };
};

/** One router install as `innerRouteEntry` replays it. */
interface ReplayedRoute {
  readonly registration: RouteRegistrationId;
  readonly method: string;
  readonly path: string;
}

const replayedRouters = new Map<string, FindMyWay.Router<ReplayedRoute>>();

/**
 * The main router's installs, replayed: every declared raw and library route
 * and every typed endpoint, added the way `HttpRouter.make`'s `addAll` adds
 * them, with the server's router config. `routeAssembly.test.ts` proves the
 * real router installs exactly these.
 */
const replayRouter = (config: RouterConfig) => {
  const key = JSON.stringify(config);
  const cached = replayedRouters.get(key);
  if (cached !== undefined) return cached;
  const router = FindMyWay.make<ReplayedRoute>(config);
  const install = (registration: RouteRegistrationId, method: string, path: string) => {
    const route: ReplayedRoute = { registration, method, path };
    const paths = path.endsWith("/*") ? [path, path.slice(0, -2)] : [path];
    for (const each of paths as ReadonlyArray<FindMyWay.PathInput>) {
      if (method === "*") router.all(each, route);
      else router.on(method, each, route);
    }
  };
  for (const registration of Object.values(
    ROUTE_REGISTRATIONS,
  ) as ReadonlyArray<RouteRegistration>) {
    if (registration.listener !== "main") continue;
    for (const route of registration.routes ?? []) {
      install(registration.id as RouteRegistrationId, route.method, route.path);
    }
  }
  for (const entry of entriesForRegistration("environmentHttpApi")) {
    for (const method of entry.methods) {
      if (method !== "HEAD") install("environmentHttpApi", method, entry.path);
    }
  }
  replayedRouters.set(key, router);
  return router;
};

/** The entry a request reaches and the values its wildcard handler resolved. */
export interface InnerRouteMatch {
  readonly entry: RouteEntry;
  /** Device host and serial, preview thread and tab (wildcard handlers only). */
  readonly bound?: Readonly<Record<string, string | undefined>>;
}

/**
 * The entry an inner request (end-to-end HTTP, design v3 §8.2; channels,
 * A-E15a.2) reaches: the route the main router would pick, then the entry the
 * guard would name for it (`installTarget`), so the two cannot disagree. Null
 * where no entry answers (no route, or a wildcard handler's own 404/405).
 */
export const innerRouteMatch = (
  request: HttpServerRequest.HttpServerRequest,
  config: RouterConfig = ROUTER_CONFIG,
): Effect.Effect<InnerRouteMatch | null> =>
  Effect.suspend(() => {
    const router = replayRouter(config);
    const found =
      router.find(request.method, request.url) ??
      (request.method === "HEAD" ? router.find("GET", request.url) : undefined);
    if (found === undefined) return Effect.succeed(null);
    const { registration, method, path } = found.handler;
    const target = installTarget(registration, method, path);
    const entries = entriesForRegistration(registration);
    const byId = (id: string | null) => entries.find((entry) => entry.id === id) ?? null;
    if (target.problem !== undefined) return Effect.succeed(null);
    if (target.dispatch === undefined) {
      const entry = byId(target.entryIds[0] ?? null);
      return Effect.succeed(entry === null ? null : { entry });
    }
    const dispatched = target.dispatch(request);
    return Effect.map(
      Effect.isEffect(dispatched) ? dispatched : Effect.succeed(dispatched),
      (result) => {
        const entry = byId(result.entry);
        if (entry === null) return null;
        return result.bound === undefined ? { entry } : { entry, bound: result.bound };
      },
    );
  });

/** The entry an inner request reaches (`innerRouteMatch` without the bound values). */
export const innerRouteEntry = (
  request: HttpServerRequest.HttpServerRequest,
  config: RouterConfig = ROUTER_CONFIG,
): Effect.Effect<RouteEntry | null> =>
  Effect.map(innerRouteMatch(request, config), (match) => match?.entry ?? null);

// Route-scoped middleware, read the way `HttpRouter.make`'s `addAll` reads it,
// so the guard can run before it. Only the observe-mode router uses these.
const ROUTE_MIDDLEWARE_KEY = "effect/http/HttpRouter/Middleware-";

type MiddlewareFn = (
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse>,
) => Effect.Effect<HttpServerResponse.HttpServerResponse>;

/** A global middleware as `HttpRouter.addGlobalMiddleware` takes it, handling no error. */
type GlobalMiddlewareFn = (
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>,
) => Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>;

const routeMiddlewareOf = (context: Context.Context<never>): ReadonlyArray<MiddlewareFn> => {
  const stacks: Array<ReadonlyArray<MiddlewareFn>> = [];
  let maxLength = 0;
  for (const [key, value] of context.mapUnsafe) {
    if (!key.startsWith(ROUTE_MIDDLEWARE_KEY)) continue;
    const stack = value as ReadonlyArray<MiddlewareFn>;
    stacks.push(stack);
    maxLength = Math.max(maxLength, stack.length);
  }
  if (stacks.length === 0) return [];
  const ordered = new Set<MiddlewareFn>();
  for (let index = maxLength - 1; index >= 0; index--) {
    for (const stack of stacks) if (index < stack.length) ordered.add(stack[index]!);
  }
  return [...ordered].toReversed();
};

const withoutRouteMiddleware = (context: Context.Context<never>) =>
  Context.makeUnsafe<never>(
    new Map([...context.mapUnsafe].filter(([key]) => !key.startsWith(ROUTE_MIDDLEWARE_KEY))),
  );

type AnyRoute = HttpRouter.Route<any, any>;

/**
 * A route as the guard installs it. Route handlers are erased to this shape:
 * their requirements are the router's, provided per request as before.
 */
type InstalledRoute = HttpRouter.Route<never, never>;

/** The guard in front of one installed route: after the router chose it, before its middleware. */
/**
 * Decides whether the route handler runs or the guard answers 404 before it.
 * - Inner (end-to-end) requests carry `InnerRouteExpectation` and are accepted
 *   only when the router matched that exact entry with no problem (R1-M2).
 * - Plaintext requests when require is off (or in observe mode) always run.
 * - Plaintext requests when require is enforced are refused with 404 before
 *   the handler when the entry is denied/require-encrypted, fails closed
 *   (`problem` or null entry), or mismatches upgrade requirements.
 */
const admit = (
  settings: RouteGateSettings,
  fiber: { readonly context: Context.Context<never> },
  decision: RouteDecision,
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse>,
): {
  readonly decision: RouteDecision;
  readonly effect: Effect.Effect<HttpServerResponse.HttpServerResponse>;
} => {
  const expected = Context.getOrUndefined(fiber.context, InnerRouteExpectation);
  if (expected !== undefined) {
    return decision.problem === undefined && decision.entryId === expected.entryId
      ? { decision, effect: handler }
      : {
          decision: { ...decision, refused: 404 },
          effect: Effect.succeed(HttpServerResponse.empty({ status: 404 })),
        };
  }
  if (!isRequireEnforced(settings)) {
    return { decision, effect: handler };
  }
  const refused = plaintextRefusalStatus(settings, decision);
  if (refused !== undefined) {
    return {
      decision: { ...decision, refused },
      effect: Effect.succeed(HttpServerResponse.empty({ status: refused })),
    };
  }
  return { decision, effect: handler };
};

const guardRoute = (
  settings: RouteGateSettings,
  record: RecordDecision,
  registration: RouteRegistrationId | undefined,
  route: { readonly method: string; readonly path: string },
  target: ReturnType<typeof installTarget>,
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse>,
) =>
  Effect.withFiber((fiber) => {
    const request = Context.getUnsafe(fiber.context, HttpServerRequest.HttpServerRequest);
    const selected = Context.getUnsafe(fiber.context, HttpRouter.RouteContext);
    const base = {
      kind: "route" as const,
      registration,
      method: request.method,
      route: { method: route.method, path: route.path },
      headFallback: request.method === "HEAD" && route.method === "GET",
      params: selected.params,
      transport: transportOf(request),
    };
    if (target.dispatch === undefined) {
      const decision: RouteDecision = {
        ...base,
        entryId: target.entryIds[0] ?? null,
        ...(target.problem ? { problem: target.problem } : {}),
      };
      const admitted = admit(settings, fiber, decision, handler);
      return Effect.andThen(record(admitted.decision), admitted.effect);
    }
    const dispatched = target.dispatch(request);
    return Effect.flatMap(
      Effect.isEffect(dispatched) ? dispatched : Effect.succeed(dispatched),
      (result) => {
        const decision: RouteDecision = {
          ...base,
          entryId: result.entry,
          ...(result.bound ? { bound: result.bound } : {}),
          ...(result.entry !== null && !target.entryIds.includes(result.entry)
            ? { problem: "foreign-entry" as const }
            : {}),
        };
        const admitted = admit(settings, fiber, decision, handler);
        return Effect.andThen(record(admitted.decision), admitted.effect);
      },
    );
  });

/** Per request: whether the middleware passed the request on. */
class ResponderProbe extends Context.Service<ResponderProbe, { reached: boolean }>()(
  "t3/http/routeRegistry/ResponderProbe",
) {}

const isAnswer = (value: unknown) =>
  HttpServerResponse.isHttpServerResponse(value) || HttpServerRespondable.isRespondable(value);

/** Whether a middleware's exit is an HTTP answer, the way Effect turns causes into responses. */
const answered = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ||
  exit.cause.reasons.some(
    (reason) =>
      (reason._tag === "Fail" && isAnswer(reason.error)) ||
      (reason._tag === "Die" && isAnswer(reason.defect)),
  );

const guardMiddleware = (
  settings: RouteGateSettings,
  record: RecordDecision,
  registration: RouteRegistrationId | undefined,
  fn: GlobalMiddlewareFn,
): GlobalMiddlewareFn => {
  const declaration: RouteRegistration | undefined =
    registration === undefined ? undefined : ROUTE_REGISTRATIONS[registration];
  const entryId =
    registration === undefined ? null : (entriesForRegistration(registration)[0]?.id ?? null);
  return (app) => {
    const inner = Effect.withFiber<HttpServerResponse.HttpServerResponse, Types.unhandled>(
      (fiber) => {
        const probe = Context.getOrUndefined(fiber.context, ResponderProbe);
        if (probe !== undefined) probe.reached = true;
        return app;
      },
    );
    const wrapped = fn(inner);
    return Effect.withFiber((fiber) => {
      const request = Context.getUnsafe(fiber.context, HttpServerRequest.HttpServerRequest);
      const expected = Context.getOrUndefined(fiber.context, InnerRouteExpectation);
      const probe = { reached: false };
      return Effect.flatMap(
        Effect.exit(wrapped.pipe(Effect.provideService(ResponderProbe, probe))),
        (exit) => {
          const replay = Exit.isSuccess(exit)
            ? Effect.succeed(exit.value)
            : Effect.failCause(exit.cause);
          // Only an answer counts: a response, or a failure that becomes one
          // (HttpServerRespondable). An interruption or other failure gave none.
          if (probe.reached || !answered(exit)) return replay;
          const answers = declaration?.kind === "middleware" && declaration.answers === true;
          const refuse = !answers && expected === undefined && isRequireEnforced(settings);
          const decision: RouteDecision = {
            kind: "middleware",
            registration,
            entryId: answers ? entryId : null,
            ...(answers
              ? {}
              : {
                  problem:
                    registration === undefined
                      ? ("untagged-middleware" as const)
                      : ("unexpected-answer" as const),
                }),
            method: request.method,
            headFallback: false,
            params: {},
            transport: transportOf(request),
            ...(refuse ? { refused: 404 as const } : {}),
          };
          return Effect.andThen(
            record(decision),
            refuse ? Effect.succeed(HttpServerResponse.empty({ status: 404 })) : replay,
          );
        },
      );
    });
  };
};

const isRouteNotFound = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "reason" in error &&
  typeof error.reason === "object" &&
  error.reason !== null &&
  "_tag" in error.reason &&
  error.reason._tag === "RouteNotFound";

interface Guard {
  readonly install: (
    registration: RouteRegistrationId | undefined,
    routes: ReadonlyArray<{ readonly method: string; readonly path: string }>,
  ) => Effect.Effect<void>;
  readonly forRegistration: (registration: RouteRegistrationId) => HttpRouter.HttpRouter;
  /** Ends assembly: later routes are refused, not installed. */
  readonly seal: () => void;
}

const guards = new WeakMap<HttpRouter.HttpRouter, Guard>();

const makeGuardedRouter = (
  real: HttpRouter.HttpRouter,
  settings: RouteGateSettings,
): Effect.Effect<HttpRouter.HttpRouter> => {
  const record = makeRecord(settings);
  let sealed = false;
  const install = (
    registration: RouteRegistrationId | undefined,
    routes: ReadonlyArray<{ readonly method: string; readonly path: string }>,
  ) =>
    Effect.contextWith((context: Context.Context<never>) => {
      if (sealed) {
        // Effect's router still accepts routes after it serves; a guarded one does not.
        for (const route of routes) {
          settings.onInstall?.({
            kind: "route",
            registration,
            method: route.method,
            path: route.path,
            entryIds: [],
            problem: "late-install",
          });
        }
        return Effect.void;
      }
      const middleware = routeMiddlewareOf(context);
      const guarded = (routes as ReadonlyArray<InstalledRoute>).map((route) => {
        const target = installTarget(registration, route.method, route.path);
        settings.onInstall?.({
          kind: "route",
          registration,
          method: route.method,
          path: route.path,
          entryIds: target.entryIds,
          ...(target.problem ? { problem: target.problem } : {}),
        });
        let handler = route.handler;
        for (const fn of middleware) handler = fn(handler);
        return {
          ...route,
          handler: guardRoute(settings, record, registration, route, target, handler),
        };
      });
      return real
        .addAll(guarded)
        .pipe(Effect.updateContext<never, never>(() => withoutRouteMiddleware(context)));
    });
  const router = (registration: RouteRegistrationId | undefined): HttpRouter.HttpRouter =>
    HttpRouter.HttpRouter.of({
      ...real,
      prefixed: () => {
        throw new Error("routeRegistry: a prefixed router would bypass the route guard");
      },
      add: (method, path, handler, options) =>
        install(registration, [HttpRouter.route(method, path, handler, options)]),
      addAll: (routes) => install(registration, routes),
      addGlobalMiddleware: (fn) => {
        const tag =
          registration !== undefined && ROUTE_REGISTRATIONS[registration].kind === "middleware"
            ? registration
            : undefined;
        if (sealed) {
          settings.onInstall?.({ kind: "middleware", registration: tag, problem: "late-install" });
          return Effect.void;
        }
        settings.onInstall?.({
          kind: "middleware",
          registration: tag,
          ...(tag === undefined ? { problem: "untagged-middleware" as const } : {}),
        });
        return real.addGlobalMiddleware(
          guardMiddleware(settings, record, tag, fn as unknown as GlobalMiddlewareFn),
        );
      },
    });
  const guarded = router(undefined);
  guards.set(guarded, {
    install,
    forRegistration: (registration) => {
      const scoped = router(registration);
      guards.set(scoped, guards.get(guarded)!);
      return scoped;
    },
    seal: () => {
      sealed = true;
    },
  });
  // Added first, so it is the outermost global middleware: the router's own
  // 404 passes through every other one before it reaches this. Under require
  // mode, non-canonical plaintext targets are refused with 400 before any
  // middleware or route runs. A 404 from a route that already has its decision
  // is that route's answer, not the router's.
  const notFound: GlobalMiddlewareFn = (app) =>
    Effect.withFiber((fiber) => {
      const request = Context.getUnsafe(fiber.context, HttpServerRequest.HttpServerRequest);
      const expected = Context.getOrUndefined(fiber.context, InnerRouteExpectation);
      if (
        expected === undefined &&
        isRequireEnforced(settings) &&
        structuralRefusalStatus(request.method, request.url) !== undefined
      ) {
        return Effect.succeed(HttpServerResponse.empty({ status: 400 }));
      }
      const mark = { decided: false };
      return app.pipe(
        Effect.tapError((error) =>
          isRouteNotFound(error) && !mark.decided
            ? record({
                kind: "not-found",
                registration: "routerNotFound",
                entryId: "router.notFound",
                method: request.method,
                headFallback: false,
                params: {},
                transport: transportOf(request),
              })
            : Effect.void,
        ),
        Effect.provideService(RequestDecided, mark),
      );
    });
  return real.addGlobalMiddleware(notFound).pipe(Effect.as(guarded));
};

/**
 * A guarded router for tests that assemble a few routes by hand. With the gate
 * off it is the router itself; in observe mode each route is installed behind
 * the guard. It never seals: server.ts uses `guardRoutes`.
 */
export const layerRouteGuard: Layer.Layer<HttpRouter.HttpRouter, never, HttpRouter.HttpRouter> =
  Layer.effect(
    HttpRouter.HttpRouter,
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      const settings = yield* RouteGate;
      return settings.mode === "off" ? router : yield* makeGuardedRouter(router, settings);
    }),
  );

/**
 * Builds the main listener's route layers on the guarded router, as server.ts
 * does. Off: `routes` itself on the router it is given. Observe: routes and
 * middleware install behind the guard, and the router is sealed once `routes`
 * is built, so nothing registered later is served.
 */
export const guardRoutes = <A, E, R>(
  routes: Layer.Layer<A, E, R>,
): Layer.Layer<A, E, R | HttpRouter.HttpRouter> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const settings = yield* RouteGate;
      if (settings.mode === "off") return routes;
      const guarded = yield* makeGuardedRouter(yield* HttpRouter.HttpRouter, settings);
      return routes.pipe(
        Layer.tap(() => Effect.sync(() => guards.get(guarded)!.seal())),
        Layer.provide(Layer.succeed(HttpRouter.HttpRouter, guarded)),
      );
    }),
  );

type RouteHandler<E, R> =
  | HttpServerResponse.HttpServerResponse
  | Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>
  | ((
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>);

/** In-place swap for `router.add` inside `useRouter`. */
export const addRoute = <E = never, R = never>(
  router: HttpRouter.HttpRouter,
  registration: RouteRegistrationId,
  method: RouterMethod,
  path: HttpRouter.PathInput,
  handler: RouteHandler<E, R>,
  options?: { readonly uninterruptible?: boolean | undefined },
) => {
  const guard = guards.get(router);
  return guard === undefined
    ? router.add(method, path, handler, options)
    : guard.install(registration, [HttpRouter.route(method, path, handler, options)]);
};

/** In-place swap for `HttpRouter.add`. */
export const registerRoute = <E = never, R = never>(
  registration: RouteRegistrationId,
  method: RouterMethod,
  path: HttpRouter.PathInput,
  handler: RouteHandler<E, R>,
  options?: { readonly uninterruptible?: boolean | undefined },
) =>
  HttpRouter.use((router) => addRoute<E, R>(router, registration, method, path, handler, options));

/** In-place swap for `HttpRouter.addAll`, for routes built with `HttpRouter.route`. */
export const registerRoutes = <const Routes extends ReadonlyArray<AnyRoute>>(
  registration: RouteRegistrationId,
  routes: Routes,
): ReturnType<typeof HttpRouter.addAll<Routes, never, never>> =>
  HttpRouter.use((router) => {
    const guard = guards.get(router);
    return guard === undefined ? router.addAll(routes) : guard.install(registration, routes);
  });

/** In-place swap for `HttpRouter.use`. */
export const useRouter: typeof HttpRouter.use = HttpRouter.use;

/** Builds `layer` on a router that names `registration` for every route it adds. */
const onRegistration = <A, E, R>(
  registration: RouteRegistrationId,
  layer: Layer.Layer<A, E, R>,
): Layer.Layer<A, E, R | HttpRouter.HttpRouter> =>
  Layer.unwrap(
    Effect.map(HttpRouter.HttpRouter, (router) => {
      const guard = guards.get(router);
      return guard === undefined
        ? layer
        : layer.pipe(
            Layer.provide(
              Layer.succeed(HttpRouter.HttpRouter, guard.forRegistration(registration)),
            ),
          );
    }),
  );

/** In-place swap for `HttpApiBuilder.layer`; endpoints have entries keyed `group.endpoint`. */
export const registerHttpApi: typeof HttpApiBuilder.layer = ((
  ...args: Parameters<typeof HttpApiBuilder.layer>
) =>
  onRegistration(
    "environmentHttpApi",
    HttpApiBuilder.layer(...args),
  )) as typeof HttpApiBuilder.layer;

/**
 * Names a global middleware layer for the route guard. Every global middleware
 * on the main router is built through this; with the gate off it is `layer`
 * itself. One whose registration `answers` gets a decision for each request it
 * answers without calling the route.
 */
export const routeMiddleware = <A, E, R>(
  registration: RouteRegistrationId,
  layer: Layer.Layer<A, E, R>,
): Layer.Layer<A, E, R | HttpRouter.HttpRouter> => onRegistration(registration, layer);

/** In-place swap for `McpServer.layerHttp`; its routes are the `mcp.transport` entry. */
export const registerMcpHttp: typeof McpServer.layerHttp = (options) =>
  onRegistration("mcpTransport", McpServer.layerHttp(options));
