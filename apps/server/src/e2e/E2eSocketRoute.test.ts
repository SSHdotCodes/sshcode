// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Raw TCP shows the exact bytes the router answers; the parity check reads source.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";

import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as AgentTokenCost from "../provider/AgentTokenCost.ts";
import * as ProviderMaintenanceRunner from "../provider/providerMaintenanceRunner.ts";
import * as ThreadUsageService from "../usage/ThreadUsageService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import "../http.ts";
import { guardRoutes, registerRoute } from "../http/routeRegistry.ts";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import { NoiseIdentity } from "@t3tools/shared/e2e/noise";
import * as Devices from "./E2eDeviceStore.ts";
import * as Enrollment from "./E2eEnrollment.ts";
import * as E2eRequire from "./E2eRequire.ts";
import * as E2eRequireSwitch from "./E2eRequireSwitch.ts";
import * as E2eSocketRoute from "./E2eSocketRoute.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import { HttpServerRequest } from "effect/http";

type SettingsOnly = Layer.Layer<
  never,
  never,
  ServerSettings.ServerSettingsService | HttpRouter.HttpRouter
>;

/** Another route, so the router is not empty. */
const neighbour = HttpRouter.add("GET", "/api/neighbour", HttpServerResponse.text("ok"));

const REQUESTS = {
  plain: "GET /api/e2e/ws HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
  head: "HEAD /api/e2e/ws HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
  upgrade:
    "GET /api/e2e/ws HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
    "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: MDEyMzQ1Njc4OWFiY2RlZg==\r\n" +
    "Sec-WebSocket-Extensions: permessage-deflate\r\n\r\n",
  query:
    "GET /api/e2e/ws?wsTicket=fixture HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
    "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: MDEyMzQ1Njc4OWFiY2RlZg==\r\n\r\n",
} as const;

/** The raw response bytes, with the one header that changes per second normalized. */
const exchange = (port: number, request: string) =>
  Effect.promise(
    () =>
      new Promise<string>((resolve) => {
        const socket = NodeNet.connect(port, "127.0.0.1");
        const chunks: Buffer[] = [];
        const done = () => {
          socket.destroy();
          resolve(
            Buffer.concat(chunks)
              .toString("latin1")
              .replace(/^date: .*$/im, "date: X"),
          );
        };
        const timer = setTimeout(done, 1_000);
        socket.on("data", (chunk) => chunks.push(chunk));
        socket.on("close", () => {
          clearTimeout(timer);
          done();
        });
        socket.on("connect", () => socket.write(request));
      }),
  );

const serve = (
  routes: SettingsOnly,
  settings: Parameters<typeof ServerSettings.layerTest>[0],
  // Request-time services come from the serving context, as in server.ts.
  context: Layer.Layer<never> = Layer.empty,
) =>
  Effect.gen(function* () {
    const services = yield* Layer.build(
      HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provide(ServerSettings.layerTest(settings)),
        Layer.provide(context),
        Layer.provideMerge(
          NodeHttpServer.layer(() => NodeHttp.createServer(), {
            port: 0,
            host: "127.0.0.1",
            websocket: { perMessageDeflate: true },
          }),
        ),
      ),
    );
    const address = Context.get(services, HttpServer.HttpServer).address;
    if (!("port" in address)) return yield* Effect.die("Expected a TCP address.");
    return address.port;
  });

// Off, the layer reads the switch and nothing else: any other service would be missing here.
const offLayer = E2eSocketRoute.layer as unknown as SettingsOnly;

it.live("switched off, /api/e2e/ws answers byte for byte what the router answers without it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const without = yield* serve(neighbour, {});
      const explicitOff = yield* serve(Layer.merge(neighbour, offLayer), { e2eSocket: false });
      for (const request of Object.values(REQUESTS)) {
        const today = yield* exchange(without, request);
        expect(today).toMatch(/^HTTP\/1\.1 404 /);
        expect(yield* exchange(explicitOff, request)).toBe(today);
      }
    }),
  ),
);

// Gate 1 of end-to-end by default: the socket is there without anyone setting anything.
it.live("the upgrade reaches the encrypted socket unless the setting says off", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Stand-ins: the per-session services are used only by an open session.
      const standIns = Layer.mergeAll(
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
        Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
        Layer.mock(PullRequestService.PullRequestService)({}),
        Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
        Layer.mock(ThreadUsageService.ThreadUsageService)({}),
        Layer.mock(AgentTokenCost.AgentTokenCost)({}),
        Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
        Layer.succeed(SqlClient.SqlClient, {} as SqlClient.SqlClient),
        Layer.mock(Devices.E2eDeviceStore)({}),
        Layer.mock(Enrollment.E2eEnrollment)({}),
        Layer.succeed(Environment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("route-test")),
          getDescriptor: Effect.die("unused"),
        }),
      );
      const on = E2eSocketRoute.layer as unknown as SettingsOnly;
      for (const settings of [{}, { e2eSocket: true }]) {
        const port = yield* serve(
          Layer.merge(neighbour, on),
          settings,
          standIns as unknown as Layer.Layer<never>,
        );
        const answer = yield* exchange(port, REQUESTS.upgrade);
        expect(answer, JSON.stringify(settings)).toMatch(/^HTTP\/1\.1 101 /);
        expect(answer.toLowerCase()).not.toContain("sec-websocket-extensions");
      }
    }),
  ),
);

it("copies the /ws RPC composition token for token, except the declared differences (§4.6, §5.4)", () => {
  const read = (file: string) =>
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, file), "utf8");
  /** The RPC server and layer composition: from the protocol to the end of its provide chain. */
  const composition = (source: string, end: string) => {
    // Comments and layout carry no meaning; every other character is compared.
    const flat = source
      .replace(/\/\/[^\n]*/g, "")
      .replace(/\s+/g, "")
      .replace(/,([)}\]])/g, "$1");
    const start = flat.indexOf("const{protocol,httpEffect}=yield*RpcServer");
    const stop = flat.indexOf(end.replace(/\s+/g, ""), start);
    expect(start).toBeGreaterThan(-1);
    expect(stop).toBeGreaterThan(start);
    // The owner guard applies to both profile changes and key management.
    // It is bound once, outside the inner generator, for both RPC layers.
    const guard = flat.lastIndexOf("constdirectOwner=", start);
    expect(guard).toBeGreaterThan(-1);
    const endGuard = flat.indexOf(";", guard);
    expect(endGuard).toBeLessThan(start);
    const handlers = flat.slice(start, stop);
    expect(handlers).toContain("directOwner,serverScope");
    return flat.slice(guard, endGuard + 1) + handlers;
  };
  // Each declared difference, `/ws` form → encrypted form, must apply exactly once.
  const DIFFERENCES: ReadonlyArray<readonly [string, string]> = [
    // §4.6: scopes come from the E2E context; never an owner session; never a local terminal.
    [
      "RpcAuthorization.layer(session.scopes,directOwner)",
      "RpcAuthorization.layer(context.scopes,directOwner)",
    ],
    [
      'OwnerSession.withAuthenticatedSession(session,"plaintext")',
      'OwnerSession.withAuthenticatedSession(session,"e2e")',
    ],
    [
      "TerminalHandoffService.isLocalTerminalClient({provenance:httpRequestProvenance(request),surface:clientOrigin.surface,connectionMethod:clientAnalyticsProps.connectionMethod,subject:session.subject})",
      "false",
    ],
    // Preserve the actual handshake. The synthetic inner headers are empty. Only the
    // encrypted socket lets the owner's approved phone key stand in for the route,
    // bound to the handshake's trust snapshot so invalidation always matches.
    [
      "canManageApiKeys(session,httpRequestProvenance(request))",
      "context.trustedOwnerPhone===false?false:canManageApiKeys(session,httpRequestProvenance(outer),{encrypted:true})",
    ],
    // An encrypted socket's session alone allows large uploads.
    [
      "serverScope,isDirectNetworkRequest(request),yield*Effect.scope)",
      "serverScope,undefined,yield*Effect.scope)",
    ],
    // §5.4: plain JSON; compression and framing live in the record layer.
    ["withChunkedMessages(request,requestUrl.value)", "inner"],
    [
      'ownerRpcSerializationLayerFor(requestUrl.value,request.headers["sec-websocket-extensions"])',
      "layerSharedUpdatesJson",
    ],
  ];
  let ws = composition(read("../ws.ts"), "return yield* Effect.acquireUseRelease");
  for (const [from, to] of DIFFERENCES) {
    expect(ws.split(from).length - 1, from).toBe(1);
    ws = ws.replace(from, to);
  }
  // Both slices end where the composed effect is bound and used.
  const e2e = composition(read("./E2eSocketRoute.ts"), "yield* rpcHttpEffect");
  expect(e2e).toBe(ws);
});

it.effect(
  "layerRouteGate wires E2eRequireSwitch live: plaintext routes work when require is OFF, denied routes are blocked before handlers when ON, and restored when turned OFF",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "e2e-route-gate-" });
      const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {
        baseDirIsExplicit: true,
      });
      yield* ServerConfig.ensureServerDirectories(paths);
      const configLayer = Layer.effect(
        ServerConfig.ServerConfig,
        Effect.map(ServerConfig.ServerConfig, (current) => ({
          ...current,
          ...paths,
          baseDir,
          mode: "web" as const,
        })),
      ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "e2e-route-gate-" })));
      const settingsLayer = ServerSettings.layerTest({});
      const storageLayer = Layer.mergeAll(
        ServerSecretStore.layer,
        SqlitePersistence.layerFromPath(paths.dbPath),
      ).pipe(Layer.provideMerge(configLayer));
      const devicesLayer = Devices.layer.pipe(Layer.provideMerge(storageLayer));
      const requireLayer = E2eRequire.layer.pipe(
        Layer.provideMerge(devicesLayer),
        Layer.provideMerge(settingsLayer),
      );
      const switchLayer = E2eRequireSwitch.layer.pipe(
        Layer.provideMerge(SessionStore.layer.pipe(Layer.provide(Environment.layerIdentity))),
        Layer.provideMerge(PairingGrantStore.layer),
        Layer.provideMerge(requireLayer),
      );

      let activityCalls = 0;
      let debugCalls = 0;
      let staticCalls = 0;
      let descriptorCalls = 0;
      const routes = Layer.mergeAll(
        registerRoute(
          "localActivity",
          "GET",
          "/api/local/activity",
          Effect.sync(() => {
            activityCalls += 1;
            return HttpServerResponse.text("activity");
          }),
        ),
        registerRoute(
          "debugLog",
          "*",
          "/api/debug-log/*",
          Effect.sync(() => {
            debugCalls += 1;
            return HttpServerResponse.text("debug");
          }),
        ),
        registerRoute(
          "staticAndDev",
          "GET",
          "*",
          Effect.sync(() => {
            staticCalls += 1;
            return HttpServerResponse.text("static");
          }),
        ),
        registerRoute(
          "environmentHttpApi",
          "GET",
          "/.well-known/t3/environment",
          Effect.sync(() => {
            descriptorCalls += 1;
            return HttpServerResponse.text("descriptor");
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const app = yield* HttpRouter.toHttpEffect(
          guardRoutes(routes).pipe(Layer.provide(E2eSocketRoute.layerRouteGate)),
        );
        const send = (method: string, target: string) =>
          app.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(new Request(`http://127.0.0.1${target}`, { method })),
            ),
          );
        const toggle = yield* E2eRequireSwitch.E2eRequireSwitch;

        // Require OFF (default): every route reaches its handler as today.
        expect((yield* send("GET", "/api/local/activity")).status).toBe(200);
        expect((yield* send("POST", "/api/debug-log/s1/t1")).status).toBe(200);
        expect((yield* send("GET", "/api/unknown-route")).status).toBe(200);
        expect((yield* send("GET", "/.well-known/t3/environment")).status).toBe(200);
        expect([activityCalls, debugCalls, staticCalls, descriptorCalls]).toEqual([1, 1, 1, 1]);

        // Owner turns require ON (requires at least one verified encrypted device or phone):
        // denied routes are blocked BEFORE their handlers; descriptor stays open.
        const store = yield* Devices.E2eDeviceStore;
        const phoneIdentity = new NoiseIdentity(
          nodeNoisePrimitives,
          nodeNoisePrimitives.randomBytes(32),
        );
        try {
          yield* store.addDevice(
            Uint8Array.from(phoneIdentity.publicKey()),
            { label: "iPhone", kind: "ios", enrolledVia: "qr" },
            { hasLiveGrant: () => false },
          );
        } finally {
          phoneIdentity.close();
        }
        yield* toggle.setRequire(true);
        expect((yield* send("GET", "/api/local/activity")).status).toBe(404);
        expect((yield* send("POST", "/api/debug-log/s1/t1")).status).toBe(404);
        expect((yield* send("GET", "/api/unknown-route")).status).toBe(404);
        expect((yield* send("GET", "/%61pi/local/activity")).status).toBe(400);
        expect((yield* send("GET", "/.well-known/t3/environment")).status).toBe(200);
        expect([activityCalls, debugCalls, staticCalls, descriptorCalls]).toEqual([1, 1, 1, 2]);

        // Owner turns require OFF: plaintext routes immediately work again.
        yield* toggle.setRequire(false);
        expect((yield* send("GET", "/api/local/activity")).status).toBe(200);
        expect((yield* send("POST", "/api/debug-log/s1/t1")).status).toBe(200);
        expect((yield* send("GET", "/api/unknown-route")).status).toBe(200);
        expect([activityCalls, debugCalls, staticCalls, descriptorCalls]).toEqual([2, 2, 2, 2]);
      }).pipe(Effect.provide(switchLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
