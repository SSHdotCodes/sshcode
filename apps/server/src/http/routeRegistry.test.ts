// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentHttpApi,
  ExecutionEnvironmentDescriptor,
  LOCAL_DEVICE_HOST_ID,
} from "@t3tools/contracts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { McpProtocol } from "effect/ai";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientResponse,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import { it as effectIt } from "@effect/vitest";
import { describe, expect, it } from "vite-plus/test";

import { ASSET_ROUTE_PREFIX } from "../assets/AssetAccess.ts";
import { ATTACHMENT_UPLOAD_ROUTE_PREFIX } from "../assets/AttachmentUpload.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpOAuthHttp from "../auth/mcpOAuthHttp.ts";
import * as OutsideAgents from "../auth/OutsideAgents.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import { ROUTE_PREFIX as DEBUG_LOG_ROUTE_PREFIX } from "../debug/DebugLog.ts";
import * as DebugLogHttp from "../debug/DebugLogHttp.ts";
import * as DeviceHubProxy from "../device/DeviceHubProxy.ts";
import { DEVICE_HUB_ROUTE_PREFIX, DeviceService } from "../device/DeviceService.ts";
import { isDevProxiedPath } from "@t3tools/shared/devProxy";
import { TOOL_GATE_ROUTES } from "../secrets/ToolGate.ts";
import * as ServerHttp from "../http.ts";
import { MCP_HTTP_PATH } from "../httpCors.ts";
import { isLoopbackHostname } from "../requestProvenance.ts";
import * as WorkingThreadsHttp from "../orchestration-v2/WorkingThreadsHttp.ts";
import * as CommandRelay from "../mcp/CommandRelay.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as ServerBrowserStream from "../preview/ServerBrowserStream.ts";
import { WEBHOOK_ROUTE_PREFIX } from "../scheduledTasks/ScheduledTaskService.ts";
import * as ApiKeyHttp from "../secrets/ApiKeyHttp.ts";
import { structuralRefusalStatus } from "./routeGate.ts";
import {
  entriesForRegistration,
  guardRoutes,
  InnerRouteExpectation,
  layerRouteGuard,
  OTHER_LISTENER_ENTRIES,
  plaintextRequirePolicy,
  registerMcpHttp,
  registerRoute,
  registerRoutes,
  RESPONDER_ENTRIES,
  ROUTE_ACCESS_CLASSES,
  ROUTE_ENTRIES,
  ROUTE_REGISTRATIONS,
  ROUTER_MAX_PARAM_LENGTH,
  RouteGate,
  routeMiddleware,
  useRouter,
  type RouteDecision,
  type RouteEntry,
  type RouteGateSettings,
  type RouteInstall,
  type RouteMethod,
  type RouteRegistrationId,
} from "./routeRegistry.ts";

const routesOf = (id: RouteRegistrationId) => {
  const registration = ROUTE_REGISTRATIONS[id];
  return "routes" in registration ? registration.routes : [];
};

const SERVER_SRC = NodePath.resolve(import.meta.dirname, "..");
const REGISTRY_FILE = "http/routeRegistry.ts";

// ---------------------------------------------------------------------------
// Source scan (A-E0a.1)

interface ScanFinding {
  readonly file: string;
  readonly line: number;
  readonly text: string;
  readonly rule: string;
}

/** Every way the code can add a route without going through the registry. */
const FORBIDDEN_CALLS: ReadonlyArray<{ readonly rule: string; readonly pattern: RegExp }> = [
  {
    rule: "HttpRouter.add/addAll/use/prefixed, called or extracted",
    pattern: /\bHttpRouter\s*(?:\.\s*(?:add|addAll|use|prefixed)\b|\[)/g,
  },
  { rule: "router.add/addAll/prefixed", pattern: /\brouter\s*\.\s*(?:add|addAll|prefixed)\b/g },
  {
    rule: "a router method destructured or called bare",
    pattern:
      /\{[^}\n]*\b(?:add|addAll|prefixed|addGlobalMiddleware)\b[^}\n]*\}\s*=(?![=>])|(?<![\w.])add(?:All)?\s*\(\s*["'`](?:\*|GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|QUERY)["'`]/g,
  },
  {
    rule: "a route added on any router-like receiver",
    pattern:
      /\.\s*add\s*\(\s*["'`](?:\*|GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|QUERY)["'`]|\.\s*addAll\s*\(/g,
  },
  {
    rule: "a router of its own (HttpRouter.make/layer/toHttpEffect/toWebHandler)",
    pattern: /\bHttpRouter\s*\.\s*(?:make|layer|toHttpEffect|toWebHandler)\b/g,
  },
  {
    rule: "HttpApiBuilder.layer, called or extracted",
    pattern: /\bHttpApiBuilder\s*(?:\.\s*layer\b|\[)/g,
  },
  {
    rule: "McpServer.layerHttp mount, called or extracted",
    pattern: /\blayerHttp(?:RequestScoped)?\b/g,
  },
  {
    rule: "router module renamed or re-exported",
    pattern: /\b(?:HttpRouter|HttpApiBuilder|McpServer)\s+as\s+\w+/g,
  },
  {
    rule: "router module imported under another name",
    pattern:
      /import\s*\*\s*as\s+(?!HttpRouter\b|HttpApiBuilder\b|McpServer\b)\w+\s+from\s*["']effect\/(?:http\/HttpRouter|http-api\/HttpApiBuilder|ai\/McpServer)["']/g,
  },
  {
    rule: "router functions imported directly",
    pattern:
      /import\s*\{[^}]*\}\s*from\s*["']effect\/(?:http\/HttpRouter|http-api\/HttpApiBuilder|ai\/McpServer)["']/g,
  },
  {
    rule: "Effect HTTP barrel imported as a namespace (hides the router behind computed access)",
    pattern: /import\s*\*\s*as\s+\w+\s+from\s*["']effect\/(?:http|http-api|ai)["']/g,
  },
  {
    rule: "a listener of its own",
    pattern:
      /\bcreate(?:Secure)?Server\b|\bHttpRouter\s*\.\s*serve\b|\bNodeHttpServer\s*\.\s*(?:layer|make)\w*\b|\bnew\s+WebSocketServer\b/g,
  },
];

/**
 * Listener call sites and the routing or credential boundary for each one.
 * A new listener, even in a file listed here, fails the scan until its own
 * line is listed with its boundary.
 * Each `site` is a fragment of exactly one line in the file.
 */
const SEPARATE_LISTENERS: Readonly<
  Record<string, ReadonlyArray<{ readonly site: string; readonly reason: string }>>
> = {
  "server.ts": [
    { site: "return NodeHttpServer.layer(", reason: "the main listener" },
    {
      site: "gateRouteRequests(NodeHttp.createServer(), routeGate)",
      reason: "the main listener's Node server, behind the structural gate",
    },
    {
      site: "HttpRouter.serve(layerMakeRoutes",
      reason: "the main router; every route registers through guardRoutes",
    },
  ],
  "cloud/CliTokenManager.ts": [
    {
      site: "HttpRouter.serve(layerCallbackRoute",
      reason:
        "T3 Connect CLI login callback: loopback, lives only during a login, validates its OAuth state and code (OTHER_LISTENER_ENTRIES)",
    },
    { site: "NodeHttpServer.layer(NodeHttp.createServer", reason: "the same callback's server" },
  ],
  "provider/CodexChatGptAuth.ts": [
    {
      site: "NodeHttp.createServer((request, response)",
      reason: "Codex login callback: loopback, validates the callback path and its state value",
    },
  ],
  "secrets/ToolGate.ts": [
    {
      site: "const server = NodeHttp.createServer((req, res) => {",
      reason:
        "Private IPv4 loopback. The model endpoint requires a bound session handle. MCP upgrades consume a one-use ticket. Both reject forwarded, browser-originated and nonprivate requests (OTHER_LISTENER_ENTRIES).",
    },
  ],
  "control/ControlListener.ts": [
    {
      site: "NodeHttpServer.make(",
      reason:
        "control channel on a 0600 Unix socket in the owner's private directory. POST /control/challenge issues a challenge to whoever can open the socket; every other route consumes one (routes in OTHER_LISTENER_ENTRIES)",
    },
    { site: "NodeHttp.createServer({", reason: "the control channel's Node server" },
  ],
  "htmlRender/publicProxy.ts": [
    {
      site: "NodeNet.createServer((client)",
      reason:
        "preview SOCKS proxy on loopback: unauthenticated SOCKS today, egress to public destinations only; A-H0 adds a password",
    },
  ],
  "process/SpawnLauncher.ts": [
    {
      site: ".createServer((socket) => {",
      reason:
        "the process launcher's Unix socket in a private folder: each connection becomes one stdio stream of a command the server asked for, after a random token",
    },
  ],
  "preview/QaSandboxHost.ts": [
    { site: "NodeNet.createServer();", reason: "QA sandbox port probe: listens and closes" },
    { site: "NodeNet.createServer();", reason: "QA sandbox port probe: listens and closes" },
  ],
  "cli/sshHelper.ts": [
    { site: "NodeNet.createServer();", reason: "port probe: listens and closes, serves nothing" },
  ],
  "cloud/tunnelConfinement.ts": [
    {
      site: "NodeNet.createServer((socket)",
      reason: "confinement self-test socket, closed after the probe",
    },
    {
      site: "NodeNet.createServer((socket)",
      reason: "confinement self-test socket, closed after the probe",
    },
  ],
  "device/sshDeviceScript.ts": [
    {
      site: "net.createServer();",
      reason: "text of a port-probe script run on a remote device host, not code of this server",
    },
  ],
  "link/fakeLinkHost.test-utils.ts": [
    {
      site: "NodeHttps.createServer({ key: TEST_HOST_KEY, cert: TEST_HOST_CERT })",
      reason:
        "test-only fake link host for the dialer tests: loopback, never imported by the server",
    },
  ],
  "orchestration-v2/testkit/worstMoments.ts": [
    {
      site: "const listener = NodeNet.createServer((socket) => {",
      reason: "test-only loopback socket that pauses a scripted provider until EOF",
    },
  ],
  "packages/shared/src/Net.ts": [
    { site: "NodeNet.createServer();", reason: "port probe: listens and closes" },
    { site: "NodeNet.createServer();", reason: "port probe: listens and closes" },
  ],
  "packages/shared/src/codexAuthCallback.ts": [
    {
      site: "NodeHttp.createServer((incoming, response)",
      reason: "Codex login callback: loopback, validates the callback path and its state value",
    },
  ],
  "packages/ssh/src/tunnel.ts": [
    { site: "net.createServer();", reason: "port probe in a script run on the remote host" },
  ],
};

interface WorkspacePackage {
  readonly dir: string;
  readonly exports: Readonly<Record<string, unknown>>;
}

const WORKSPACE_ROOT = NodePath.resolve(SERVER_SRC, "../../..");

const workspacePackages = (() => {
  const packages = new Map<string, WorkspacePackage>();
  for (const dir of NodeFS.readdirSync(NodePath.join(WORKSPACE_ROOT, "packages"))) {
    const manifestPath = NodePath.join(WORKSPACE_ROOT, "packages", dir, "package.json");
    if (!NodeFS.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as {
      readonly name: string;
      readonly exports?: Readonly<Record<string, unknown>>;
    };
    packages.set(manifest.name, {
      dir: NodePath.join("packages", dir),
      exports: manifest.exports ?? {},
    });
  }
  return packages;
})();

/** Whether a workspace-package import names a real export, which the package scan then covers. */
const resolvesToWorkspaceExport = (specifier: string) => {
  for (const [name, pkg] of workspacePackages) {
    if (specifier !== name && !specifier.startsWith(`${name}/`)) continue;
    const subpath = specifier === name ? "." : `.${specifier.slice(name.length)}`;
    if (subpath in pkg.exports) return true;
    return Object.keys(pkg.exports).some((key) => {
      const star = key.indexOf("*");
      return (
        star !== -1 &&
        subpath.startsWith(key.slice(0, star)) &&
        subpath.endsWith(key.slice(star + 1))
      );
    });
  }
  return undefined;
};

const scanSource = (file: string, source: string): ReadonlyArray<ScanFinding> => {
  const findings: Array<ScanFinding> = [];
  const lines = source.split("\n");
  const at = (index: number | undefined) => source.slice(0, index).split("\n").length;
  for (const { rule, pattern } of FORBIDDEN_CALLS) {
    const sites = rule === "a listener of its own" ? [...(SEPARATE_LISTENERS[file] ?? [])] : [];
    const seenLines = new Set<number>();
    for (const match of source.matchAll(pattern)) {
      const line = at(match.index);
      const text = lines[line - 1]!.trim();
      if (rule === "a listener of its own") {
        if (text.startsWith("//") || text.startsWith("*")) continue;
        if (seenLines.has(line)) continue;
        seenLines.add(line);
        const site = sites.findIndex((candidate) => text.includes(candidate.site));
        if (site !== -1) {
          sites.splice(site, 1);
          continue;
        }
      }
      findings.push({ file, line, rule, text });
    }
  }
  // A layer from another workspace package is covered only if the scan reads it:
  // each import must name a real export of a package the scan covers.
  for (const match of source.matchAll(
    /\bfrom\s*["']([^"'.][^"']*)["']|\bimport\s*\(\s*["']([^"'.][^"']*)["']/g,
  )) {
    const specifier = match[1] ?? match[2]!;
    if (resolvesToWorkspaceExport(specifier) === false) {
      const line = at(match.index);
      findings.push({
        file,
        line,
        rule: "import of a workspace module the scan cannot read",
        text: lines[line - 1]!.trim(),
      });
    }
  }
  return findings;
};

const readSources = (root: string, prefix: string) =>
  NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter(
      (file) =>
        /\.(ts|tsx|mts)$/.test(file) &&
        !/\.test\.(ts|tsx|mts)$/.test(file) &&
        !file.split(NodePath.sep).includes("node_modules"),
    )
    .map((file) => file.split(NodePath.sep).join("/"))
    .map((file) => ({
      file: `${prefix}${file}`,
      source: NodeFS.readFileSync(NodePath.join(root, file), "utf8"),
    }));

const sourceFiles = (): ReadonlyArray<{ readonly file: string; readonly source: string }> =>
  readSources(SERVER_SRC, "").filter((entry) => entry.file !== REGISTRY_FILE);

/** Every workspace package the server can import: their source may not add routes either. */
const packageSourceFiles = () =>
  [...workspacePackages.values()].flatMap((pkg) => {
    const src = NodePath.join(WORKSPACE_ROOT, pkg.dir, "src");
    return NodeFS.existsSync(src) ? readSources(src, `${pkg.dir}/src/`) : [];
  });

const describeFindings = (findings: ReadonlyArray<ScanFinding>) =>
  findings
    .map(
      (finding) =>
        `${finding.file.startsWith("packages/") ? "" : "apps/server/src/"}${finding.file}:${finding.line} adds a route the registry does not know (${finding.rule}): ${finding.text}\n` +
        `  Register it through http/routeRegistry.ts (registerRoute, addRoute, useRouter, registerHttpApi, registerMcpHttp) with an entry for every route it serves.`,
    )
    .join("\n");

/** Raw registrations used in source, by registration id. */
const registrationCallSites = (
  files: ReadonlyArray<{ readonly file: string; readonly source: string }>,
) => {
  const sites = new Map<string, Array<string>>();
  const add = (id: string, file: string) => sites.set(id, [...(sites.get(id) ?? []), file]);
  for (const { file, source } of files) {
    for (const match of source.matchAll(/\bregisterRoute\(\s*"(\w+)"/g)) add(match[1]!, file);
    for (const match of source.matchAll(/\baddRoute\(\s*\w+\s*,\s*"(\w+)"/g)) add(match[1]!, file);
    for (const _ of source.matchAll(/\bregisterHttpApi\(/g)) add("environmentHttpApi", file);
    for (const _ of source.matchAll(/\bregisterMcpHttp\(/g)) add("mcpTransport", file);
    for (const match of source.matchAll(/\brouteMiddleware\(\s*"(\w+)"/g)) add(match[1]!, file);
  }
  return sites;
};

describe("route registry source scan", () => {
  it("finds no route added outside the registry", () => {
    const findings = sourceFiles().flatMap(({ file, source }) => scanSource(file, source));
    expect(findings, describeFindings(findings)).toEqual([]);
  });

  it("finds no route or listener in any workspace package the server can import", () => {
    const findings = packageSourceFiles().flatMap(({ file, source }) =>
      scanSource(file, source).filter(
        (finding) => finding.rule !== "import of a workspace module the scan cannot read",
      ),
    );
    expect(findings, describeFindings(findings)).toEqual([]);
  });

  it("lists only separate listener call sites that still exist", () => {
    const sources = new Map(
      [...sourceFiles(), ...packageSourceFiles()].map((entry) => [entry.file, entry.source]),
    );
    const missing = Object.entries(SEPARATE_LISTENERS).flatMap(([file, sites]) => {
      const lines = (sources.get(file) ?? "").split("\n");
      return sites
        .map((site) => site.site)
        .filter(
          (site, index, all) =>
            lines.filter((line) => line.includes(site)).length <
            all.slice(0, index + 1).filter((other) => other === site).length,
        )
        .map((site) => `${file}: ${site}`);
    });
    expect(missing).toEqual([]);
  });

  it("flags every form the earlier scan missed", () => {
    const fixture = [
      `export const a = HttpRouter.add("GET", "/x", handler);`,
      `export const b = HttpRouter.addAll([HttpRouter.route("GET", "/y", handler)]);`,
      `export const c = HttpRouter.use((router) => router.add("GET", "/z", handler));`,
      `yield* router.addAll(routes);`,
      `export const d = HttpRouter.prefixed("/p");`,
      `export const e = HttpApiBuilder.layer(SomeApi);`,
      `export const f = McpServer.layerHttp({ path: "/mcp2" });`,
      `export const g = Other.layerHttpRequestScoped({ path: "/mcp3" });`,
      `import * as R from "effect/http/HttpRouter";`,
      `import { HttpRouter as R2 } from "effect/http";`,
      `import { add } from "effect/http/HttpRouter";`,
    ].join("\n");
    const findings = scanSource("fixture.ts", fixture);
    expect([...new Set(findings.map((finding) => finding.line))].toSorted((x, y) => x - y)).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    );
    expect(describeFindings(findings.filter((finding) => finding.line === 2))).toContain(
      `apps/server/src/fixture.ts:2 adds a route the registry does not know (HttpRouter.add/addAll/use/prefixed, called or extracted): export const b = HttpRouter.addAll(`,
    );
  });

  it.each([
    {
      name: "a registration in a useRouter callback with a locally named service",
      source: 'export const layer = useRouter((routes) => routes.add("GET", "/fixture", handler));',
    },
    {
      name: "a dynamic path passed to an extracted registration method",
      source: [
        "const mount = HttpRouter.add;",
        'export const layer = mount("GET", `/fixture/${suffix}`, handler);',
      ].join("\n"),
    },
    {
      name: "a re-export of the router used through a different name",
      source: [
        'export { HttpRouter as ApplicationRoutes } from "effect/http";',
        'import { ApplicationRoutes } from "./routeSupport.ts";',
        'export const layer = ApplicationRoutes.add("GET", "/fixture", handler);',
      ].join("\n"),
    },
    {
      name: "computed router access through a package namespace",
      source: [
        'import * as EffectHttp from "effect/http";',
        'export const layer = EffectHttp.HttpRouter["add"]("GET", "/fixture", handler);',
      ].join("\n"),
    },
    {
      name: "a transport layer mounted through an extracted library method",
      source: [
        "const mount = McpServer.layerHttp;",
        'export const layer = mount({ path: "/fixture" });',
      ].join("\n"),
    },
    {
      name: "a route layer mounted from another workspace package",
      source: [
        'import { ExperimentalRoutes } from "@t3tools/shared/experimental-routes";',
        "export const layer = Layer.mergeAll(EnvironmentRoutes, ExperimentalRoutes);",
      ].join("\n"),
    },
    {
      name: "a second independently constructed Node HTTP listener",
      source: [
        'import * as NodeHttp from "node:http";',
        'export const server = NodeHttp.createServer((_request, response) => response.end("fixture"));',
        'server.listen(0, "127.0.0.1");',
      ].join("\n"),
    },
  ])("flags $name", ({ source }) => {
    expect(scanSource("reviewFixture.ts", source)).not.toHaveLength(0);
  });

  it.each([
    {
      name: "a destructured router service method",
      file: "fixture.ts",
      source:
        'const { add } = yield* HttpRouter.HttpRouter; yield* add("GET", "/fixture", handler);',
    },
    {
      name: "an extracted Node listener constructor",
      file: "fixture.ts",
      source: 'const open = NodeHttp.createServer; open(handler).listen(0, "127.0.0.1");',
    },
    {
      name: "a new listener in a file with an existing exception",
      file: "server.ts",
      source: 'NodeHttp.createServer(handler).listen(0, "127.0.0.1");',
    },
  ])("flags $name", ({ file, source }) => {
    expect(scanSource(file, source)).not.toHaveLength(0);
  });

  it("counts a second identical listener in a test fixture", () => {
    const source = "const listener = NodeNet.createServer((socket) => { socket.end(); });";
    const findings = scanSource(
      "orchestration-v2/testkit/worstMoments.ts",
      `{ ${source} }\n{ ${source} }`,
    );
    expect(findings.map(({ line }) => line)).toEqual([2]);
  });

  it("allows the router calls that add no route", () => {
    const fixture = [
      `const m = HttpRouter.middleware(fn, { global: true });`,
      `Layer.provide(HttpRouter.disableLogger);`,
      `const s = new Set(); s.add(1);`,
      `export const layerHttpCompression = HttpRouter.middleware(x);`,
    ].join("\n");
    expect(scanSource("fixture.ts", fixture)).toEqual([]);
  });

  it("uses each router registration exactly once, in the file the registry names", () => {
    const sites = registrationCallSites(sourceFiles());
    const expected = Object.values(ROUTE_REGISTRATIONS)
      .filter((registration) => registration.kind !== "router" && registration.kind !== "listener")
      .map((registration) => [registration.id, [registration.file]] as const);
    expect(Object.fromEntries([...sites].toSorted(([a], [b]) => a.localeCompare(b)))).toEqual(
      Object.fromEntries(expected.toSorted(([a], [b]) => a.localeCompare(b))),
    );
  });
});

// ---------------------------------------------------------------------------
// Typed API reflection (§9.4 test 2)

const ENDPOINT_HEAD_TOO = (method: string): ReadonlyArray<RouteMethod> =>
  method === "GET" ? ["GET", "HEAD"] : [method as RouteMethod];

describe("route registry against EnvironmentHttpApi", () => {
  it("has exactly one entry per typed endpoint, with its method and path", () => {
    const endpoints: Array<{ id: string; methods: ReadonlyArray<RouteMethod>; path: string }> = [];
    HttpApi.reflect(EnvironmentHttpApi, {
      onGroup: () => {},
      onEndpoint: ({ group, endpoint }) => {
        endpoints.push({
          id: `${group.identifier}.${endpoint.identifier}`,
          methods: ENDPOINT_HEAD_TOO(endpoint.method),
          path: endpoint.path,
        });
      },
    });
    const typedEntries = ROUTE_ENTRIES.filter(
      (entry) => entry.registration === "environmentHttpApi",
    ).map((entry) => ({ id: entry.id, methods: entry.methods, path: entry.path }));
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
    expect(typedEntries.toSorted(byId)).toEqual(endpoints.toSorted(byId));
  });
});

// ---------------------------------------------------------------------------
// Recording router (§9.4 test 3): what the route layers really add.

type RouterCall = { readonly method: string; readonly path: string };

/** Builds a route layer against a router that records what it adds. */
const recordRouterCalls = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  Effect.gen(function* () {
    const calls: Array<RouterCall> = [];
    const real = yield* HttpRouter.make;
    const recording = HttpRouter.HttpRouter.of({
      ...real,
      add: (method, path, handler, options) => {
        calls.push({ method, path });
        return real.add(method, path, handler, options);
      },
      addAll: (routes) => {
        for (const route of routes) calls.push({ method: route.method, path: route.path });
        return real.addAll(routes);
      },
    });
    // Request-time requirements stay unbuilt: only registration runs here.
    yield* HttpRouter.toHttpEffect(
      layer.pipe(Layer.provide(Layer.succeed(HttpRouter.HttpRouter, recording))),
    ).pipe(Effect.asVoid);
    return calls;
  }).pipe(Effect.scoped);

describe("route registry against the router", () => {
  effectIt.effect("lists exactly the routes each raw and library layer adds", () =>
    Effect.gen(function* () {
      const recorded: Record<string, ReadonlyArray<RouterCall>> = {
        otlpTraces: yield* recordRouterCalls(ServerHttp.layerOtlpTracesProxyRoute),
        assets: yield* recordRouterCalls(ServerHttp.layerAssetRoute),
        attachmentUpload: yield* recordRouterCalls(ServerHttp.layerAttachmentUploadRoute),
        attachmentUploadStatus: yield* recordRouterCalls(
          ServerHttp.layerAttachmentUploadStatusRoute,
        ),
        debugLog: yield* recordRouterCalls(DebugLogHttp.layer),
        deviceHub: yield* recordRouterCalls(DeviceHubProxy.layer),
        apiKeyTicket: yield* recordRouterCalls(ApiKeyHttp.layer),
        mcpCommandRelay: yield* recordRouterCalls(CommandRelay.layerRoute),
        localActivity: yield* recordRouterCalls(WorkingThreadsHttp.layer),
        // The library registers every method itself; this catches a new one.
        mcpTransport: yield* recordRouterCalls(
          registerMcpHttp({
            name: "registry test",
            version: "0",
            path: MCP_HTTP_PATH,
            protocols: [McpProtocol.v2025_06_18],
            allowSessionTermination: true,
          }),
        ),
        previewStream: yield* recordRouterCalls(
          ServerBrowserStream.routeLayer.pipe(
            Layer.provide(Layer.mock(ServerBrowser.ServerBrowser)({})),
          ),
        ),
      };
      const byRoute = (a: RouterCall, b: RouterCall) =>
        `${a.method} ${a.path}`.localeCompare(`${b.method} ${b.path}`);
      const expected: Record<string, ReadonlyArray<RouterCall>> = {};
      for (const id of Object.keys(recorded).filter((key) => key !== "previewStream")) {
        expected[id] = [...routesOf(id as RouteRegistrationId)].toSorted(byRoute);
      }
      expected.previewStream = [
        ...routesOf("previewStreamGet"),
        ...routesOf("previewStreamUpload"),
      ].toSorted(byRoute);
      expect(
        Object.fromEntries(
          Object.entries(recorded).map(([id, calls]) => [id, calls.toSorted(byRoute)]),
        ),
      ).toEqual(expected);
    }).pipe(Effect.provide(NodeHttpServer.layerHttpServices)),
  );

  it("uses the same path constants as the route files", () => {
    const routes = (id: RouteRegistrationId) => routesOf(id).map((route) => route.path);
    expect(routes("assets")).toEqual([`${ASSET_ROUTE_PREFIX}/*`]);
    expect(routes("attachmentUpload")).toEqual([`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/*`]);
    expect(routes("debugLog")).toEqual([`${DEBUG_LOG_ROUTE_PREFIX}/*`]);
    expect(routes("deviceHub")).toEqual([`${DEVICE_HUB_ROUTE_PREFIX}/*`]);
    expect(routes("mcpTransport").every((path) => path === MCP_HTTP_PATH)).toBe(true);
    expect(routes("mcpCommandRelay")).toEqual([`${CommandRelay.RELAY_PATH}/:address`]);
    const hooks = ROUTE_ENTRIES.filter((entry) => entry.access === "hook");
    expect(hooks.every((entry) => entry.path.startsWith(`${WEBHOOK_ROUTE_PREFIX}/`))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The router decides: a main-listener assembly with every registration's real
// patterns, the real wildcard dispatch, the real CORS and Outside agents
// middleware, and the route guard in observe mode. Handlers are stubs that
// answer with their registration id.

const MAIN_ENTRIES = [...ROUTE_ENTRIES, ...RESPONDER_ENTRIES];

/** A concrete path an entry's pattern matches. */
const samplePath = (entry: RouteEntry) =>
  entry.path === "/*"
    ? "/settings/general"
    : entry.path.replace(/:\w+/g, "p1").replace(/\/\*$/, "/x/y");

const stub = (registration: string) => HttpServerResponse.text(registration);

const mainRouteStubs = () => {
  const layers = [
    ...Object.values(ROUTE_REGISTRATIONS).flatMap((registration) =>
      registration.listener === "main" && "routes" in registration
        ? registration.routes.map((route) =>
            registerRoute(
              registration.id,
              route.method,
              route.path as HttpRouter.PathInput,
              stub(registration.id),
            ),
          )
        : [],
    ),
    registerRoutes(
      "environmentHttpApi",
      ROUTE_ENTRIES.filter((entry) => entry.registration === "environmentHttpApi").flatMap(
        (entry) =>
          entry.methods
            .filter((method) => method !== "HEAD")
            .map((method) =>
              HttpRouter.route(
                method as "GET",
                entry.path as HttpRouter.PathInput,
                stub("environmentHttpApi"),
              ),
            ),
      ),
    ),
  ];
  return Layer.mergeAll(...(layers as [Layer.Layer<never>]));
};

const harnessServices = (outsideAgentsOn: () => boolean) =>
  Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "route-guard-harness-" }),
    Layer.mock(OutsideAgents.OutsideAgents)({ enabled: Effect.sync(outsideAgentsOn) }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

/** Builds a web handler for `app` behind the guard, collecting decisions. */
const observed = <E, R, A2 = never, E2 = never>(
  app: Layer.Layer<never, E, R>,
  services?: Layer.Layer<A2, E2, never>,
  gate: Omit<RouteGateSettings, "onDecision"> = { mode: "observe" },
) => {
  const decisions: Array<RouteDecision> = [];
  const web = HttpRouter.toWebHandler(
    app.pipe(
      Layer.provide(layerRouteGuard),
      Layer.provide(Layer.succeed(RouteGate, { ...gate, onDecision: (d) => decisions.push(d) })),
      Layer.provideMerge(services ?? Layer.empty),
    ) as unknown as Layer.Layer<never>,
    { disableLogger: true, routerConfig: { maxParamLength: ROUTER_MAX_PARAM_LENGTH } },
  );
  const send = async (method: string, target: string, headers: Record<string, string> = {}) => {
    decisions.length = 0;
    const response = await web.handler(
      new Request(`http://127.0.0.1${target}`, { method, headers }),
    );
    const body = method === "HEAD" ? "" : await response.text();
    return { status: response.status, body, decisions: [...decisions] };
  };
  return { send, dispose: web.dispose };
};

const mainHarness = () => {
  let on = true;
  const harness = observed(
    Layer.mergeAll(
      mainRouteStubs(),
      ServerHttp.layerBrowserApiCors,
      McpOAuthHttp.layerOutsideAgentsGate,
    ),
    harnessServices(() => on),
  );
  return {
    ...harness,
    setOutsideAgents: (value: boolean) => {
      on = value;
    },
    /** The one decision for a request, as `entry` or a problem. */
    entryOf: async (method: string, target: string, headers: Record<string, string> = {}) => {
      const { decisions } = await harness.send(method, target, headers);
      if (decisions.length !== 1) return `decisions: ${decisions.length}`;
      const [decision] = decisions;
      return decision!.problem ?? decision!.entryId;
    },
  };
};

const UPGRADE = { upgrade: "websocket" };

describe("route guard on the router's own dispatch", () => {
  it("names each registry entry for its sample request, and the router agrees", async () => {
    const harness = mainHarness();
    try {
      const wrong: Array<string> = [];
      for (const entry of MAIN_ENTRIES) {
        if (
          entry.id === "outsideAgents.off" ||
          entry.id === "link.token" ||
          entry.id === "router.notFound"
        )
          continue;
        const target =
          entry.id === "web.reservedFallback" ? "/api/unknown-route" : samplePath(entry);
        for (const method of entry.methods) {
          const headers = entry.upgrade === "required" ? UPGRADE : {};
          const { decisions } = await harness.send(method, target, headers);
          const decision = decisions[0];
          const label = `${entry.id} ${method} ${target}`;
          if (decisions.length !== 1 || decision!.entryId !== entry.id || decision!.problem) {
            wrong.push(`${label}: ${JSON.stringify(decisions.map((d) => [d.entryId, d.problem]))}`);
          } else if (decision!.kind === "route" && decision!.registration !== entry.registration) {
            wrong.push(`${label}: registration ${decision!.registration}`);
          }
        }
      }
      expect(wrong).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  it("classifies at least one request per class served on the main listener today", async () => {
    const harness = mainHarness();
    try {
      const sample: Record<string, readonly [string, string]> = {
        descriptor: ["GET", "/.well-known/t3/environment"],
        static: ["GET", "/settings/general"],
        "relay-signed": ["POST", "/api/t3-connect/health"],
        bootstrap: ["POST", "/oauth/token"],
        session: ["GET", "/api/orchestration/shell"],
        hook: ["POST", "/api/hooks/h1/t1"],
        agent: ["POST", "/oauth/mcp/decision"],
        mcp: ["POST", "/mcp"],
        ticket: ["POST", "/mcp/api-key"],
        debug: ["POST", "/api/debug-log/s1/t1"],
        "local-activity": ["GET", "/api/local/activity"],
        unrouted: ["POST", "/nowhere"],
      };
      const classified: Record<string, string> = {};
      for (const [access, [method, target]] of Object.entries(sample)) {
        const entryId = await harness.entryOf(method, target);
        classified[access] =
          MAIN_ENTRIES.find((entry) => entry.id === entryId)?.access ?? `${entryId}`;
      }
      expect(classified).toEqual(Object.fromEntries(Object.keys(sample).map((key) => [key, key])));
      // Reserved: E0c's control listener has no main-listener route.
      const served = new Set(MAIN_ENTRIES.map((entry) => entry.access));
      expect(ROUTE_ACCESS_CLASSES.filter((access) => !served.has(access))).toEqual(["control"]);
      // E5's socket, through the router: an upgrade to /api/e2e/ws is its entry.
      const socket = (await harness.send("GET", "/api/e2e/ws", UPGRADE)).decisions[0]!;
      const socketEntry = MAIN_ENTRIES.find((entry) => entry.id === socket.entryId);
      expect([socket.entryId, socketEntry?.access, socketEntry?.inner]).toEqual([
        "e2e.socket",
        "e2e-socket",
        "denied",
      ]);
    } finally {
      await harness.dispose();
    }
  });

  it("puts the three relay-signed routes, and only those, in relay-signed (§9.6)", () => {
    expect(
      ROUTE_ENTRIES.filter((entry) => entry.access === "relay-signed").map((entry) => entry.path),
    ).toEqual([
      "/api/t3-connect/health",
      "/api/connect/mint-credential",
      "/api/t3-connect/mint-credential",
    ]);
  });

  it("splits device-hub and preview sub-routes by the handlers' own dispatch (S4)", async () => {
    const harness = mainHarness();
    const hub = DEVICE_HUB_ROUTE_PREFIX;
    try {
      const at = async (method: string, target: string, upgrade = false) => {
        const { decisions } = await harness.send(method, target, upgrade ? UPGRADE : {});
        const decision = decisions[0]!;
        const entry = MAIN_ENTRIES.find((candidate) => candidate.id === decision.entryId);
        if (entry === undefined) return decision.entryId;
        return [
          entry.transport,
          entry.channelTarget ?? "-",
          (entry.bind ?? []).join(","),
          entry.operate === true,
          decision.bound ?? {},
        ];
      };
      expect({
        previewSocket: await at("GET", "/api/preview-stream/ws?threadId=t&tabId=b", true),
        previewDownload: await at("GET", "/api/preview-stream/download?threadId=t"),
        previewUpload: await at("POST", "/api/preview-stream/upload?threadId=t"),
        previewOther: await at("GET", "/api/preview-stream/other"),
        previewSocketWithoutUpgrade: await at("GET", "/api/preview-stream/ws"),
        previewUploadGet: await at("GET", "/api/preview-stream/upload"),
        simAvcc: await at("GET", `${hub}/vendor/serve-sim/helper/UDID-1/stream.avcc?hostId=h2`),
        simMjpeg: await at("GET", `${hub}/vendor/serve-sim/helper/UDID-1/stream.mjpeg`),
        simPanel: await at("GET", `${hub}/vendor/serve-sim/helper/UDID-1/panel/3/stream.avcc`),
        simInput: await at("GET", `${hub}/vendor/serve-sim/helper/ws?device=UDID-1`, true),
        emuSocket: await at(
          "GET",
          `${hub}/vendor/serve-emu/ws?device=emulator-5554&hostId=h3`,
          true,
        ),
        eventLog: await at("GET", `${hub}/vendor/serve-sim/api/event-log/events?device=UDID-1`),
        devices: await at("GET", `${hub}/api/devices`),
        screenshot: await at("POST", `${hub}/vendor/serve-sim/api/screenshot`),
        fold: await at("POST", `${hub}/vendor/serve-emu/api/fold?device=e`),
        hubExec: await at("POST", `${hub}/vendor/serve-sim/api/exec`),
        hubReadOnlyPost: await at("POST", `${hub}/api/devices`),
      }).toEqual({
        previewSocket: [
          "channel",
          "preview",
          "threadId,tabId",
          true,
          { threadId: "t", tabId: "b" },
        ],
        previewDownload: ["session", "-", "", false, {}],
        previewUpload: ["session", "-", "", false, {}],
        previewOther: null,
        previewSocketWithoutUpgrade: null,
        previewUploadGet: null,
        simAvcc: ["channel", "device", "hostId,udid", false, { hostId: "h2", udid: "UDID-1" }],
        simMjpeg: [
          "channel",
          "device",
          "hostId,udid",
          false,
          { hostId: undefined, udid: "UDID-1" },
        ],
        simPanel: [
          "channel",
          "device",
          "hostId,udid",
          false,
          { hostId: undefined, udid: "UDID-1" },
        ],
        simInput: [
          "channel",
          "device",
          "hostId,device",
          true,
          { hostId: undefined, device: "UDID-1" },
        ],
        emuSocket: [
          "channel",
          "device",
          "hostId,device",
          true,
          { hostId: "h3", device: "emulator-5554" },
        ],
        eventLog: [
          "channel",
          "device",
          "hostId,device",
          false,
          { hostId: undefined, device: "UDID-1" },
        ],
        devices: ["session", "-", "", false, { hostId: undefined, device: undefined }],
        screenshot: ["session", "-", "", false, { hostId: undefined, device: undefined }],
        fold: ["session", "-", "", true, { hostId: undefined, device: "e" }],
        hubExec: null,
        hubReadOnlyPost: null,
      });
    } finally {
      await harness.dispose();
    }
  });

  it("names route-less answers: CORS preflight, Outside agents off, the router's 404", async () => {
    const harness = mainHarness();
    try {
      const preflight = await harness.send("OPTIONS", "/api/auth/session", {
        origin: "https://browser.example",
        "access-control-request-method": "POST",
      });
      expect([preflight.status, preflight.decisions.map((d) => [d.kind, d.entryId])]).toEqual([
        204,
        [["middleware", "cors.preflight"]],
      ]);
      harness.setOutsideAgents(false);
      const discovery = await harness.send("GET", "/.well-known/oauth-authorization-server");
      expect([discovery.status, discovery.decisions.map((d) => [d.kind, d.entryId])]).toEqual([
        404,
        [["middleware", "outsideAgents.off"]],
      ]);
      harness.setOutsideAgents(true);
      const missing = await harness.send("DELETE", "/nowhere");
      expect([missing.status, missing.decisions.map((d) => [d.kind, d.entryId])]).toEqual([
        404,
        [["not-found", "router.notFound"]],
      ]);
    } finally {
      await harness.dispose();
    }
  });

  it.each([
    {
      registeredPath: "/api/orchestration/shell",
      requestedPath: "/%61pi/orchestration/shell",
    },
    {
      registeredPath: "/.well-known/oauth-authorization-server",
      requestedPath: "/.well-know%6e/oauth-authorization-server",
    },
    { registeredPath: "/mcp", requestedPath: "/m%63p" },
  ])(
    "does not classify a non-static dispatch as static ($registeredPath)",
    async ({ registeredPath, requestedPath }) => {
      const harness = mainHarness();
      try {
        const { body, decisions } = await harness.send("GET", requestedPath);
        const entry = MAIN_ENTRIES.find((candidate) => candidate.id === decisions[0]?.entryId);
        expect(body).not.toBe("staticAndDev");
        expect(entry?.path).toBe(registeredPath);
        expect(entry?.access).not.toBe("static");
        // Require mode refuses all three before routing anyway.
        expect(structuralRefusalStatus("GET", requestedPath)).toBe(400);
      } finally {
        await harness.dispose();
      }
    },
  );

  it("binds a device channel to the selected host as well as the device serial", () => {
    const entries = ROUTE_ENTRIES.filter((entry) => entry.channelTarget === "device");
    expect(entries).toHaveLength(7);
    for (const entry of entries) {
      expect(entry.bind, entry.id).toContain("hostId");
    }
  });

  it("distinguishes a different entry under the same wildcard registration", async () => {
    const harness = mainHarness();
    try {
      expect([
        await harness.entryOf("GET", "/connect-agent"),
        await harness.entryOf("GET", "/settings/general"),
      ]).toEqual(["web.connectAgent", "web.static"]);
    } finally {
      await harness.dispose();
    }
  });

  it("keeps the descriptor to fields that carry no secret (§9.6 descriptor)", () => {
    // A new field fails here so someone decides whether the relay may read it.
    expect(Object.keys(ExecutionEnvironmentDescriptor.fields).toSorted()).toEqual([
      "capabilities",
      "environmentId",
      "label",
      "orchestrationProtocolVersion",
      "platform",
      "serverVersion",
    ]);
    const capabilities = ExecutionEnvironmentDescriptor.fields.capabilities;
    expect(Object.keys(capabilities.fields).length).toBeGreaterThan(0);
  });
});

describe("structural refusals before routing (A-E0a.3, §9.4 test 5)", () => {
  it("answers 400 for non-canonical targets whatever they would reach", () => {
    const forms = [
      "/api//x",
      "/api/%2e/x",
      "/api/a;b",
      "//api/auth/session",
      "/api/auth;x/session",
      "/api/%2e%2e/ws",
      "/api/..%2foauth/token",
      "/api/%2F",
      "/api\\auth\\session",
      "/api/../oauth/token",
      "/api/./auth/session",
      "http://relay.example/api/auth/session",
      "/api/auth/session#x",
      "/api/a b",
      "*",
      "/api/auth/session/",
      "/%61pi/orchestration/shell",
      "/api/orchestration/threads/%E0%A4%A",
    ];
    expect(forms.map((target) => [target, structuralRefusalStatus("GET", target)])).toEqual(
      forms.map((target) => [target, 400]),
    );
    expect(
      [
        "/api/auth/session",
        "/API/AUTH/SESSION",
        "/api/orchestration/threads/thread%3Aone",
        "/api/pull-requests/diff?ref=team%2Ffork&file=a%2eb",
      ].map((target) => structuralRefusalStatus("GET", target)),
    ).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe("route guard review regressions", () => {
  it.each([
    {
      name: "Unicode case folding in a literal namespace",
      target: "/.well-%E2%84%AAnown/oauth-authorization-server",
      dispatched: "environmentHttpApi",
      entry: "mcpOAuth.authorizationServer",
    },
    {
      name: "Unicode case folding that expands an interior parameter",
      target: "/api/hooks/%C4%B0/test",
      dispatched: "staticAndDev",
      entry: "web.reservedFallback",
    },
  ])("uses the actual dispatch for $name", async ({ target, dispatched, entry }) => {
    const harness = mainHarness();
    try {
      const { body, decisions } = await harness.send("GET", target);
      expect(body).toBe(dispatched);
      expect(decisions.map((decision) => [decision.registration, decision.entryId])).toEqual([
        [dispatched, entry],
      ]);
    } finally {
      await harness.dispose();
    }
  });

  it("gives policy the path parameter value the handler receives", async () => {
    const target = "/api/orchestration/threads/MiXeD%3Atest%252e?x=a?b%23c";
    const harness = observed(
      registerRoutes("environmentHttpApi", [
        HttpRouter.route(
          "GET",
          "/api/orchestration/threads/:threadId",
          Effect.map(HttpRouter.params, (params) => HttpServerResponse.text(params.threadId ?? "")),
        ),
      ]),
    );
    try {
      const { body, decisions } = await harness.send("GET", target);
      expect(body).toBe("MiXeD:test%2e");
      expect(decisions.map((decision) => [decision.entryId, decision.params.threadId])).toEqual([
        ["orchestration.threadSnapshot", body],
      ]);
    } finally {
      await harness.dispose();
    }
  });

  it("reports the route the router chose for HEAD: an explicit HEAD before a GET fallback", async () => {
    const mark = (id: string) => HttpServerResponse.empty({ headers: { "x-route-entry": id } });
    const harness = observed(
      registerRoutes("environmentHttpApi", [
        HttpRouter.route("HEAD", "/review/:name", mark("explicit-head")),
        HttpRouter.route("GET", "/review/example", mark("get-fallback")),
        HttpRouter.route("GET", "/api/auth/session", mark("auth.session")),
      ]),
    );
    try {
      const routed = (await harness.send("HEAD", "/review/example")).decisions[0]!;
      expect([routed.route, routed.headFallback, routed.problem]).toEqual([
        { method: "HEAD", path: "/review/:name" },
        false,
        "undeclared-route",
      ]);
      const fallback = (await harness.send("HEAD", "/api/auth/session")).decisions[0]!;
      expect([fallback.entryId, fallback.route, fallback.headFallback]).toEqual([
        "auth.session",
        { method: "GET", path: "/api/auth/session" },
        true,
      ]);
    } finally {
      await harness.dispose();
    }
  });

  it("names the bare debug prefix OPTIONS answer as the preflight that gives it", async () => {
    const harness = mainHarness();
    try {
      const response = await harness.send("OPTIONS", DEBUG_LOG_ROUTE_PREFIX, {
        origin: "https://browser.example",
      });
      expect(response.status).toBe(204);
      expect(response.body).toBe("");
      expect(response.decisions.map((decision) => decision.entryId)).toEqual(["cors.preflight"]);
      const subtree = await harness.send("OPTIONS", `${DEBUG_LOG_ROUTE_PREFIX}/s/t`, {
        origin: "https://browser.example",
      });
      expect([subtree.body, subtree.decisions.map((decision) => decision.entryId)]).toEqual([
        "debugLog",
        ["debugLog.capture"],
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // Review 2 expected web.static here. The page label now reads the path as the
  // router does (routedPath), which is stricter: this name only ever served a
  // file in a fixture; the bundle has no file whose name decodes to
  // `connect-agent;...`, so for it the server serves the app shell.
  it("labels the approval page by the router's reading of the path", async () => {
    const target = "/connect-agent%3Bfixture.html";
    expect(ServerHttp.staticEntry(target)).toBe("web.connectAgent");
    const harness = mainHarness();
    try {
      expect(await harness.entryOf("GET", target)).toBe("web.connectAgent");
    } finally {
      await harness.dispose();
    }
  });

  effectIt.effect("names the packaged static fallback for unknown reserved routes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "route-review-static-" });
      yield* fs.writeFileString(`${staticDir}/index.html`, "fixture bundle");
      yield* fs.writeFileString(`${staticDir}/connect-agent%3Bfixture.html`, "fixture static file");
      const config = yield* ServerConfig.ServerConfig;
      const harness = observed(
        Layer.merge(
          registerRoutes("environmentHttpApi", [
            HttpRouter.route("GET", "/api/orchestration/threads/:threadId", stub("thread")),
          ]),
          ServerHttp.layerStaticAndDevRoute,
        ),
        ServerConfig.layer({ ...config, staticDir, devUrl: undefined }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      );
      yield* Effect.addFinalizer(() => Effect.promise(harness.dispose));

      const encoded = yield* Effect.promise(() =>
        harness.send("GET", "/connect-agent%3Bfixture.html"),
      );
      expect([encoded.status, encoded.body, encoded.decisions[0]?.entryId]).toEqual([
        200,
        "fixture static file",
        "web.connectAgent",
      ]);
      // What the server does today for the review's shapes: the app shell, which the
      // client router turns into the approval page (it decodes and ignores case).
      for (const target of ["/connect-agent", "//connect-agent", "/%63onnect-agent"]) {
        const response = yield* Effect.promise(() => harness.send("GET", target));
        expect([target, response.status, response.body, response.decisions[0]?.entryId]).toEqual([
          target,
          200,
          "fixture bundle",
          "web.connectAgent",
        ]);
      }
      for (const target of [
        "/api/unknown",
        "//api/unknown",
        `/api/orchestration/threads/${"x".repeat(ROUTER_MAX_PARAM_LENGTH + 1)}`,
      ]) {
        const response = yield* Effect.promise(() => harness.send("GET", target));
        expect([response.status, response.body]).toEqual([200, "fixture bundle"]);
        const entryId = response.decisions.map((decision) => decision.entryId);
        expect(entryId).toEqual(["web.reservedFallback"]);
        // Require mode refuses this class (404).
        expect(RESPONDER_ENTRIES.find((entry) => entry.id === entryId[0])?.access).toBe("unrouted");
      }
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "route-review-config-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it("takes the device branch, host and serial from the proxy's own dispatch", async () => {
    const pickedHosts: Array<string | undefined> = [];
    const harness = observed(
      DeviceHubProxy.layer,
      Layer.mergeAll(
        Layer.mock(DeviceService)({
          currentReadiness: (host) =>
            Effect.sync(() => {
              pickedHosts.push(host);
              return null;
            }),
        }),
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "t3",
          legacyCookieName: undefined,
          awaitInvalidation: () => Effect.never,
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: () =>
            Effect.succeed({
              sessionId: AuthSessionId.make("route-review"),
              subject: "test",
              method: "bearer-access-token",
              scopes: [AuthOrchestrationReadScope],
            }),
        }),
        FetchHttpClient.layer,
      ),
    );
    try {
      const udid = "x".repeat(ROUTER_MAX_PARAM_LENGTH + 1);
      const target = `${DEVICE_HUB_ROUTE_PREFIX}/vendor/serve-sim/helper/${udid}/stream.avcc?hostId=fixture`;
      const response = await harness.send("GET", target);
      expect(response.status).toBe(503);
      expect(pickedHosts).toEqual(["fixture"]);
      expect(
        response.decisions.map((decision) => [decision.entryId, decision.bound, decision.problem]),
      ).toEqual([["deviceHub.simStreamAvcc", { hostId: "fixture", udid }, undefined]]);
      const refused = await harness.send(
        "POST",
        `${DEVICE_HUB_ROUTE_PREFIX}/vendor/serve-sim/api/exec`,
      );
      expect([refused.status, refused.decisions.map((decision) => decision.entryId)]).toEqual([
        404,
        [null],
      ]);
    } finally {
      await harness.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// The three wildcard handlers now branch on a dispatch function. These compare
// each against the conditions it replaced, over every path, method and
// upgrade shape the handler distinguishes.

const LEGACY_ALLOWED_PATHS: ReadonlyArray<RegExp> = [
  /^\/api\/devices$/,
  /^\/vendor\/serve-sim\/api\/screenshot$/,
  /^\/vendor\/serve-sim\/api\/event-log(\/events)?$/,
  /^\/vendor\/serve-sim\/helper\/[^/]+\/(stream\.mjpeg|stream\.avcc|config|health|ax|foreground)$/,
  /^\/vendor\/serve-sim\/helper\/[^/]+\/panel\/(1|3)\/stream\.avcc$/,
  /^\/vendor\/serve-sim\/appstate$/,
  /^\/vendor\/serve-emu\/api\/(devices|screenshot|stream-mode|stream-settings|accessibility|fold)$/,
  /^\/vendor\/serve-emu\/health$/,
];
const LEGACY_MUTABLE_PATHS: ReadonlyArray<RegExp> = [
  /^\/vendor\/serve-sim\/api\/screenshot$/,
  /^\/vendor\/serve-emu\/api\/(screenshot|stream-mode|stream-settings)$/,
  /^\/vendor\/serve-emu\/api\/fold$/,
];
const LEGACY_ALLOWED_WS_PATHS: ReadonlyArray<RegExp> = [
  /^\/api\/devices\/ws$/,
  /^\/vendor\/serve-sim\/helper\/ws$/,
  /^\/vendor\/serve-emu\/ws$/,
];

const legacyDeviceHub = (method: string, url: URL, upgrade: boolean) => {
  const hubPath = url.pathname.slice(DEVICE_HUB_ROUTE_PREFIX.length) || "/";
  if (!(upgrade ? LEGACY_ALLOWED_WS_PATHS : LEGACY_ALLOWED_PATHS).some((p) => p.test(hubPath))) {
    return { branch: "not-found" };
  }
  const readOnly = method === "GET" || method === "HEAD";
  if (!upgrade && !readOnly && !LEGACY_MUTABLE_PATHS.some((p) => p.test(hubPath))) {
    return { branch: "method-not-allowed" };
  }
  return {
    branch: "forward",
    hubPath,
    readOnly,
    hostId: url.searchParams.get("hostId") ?? undefined,
  };
};

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

describe("wildcard handler dispatch is the dispatch it replaced", () => {
  it("device hub: same branch, hub path, read-only flag and host for every shape", () => {
    const hubPaths = [
      ...new Set([
        ...ROUTE_ENTRIES.filter((entry) => entry.registration === "deviceHub").map((entry) =>
          entry.path.slice(DEVICE_HUB_ROUTE_PREFIX.length).replace(/:\w+/g, "U-1"),
        ),
        "",
        "/",
        "/api/devices/",
        "/API/devices",
        "/vendor/serve-sim/api",
        "/vendor/serve-sim/api/exec",
        "/vendor/serve-sim/helper/ws/config",
        "/vendor/serve-sim/helper/U-1/panel/2/stream.avcc",
        "/vendor/serve-sim/helper/U-1/extra/stream.avcc",
        "/vendor/serve-sim/helper//stream.avcc",
        "/vendor/serve-sim/helper/U%2F1/stream.avcc",
        "/vendor/serve-emu/api/webrtc",
        "/vendor/serve-emu/ws/x",
        "/dashboard",
      ]),
    ];
    const queries = [
      "",
      "?hostId=h1",
      "?hostId=a&hostId=b",
      "?hostId=",
      "?device=d&wsTicket=t",
      "?device=a&device=b",
    ];
    const differences: Array<string> = [];
    for (const hubPath of hubPaths) {
      for (const query of queries) {
        const url = new URL(`http://127.0.0.1${DEVICE_HUB_ROUTE_PREFIX}${hubPath}${query}`);
        for (const method of METHODS) {
          for (const upgrade of [false, true]) {
            const before = legacyDeviceHub(method, url, upgrade);
            // Deliberate changes from legacy:
            // - a second `device` is refused where it was forwarded
            // - percent-encoded / unsafe udid path segments (e.g. `U%2F1`) are refused as not-found
            const legacy = hubPath.includes("%")
              ? { branch: "not-found" }
              : before.branch === "forward" && url.searchParams.getAll("device").length > 1
                ? { branch: "bad-request" }
                : before;
            const {
              entry: _entry,
              serial: _serial,
              ...current
            } = {
              serial: undefined,
              ...DeviceHubProxy.dispatchDeviceHub(method, url, upgrade),
            };
            if (JSON.stringify(current) !== JSON.stringify(legacy)) {
              differences.push(`${method} ${url.pathname}${query} upgrade=${upgrade}`);
            }
          }
        }
      }
    }
    expect(differences).toEqual([]);
    expect(hubPaths.length * queries.length * METHODS.length * 2).toBeGreaterThan(1000);
  });

  it("device hub: every forwarded branch names an entry of the hub registration", () => {
    const ids = new Set(entriesForRegistration("deviceHub").map((entry) => entry.id));
    for (const entry of entriesForRegistration("deviceHub")) {
      const url = new URL(`http://127.0.0.1${samplePath(entry)}`);
      for (const method of entry.methods) {
        const dispatch = DeviceHubProxy.dispatchDeviceHub(
          method,
          url,
          entry.upgrade === "required",
        );
        expect(dispatch.entry, `${entry.id} ${method}`).toBe(entry.id);
      }
    }
    expect(ids.size).toBe(23);
  });

  it("preview stream: same branch and socket parameters for every shape", () => {
    const legacy = (method: string, upgradeHeader: string | undefined, url: URL) => {
      if (url.pathname === "/api/preview-stream/download") return { branch: "download" };
      if (url.pathname === "/api/preview-stream/upload") {
        return { branch: method === "POST" ? "upload" : "method-not-allowed" };
      }
      if (
        url.pathname !== "/api/preview-stream/ws" ||
        upgradeHeader?.toLowerCase() !== "websocket"
      ) {
        return { branch: "not-found" };
      }
      return {
        branch: "socket",
        threadId: url.searchParams.get("threadId") ?? "",
        tabId: url.searchParams.get("tabId") ?? "",
      };
    };
    const paths = ["download", "upload", "ws", "other", "ws/", "Download", "", "download/x"];
    const queries = ["", "?threadId=t&tabId=b", "?threadId=t", "?tabId=a&tabId=b"];
    const differences: Array<string> = [];
    for (const path of paths) {
      for (const query of queries) {
        const url = new URL(`http://127.0.0.1/api/preview-stream/${path}${query}`);
        for (const method of METHODS) {
          for (const upgradeHeader of [undefined, "websocket", "WebSocket", "h2c"]) {
            const headers = upgradeHeader === undefined ? {} : { upgrade: upgradeHeader };
            const { entry: _entry, ...current } = ServerBrowserStream.dispatchPreviewStream(
              { method, headers } as never,
              url,
            );
            if (JSON.stringify(current) !== JSON.stringify(legacy(method, upgradeHeader, url))) {
              differences.push(`${method} ${url.pathname}${query} ${upgradeHeader}`);
            }
          }
        }
      }
    }
    expect(differences).toEqual([]);
  });

  it("static: same dev 404, dev redirect and file branches for every shape", () => {
    const devUrl = new URL("http://127.0.0.1:5733");
    // The two conditions the handler tested before, in its order.
    const legacy = (url: URL, dev: URL | undefined) =>
      dev && isDevProxiedPath(url.pathname)
        ? "dev-proxied"
        : dev && isLoopbackHostname(url.hostname)
          ? "dev-redirect"
          : "file";
    const differences: Array<string> = [];
    for (const host of ["127.0.0.1", "localhost", "[::1]", "box.tailnet.example"]) {
      for (const path of [
        "/",
        "/settings",
        "/connect-agent",
        "/@vite/client",
        "/src/main.tsx",
        "/node_modules/x",
        "/api/unknown",
      ]) {
        for (const dev of [undefined, devUrl]) {
          const url = new URL(`http://${host}${path}`);
          const current = ServerHttp.dispatchStaticAndDev(url, dev).branch;
          if (current !== legacy(url, dev)) differences.push(`${dev ? "dev" : "packaged"} ${url}`);
        }
      }
    }
    expect(differences).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Listeners the guard does not run on

describe("other listeners' routes", () => {
  it("lists the private MCP stream and model routes separately from public listeners", () => {
    const routes = OTHER_LISTENER_ENTRIES.filter(
      (entry) => entry.registration === "toolGateListener",
    );
    expect(routes.map(({ id, path, methods, inner }) => ({ id, path, methods, inner }))).toEqual([
      {
        id: "toolGate.stream",
        path: TOOL_GATE_ROUTES.stream.path,
        methods: [TOOL_GATE_ROUTES.stream.method],
        inner: "denied",
      },
      { id: "toolGate.model", ...TOOL_GATE_ROUTES.model, inner: "denied" },
    ]);
    expect(MAIN_ENTRIES.some((entry) => entry.registration === "toolGateListener")).toBe(false);
  });
  it("lists every control route the control handler names, and only those", () => {
    const source = NodeFS.readFileSync(
      NodePath.join(SERVER_SRC, "control/ControlRoutes.ts"),
      "utf8",
    );
    const controlEntries = OTHER_LISTENER_ENTRIES.filter(
      (entry) => entry.registration === "controlListener",
    );
    const missing = controlEntries
      .filter((entry) => {
        const literal = `"${entry.path}"`;
        const regex = `/^${entry.path.replace(/\//g, "\\/").replace(/:\w+/g, "[^/]+")}$/`;
        return !source.includes(literal) && !source.includes(regex);
      })
      .map((entry) => entry.id);
    expect(missing).toEqual([]);
    // The other way: every path literal and route pattern in the handler has an entry.
    const sample = (entry: RouteEntry) => entry.path.replace(/:\w+/g, "abc1");
    const literals = [...source.matchAll(/url === "(\/[^"]*)"/g)].map((match) => match[1]!);
    const patterns = [...source.matchAll(/\/(\^\\\/[^\n]*?\$)\//g)].map(
      (match) => new RegExp(match[1]!),
    );
    expect(literals.length + patterns.length).toBeGreaterThan(10);
    const unlisted = [
      ...literals.filter((path) => !controlEntries.some((entry) => entry.path === path)),
      ...patterns
        .filter((pattern) => !controlEntries.some((entry) => pattern.test(sample(entry))))
        .map(String),
    ];
    expect(unlisted).toEqual([]);
  });

  it("gives every entry an id unique across listeners", () => {
    const ids = [...MAIN_ENTRIES, ...OTHER_LISTENER_ENTRIES].map((entry) => entry.id);
    expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([]);
  });
});

describe("routes-2 independent review 1 regressions", () => {
  it("populates every declared entry.bind key on decision.bound or decision.params", async () => {
    const harness = mainHarness();
    try {
      const missing: Array<string> = [];
      for (const entry of ROUTE_ENTRIES) {
        if (!entry.bind || entry.bind.length === 0) continue;
        const target = `${samplePath(entry)}?hostId=h1&device=d1&threadId=t1&tabId=b1`;
        const { decisions } = await harness.send(
          entry.methods[0]!,
          target,
          entry.upgrade === "required" ? UPGRADE : {},
        );
        const decision = decisions[0];
        expect(decision?.entryId, entry.id).toBe(entry.id);
        for (const key of entry.bind) {
          const value = decision?.bound?.[key] ?? decision?.params[key];
          if (typeof value !== "string" || value.length === 0) {
            missing.push(`${entry.id}: missing ${key}`);
          }
        }
      }
      expect(missing).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // The reviewer asked for "forward only the bound value or refuse". Refused:
  // every client builds the query from one device id (deviceHubApi.ts,
  // deviceFold.ts, client-runtime screenshot.ts and stream.ts), so no real
  // request changes, and the hub never sees a value the grant did not check.
  it("refuses a duplicated device query parameter before anything reaches the hub", async () => {
    const forwardedUrls: Array<string> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        forwardedUrls.push(request.url);
        return HttpClientResponse.fromWeb(request, new Response("ok"));
      }),
    );
    const harness = observed(
      DeviceHubProxy.layer,
      Layer.mergeAll(
        Layer.succeed(DeviceService, {
          currentReadiness: () =>
            Effect.succeed({
              hostId: LOCAL_DEVICE_HOST_ID,
              hub: { origin: "http://hub.test", token: Redacted.make("hub-token") },
            }),
        } as DeviceService["Service"]),
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "t3",
          legacyCookieName: undefined,
          awaitInvalidation: () => Effect.never,
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: () =>
            Effect.succeed({
              sessionId: AuthSessionId.make("route-review"),
              subject: "test",
              method: "bearer-access-token",
              scopes: [AuthOrchestrationReadScope],
            }),
        }),
        Layer.succeed(HttpClient.HttpClient, client),
      ),
    );
    try {
      const response = await harness.send(
        "GET",
        `${DEVICE_HUB_ROUTE_PREFIX}/vendor/serve-sim/api/event-log/events?device=allowed-udid&device=other-udid`,
      );
      expect([response.status, response.decisions.map((decision) => decision.entryId)]).toEqual([
        400,
        [null],
      ]);
      expect(forwardedUrls).toEqual([]);
      const single = await harness.send(
        "GET",
        `${DEVICE_HUB_ROUTE_PREFIX}/vendor/serve-sim/api/event-log/events?device=allowed-udid`,
      );
      expect(single.status).toBe(200);
      expect(single.decisions[0]?.bound?.device).toBe("allowed-udid");
      expect(new URL(forwardedUrls[0]!).searchParams.getAll("device")).toEqual(["allowed-udid"]);
    } finally {
      await harness.dispose();
    }
  });

  it("classifies repeated-slash reserved paths and encoded or repeated-slash connect-agent paths outside web.static", async () => {
    const harness = mainHarness();
    try {
      expect({
        doubleSlashApi: await harness.entryOf("GET", "//api/unknown"),
        doubleSlashConnectAgent: await harness.entryOf("GET", "//connect-agent"),
        encodedConnectAgent: await harness.entryOf("GET", "/%63onnect-agent"),
      }).toEqual({
        doubleSlashApi: "web.reservedFallback",
        doubleSlashConnectAgent: "web.connectAgent",
        encodedConnectAgent: "web.connectAgent",
      });
    } finally {
      await harness.dispose();
    }
  });

  it("flags a second router instance adding a route with a dynamic method", () => {
    const source = [
      'import { HttpRouter } from "effect/http";',
      "const r = yield* HttpRouter.make;",
      'const method = "GET" as const;',
      'yield* r.add(method, "/sneaky", handler);',
    ].join("\n");
    expect(scanSource("fixture.ts", source)).not.toHaveLength(0);
  });

  // Through guardRoutes, the form server.ts assembles with: it seals the router
  // once the route layers are built (layerRouteGuard alone has no end of assembly).
  effectIt.effect("does not serve a route added lazily after router assembly completed", () =>
    Effect.gen(function* () {
      const installs: Array<RouteInstall> = [];
      let registerLate: (() => Effect.Effect<void>) | undefined;
      const app = yield* HttpRouter.toHttpEffect(
        useRouter((router) =>
          Effect.sync(() => {
            registerLate = () => router.add("GET", "/lazy", HttpServerResponse.text("late"));
          }),
        ).pipe(
          guardRoutes,
          Layer.provide(
            Layer.succeed(RouteGate, {
              mode: "observe",
              onInstall: (install) => installs.push(install),
            }),
          ),
        ),
      );
      // At assembly time (where routeAssembly.test.ts checks), nothing was installed.
      expect(installs).toEqual([]);
      yield* registerLate!();
      const response = yield* app.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(new Request("http://127.0.0.1/lazy")),
        ),
        Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 404 }))),
      );
      expect(response.status).toBe(404);
      expect(installs.map((install) => install.problem)).toEqual(["late-install"]);
    }).pipe(Effect.scoped),
  );
});

describe("routes-2 independent review 2 regressions", () => {
  effectIt.effect(
    "refuses and reports late-install for global middleware added after guardRoutes seals",
    () =>
      Effect.gen(function* () {
        const installs: Array<RouteInstall> = [];
        let registerLate: (() => Effect.Effect<void>) | undefined;
        let installsAtSeal = 0;
        const app = yield* HttpRouter.toHttpEffect(
          Layer.merge(
            registerRoute(
              "localActivity",
              "GET",
              "/api/local/activity",
              HttpServerResponse.text("ok"),
            ),
            routeMiddleware(
              "commandReadiness",
              useRouter((router) =>
                Effect.sync(() => {
                  registerLate = () =>
                    router.addGlobalMiddleware((inner) =>
                      Effect.flatMap(Effect.succeed(true), (hijack) =>
                        hijack
                          ? Effect.succeed(HttpServerResponse.text("hijacked", { status: 418 }))
                          : inner,
                      ),
                    );
                }),
              ),
            ),
          ).pipe(
            guardRoutes,
            // Runs after guardRoutes has sealed the router, before toHttpEffect calls asHttpEffect().
            Layer.tap(() =>
              Effect.suspend(() => {
                installsAtSeal = installs.length;
                return registerLate!();
              }),
            ),
            Layer.provide(
              Layer.succeed(RouteGate, {
                mode: "observe",
                onInstall: (install) => installs.push(install),
              }),
            ),
          ),
        );
        const added = installs.slice(installsAtSeal);
        const response = yield* app.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request("http://127.0.0.1/api/local/activity")),
          ),
          Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 500 }))),
        );
        expect(response.status).toBe(200);
        expect(added.map((install) => [install.kind, install.problem])).toEqual([
          ["middleware", "late-install"],
        ]);
      }).pipe(Effect.scoped),
  );
});

describe("route guard require-mode enforcement", () => {
  effectIt.effect(
    "denies a route whose policy requires an encrypted connection before its handler on plaintext, and accepts it through the encrypted inner route",
    () =>
      Effect.gen(function* () {
        let handlerCalls = 0;
        const decisions: Array<RouteDecision> = [];
        let enforced = true;
        const app = yield* HttpRouter.toHttpEffect(
          registerRoutes("environmentHttpApi", [
            HttpRouter.route(
              "GET",
              "/api/orchestration/shell",
              Effect.sync(() => {
                handlerCalls += 1;
                return HttpServerResponse.text("shell-data");
              }),
            ),
          ]).pipe(
            guardRoutes,
            Layer.provide(
              Layer.succeed(RouteGate, {
                mode: "require",
                isEnforced: () => enforced,
                policyFor: (entry) =>
                  entry.id === "orchestration.shellSnapshot"
                    ? "require-encrypted"
                    : plaintextRequirePolicy(entry),
                onDecision: (decision) => decisions.push(decision),
              }),
            ),
          ),
        );
        const request = HttpServerRequest.fromWeb(
          new Request("http://127.0.0.1/api/orchestration/shell", { method: "GET" }),
        );

        // Require ON on plaintext: refused with 404 before handler executes.
        const plainRefused = yield* app.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        );
        expect(plainRefused.status).toBe(404);
        expect(handlerCalls).toBe(0);
        expect(decisions.at(-1)?.entryId).toBe("orchestration.shellSnapshot");
        expect(decisions.at(-1)?.refused).toBe(404);

        // Require ON through the encrypted inner route: accepted and handler runs.
        const encryptedAccepted = yield* app.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          Effect.provideService(InnerRouteExpectation, {
            entryId: "orchestration.shellSnapshot",
          }),
        );
        expect(encryptedAccepted.status).toBe(200);
        expect(handlerCalls).toBe(1);
        expect(decisions.at(-1)?.refused).toBeUndefined();

        // Inner request expecting a different entry is still denied before the handler.
        const mismatchedInner = yield* app.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          Effect.provideService(InnerRouteExpectation, {
            entryId: "projects.snapshot",
          }),
        );
        expect(mismatchedInner.status).toBe(404);
        expect(handlerCalls).toBe(1);

        // Require OFF on plaintext: behavior stays identical to today, handler runs.
        enforced = false;
        const plainAllowed = yield* app.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        );
        expect(plainAllowed.status).toBe(200);
        expect(handlerCalls).toBe(2);
      }).pipe(Effect.scoped),
  );

  it("preserves every route across the table when require is OFF, and enforces only the require-denied routes and fail-closed checks when require is ON", async () => {
    let requireOn = false;
    let outsideAgentsOn = true;
    const handlerCalls = new Map<string, number>();
    const countedStub = (registration: string) =>
      Effect.sync(() => {
        handlerCalls.set(registration, (handlerCalls.get(registration) ?? 0) + 1);
        return HttpServerResponse.text(registration);
      });
    const countedMainStubs = Layer.mergeAll(
      ...([
        ...Object.values(ROUTE_REGISTRATIONS).flatMap((registration) =>
          registration.listener === "main" && "routes" in registration
            ? registration.routes.map((route) =>
                registerRoute(
                  registration.id,
                  route.method,
                  route.path as HttpRouter.PathInput,
                  countedStub(registration.id),
                ),
              )
            : [],
        ),
        registerRoutes(
          "environmentHttpApi",
          ROUTE_ENTRIES.filter((entry) => entry.registration === "environmentHttpApi").flatMap(
            (entry) =>
              entry.methods
                .filter((method) => method !== "HEAD")
                .map((method) =>
                  HttpRouter.route(
                    method as "GET",
                    entry.path as HttpRouter.PathInput,
                    countedStub("environmentHttpApi"),
                  ),
                ),
          ),
        ),
      ] as [Layer.Layer<never>]),
    );
    const app = Layer.mergeAll(
      countedMainStubs,
      ServerHttp.layerBrowserApiCors,
      McpOAuthHttp.layerOutsideAgentsGate,
    );
    const observeHarness = observed(
      app,
      harnessServices(() => outsideAgentsOn),
      {
        mode: "observe",
      },
    );
    const requireHarness = observed(
      app,
      harnessServices(() => outsideAgentsOn),
      {
        mode: "require",
        isEnforced: () => requireOn,
      },
    );
    const DENIED_ON_PLAINTEXT = new Set([
      "debugLog.capture",
      "local.activity",
      "web.reservedFallback",
    ]);
    try {
      // 1. Require OFF: every single entry in the route table behaves identically to observe mode.
      const diffsWhenOff: Array<string> = [];
      for (const entry of MAIN_ENTRIES) {
        if (
          entry.id === "outsideAgents.off" ||
          entry.id === "link.token" ||
          entry.id === "router.notFound"
        )
          continue;
        const target =
          entry.id === "web.reservedFallback" ? "/api/unknown-route" : samplePath(entry);
        for (const method of entry.methods) {
          const headers = entry.upgrade === "required" ? UPGRADE : {};
          const expected = await observeHarness.send(method, target, headers);
          const actual = await requireHarness.send(method, target, headers);
          if (actual.status !== expected.status || actual.body !== expected.body) {
            diffsWhenOff.push(
              `${entry.id} ${method} ${target}: expected ${expected.status}/${expected.body}, got ${actual.status}/${actual.body}`,
            );
          }
        }
      }
      expect(diffsWhenOff).toEqual([]);

      // 2. Flip require ON live: only the declared require-denied entries are blocked before their handlers.
      requireOn = true;
      const changedWhenOn: Array<string> = [];
      const unexpectedWhenOn: Array<string> = [];
      for (const entry of MAIN_ENTRIES) {
        if (
          entry.id === "outsideAgents.off" ||
          entry.id === "link.token" ||
          entry.id === "router.notFound"
        )
          continue;
        const target =
          entry.id === "web.reservedFallback" ? "/api/unknown-route" : samplePath(entry);
        for (const method of entry.methods) {
          const headers = entry.upgrade === "required" ? UPGRADE : {};
          const before = handlerCalls.get(entry.registration) ?? 0;
          const actual = await requireHarness.send(method, target, headers);
          const called = (handlerCalls.get(entry.registration) ?? 0) - before;
          if (DENIED_ON_PLAINTEXT.has(entry.id)) {
            if (actual.status !== 404 || called !== 0) {
              unexpectedWhenOn.push(
                `expected ${entry.id} ${method} denied (404, 0 calls), got ${actual.status} (${called} calls)`,
              );
            } else if (!changedWhenOn.includes(entry.id)) {
              changedWhenOn.push(entry.id);
            }
          } else if (entry.id === "cors.preflight") {
            if (actual.status !== 204) {
              unexpectedWhenOn.push(`cors.preflight got ${actual.status}`);
            }
          } else if (actual.status !== 200 || called !== 1) {
            unexpectedWhenOn.push(
              `expected ${entry.id} ${method} allowed (200, 1 call), got ${actual.status} (${called} calls)`,
            );
          }
        }
      }
      expect(unexpectedWhenOn).toEqual([]);
      expect(changedWhenOn.toSorted()).toEqual([...DENIED_ON_PLAINTEXT].toSorted());

      // 3. Fail-closed checks under require ON: non-canonical targets (400), upgrade mismatches (404), unknown sub-routes (404).
      const beforeFailClosed = handlerCalls.get("environmentHttpApi") ?? 0;
      const nonCanonical = await requireHarness.send("GET", "/%61pi/orchestration/shell");
      expect(nonCanonical.status).toBe(400);
      const plainToUpgrade = await requireHarness.send("GET", "/api/e2e/ws");
      expect(plainToUpgrade.status).toBe(404);
      const upgradeToPlain = await requireHarness.send("GET", "/api/orchestration/shell", UPGRADE);
      expect(upgradeToPlain.status).toBe(404);
      const unknownHubSubroute = await requireHarness.send(
        "POST",
        `${DEVICE_HUB_ROUTE_PREFIX}/vendor/serve-sim/api/exec`,
      );
      expect(unknownHubSubroute.status).toBe(404);
      expect(handlerCalls.get("environmentHttpApi") ?? 0).toBe(beforeFailClosed);

      // 4. Flip require OFF live: previously denied routes immediately work again.
      requireOn = false;
      expect((await requireHarness.send("GET", "/api/local/activity")).status).toBe(200);
      expect((await requireHarness.send("POST", "/api/debug-log/s1/t1")).status).toBe(200);
      expect((await requireHarness.send("GET", "/api/unknown-route")).status).toBe(200);
    } finally {
      await observeHarness.dispose();
      await requireHarness.dispose();
    }
  });
});
