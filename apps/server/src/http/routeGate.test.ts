// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Scheduler from "effect/Scheduler";
import * as TestClock from "effect/testing/TestClock";
import { HttpRouter, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";
import { it as effectIt } from "@effect/vitest";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { holdEarlyRequests } from "../socketActivation.ts";
import { gateRouteRequests, structuralRefusalStatus, type StructuralInput } from "./routeGate.ts";
import {
  guardRoutes,
  layerRouteGuard,
  registerRoute,
  registerRoutes,
  RouteGate,
  routeMiddleware,
  type RouteDecision,
  type RouteGateSettings,
} from "./routeRegistry.ts";

const OFF: RouteGateSettings = { mode: "off" };

const servers: Array<NodeHttp.Server> = [];

const listen = (server: NodeHttp.Server) => {
  servers.push(server);
  return new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as NodeNet.AddressInfo).port));
  });
};

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

const request = (
  port: number,
  method: string,
  path: string,
  headers?: NodeHttp.OutgoingHttpHeaders,
) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const outgoing = NodeHttp.request(
      { host: "127.0.0.1", port, method, path, headers },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      },
    );
    outgoing.on("error", reject);
    outgoing.end();
  });

/** Sends a WebSocket upgrade and returns the first response line. */
const upgrade = (port: number, path: string) =>
  new Promise<string>((resolve, reject) => {
    const outgoing = NodeHttp.request({
      host: "127.0.0.1",
      port,
      path,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    outgoing.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve(`upgrade ${response.statusCode}`);
    });
    outgoing.on("response", (response) => {
      response.resume();
      resolve(`response ${response.statusCode}`);
    });
    outgoing.on("error", reject);
    outgoing.end();
  });

const structuralLabel = (input: StructuralInput, reason: string | undefined) =>
  `gate ${input.method} ${input.target} nodeUpgrade=${input.nodeUpgrade} ${reason ?? "canonical"}`;

/** Serves `app` the way server.ts assembles the main listener, with `settings` as the gate. */
const serveAssembled = <E, R>(
  server: NodeHttp.Server,
  app: Layer.Layer<never, E, R>,
  settings: RouteGateSettings,
) =>
  Layer.build(
    HttpRouter.serve(app.pipe(Layer.provide(layerRouteGuard)), {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provide(
        NodeHttpServer.layer(() => gateRouteRequests(server, settings), {
          port: 0,
          host: "127.0.0.1",
        }),
      ),
      Layer.provide(Layer.succeed(RouteGate, settings)),
    ),
  ).pipe(Effect.map(() => (server.address() as NodeNet.AddressInfo).port));

describe("off mode is the server as it was", () => {
  it("returns the Node server untouched, with its own emit", () => {
    const server = NodeHttp.createServer();
    const emit = server.emit;
    expect(gateRouteRequests(server, OFF)).toBe(server);
    expect(server.emit).toBe(emit);
    expect(Object.hasOwn(server, "emit")).toBe(false);
  });

  it("preserves emit receivers, return values, listener order and thrown errors", () => {
    const server = gateRouteRequests(NodeHttp.createServer(), OFF);
    const socket = new NodeNet.Socket();
    const incoming = new NodeHttp.IncomingMessage(socket);
    const response = new NodeHttp.ServerResponse(incoming);
    const events: string[] = [];
    const expected = new Error("listener failure");
    function removed() {
      events.push("removed");
    }
    server.on("request", removed);
    server.on("request", function (this: NodeHttp.Server, request, reply) {
      expect(this).toBe(server);
      expect(request).toBe(incoming);
      expect(reply).toBe(response);
      events.push("ordinary");
    });
    server.prependOnceListener("request", () => events.push("prependOnce"));
    server.off("request", removed);
    expect(server.emit("request", incoming, response)).toBe(true);
    expect(server.emit("request", incoming, response)).toBe(true);
    expect(events).toEqual(["prependOnce", "ordinary", "ordinary"]);
    server.removeAllListeners("request");
    expect(server.emit("request", incoming, response)).toBe(false);
    server.once("request", () => {
      throw expected;
    });
    expect(() => server.emit("request", incoming, response)).toThrow(expected);
    expect(server.emit("request", incoming, response)).toBe(false);
    expect(() => server.emit("error", expected)).toThrow(expected);
    socket.destroy();
  });

  it("replays held request and upgrade arguments unchanged without observing", async () => {
    const decisions: string[] = [];
    const server = holdEarlyRequests(
      gateRouteRequests(NodeHttp.createServer(), OFF, {
        onStructural: (input, reason) => decisions.push(structuralLabel(input, reason)),
      }),
    );
    const socket = new NodeNet.Socket();
    try {
      const incoming = new NodeHttp.IncomingMessage(socket);
      const upgrading = new NodeHttp.IncomingMessage(socket);
      const res = new NodeHttp.ServerResponse(incoming);
      const head = Buffer.from("fixture");
      expect(server.emit("request", incoming, res)).toBe(true);
      expect(server.emit("upgrade", upgrading, socket, head)).toBe(true);
      const seen: string[] = [];
      server.on("request", function (this: NodeHttp.Server, request, response) {
        expect(this).toBe(server);
        expect(request).toBe(incoming);
        expect(response).toBe(res);
        seen.push("request");
      });
      server.on("upgrade", function (this: NodeHttp.Server, request, transport, data) {
        expect(this).toBe(server);
        expect(request).toBe(upgrading);
        expect(transport).toBe(socket);
        expect(data).toBe(head);
        seen.push("upgrade");
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(seen).toEqual(["request", "upgrade"]);
      expect(decisions).toEqual([]);
    } finally {
      socket.destroy();
    }
  });

  it("does not shift when an off-mode route starts at an Effect scheduler yield boundary", async () => {
    let operationsBeforeHandler = 0;
    let invoked = false;
    let padded = Effect.withFiber((fiber) => {
      operationsBeforeHandler = fiber.currentOpCount;
      invoked = true;
      return Effect.succeed(HttpServerResponse.empty());
    });
    const effect = Effect.suspend(() => padded);
    const { handler, dispose } = HttpRouter.toWebHandler(
      Layer.merge(
        HttpRouter.add("GET", "/baseline", effect),
        // As server.ts assembles it: through the route guard, which is off.
        registerRoute("localActivity", "GET", "/wrapped", effect).pipe(
          Layer.provide(layerRouteGuard),
        ),
      ),
      { disableLogger: true },
    );
    try {
      await handler(new Request("http://127.0.0.1/baseline"));
      const budget = Context.get(Context.empty(), Scheduler.MaxOpsBeforeYield);
      const padding = budget - operationsBeforeHandler - 1;
      for (let index = 0; index < padding; index++) {
        const previous = padded;
        padded = Effect.suspend(() => previous);
      }
      const invokesInCurrentTurn = async (pathname: string) => {
        invoked = false;
        const response = handler(new Request(`http://127.0.0.1${pathname}`));
        const synchronous = invoked;
        expect((await response).status).toBe(204);
        return synchronous;
      };
      expect(await invokesInCurrentTurn("/baseline")).toBe(true);
      expect(await invokesInCurrentTurn("/wrapped")).toBe(true);
    } finally {
      await dispose();
    }
  });

  effectIt.effect.each([
    [
      "layerRouteGuard",
      (layer: Layer.Layer<never, never, HttpRouter.HttpRouter>) =>
        layer.pipe(Layer.provide(layerRouteGuard)),
    ],
    // server.ts's form: off, guardRoutes builds `routes` itself on the router it is given.
    ["guardRoutes", guardRoutes],
  ] as const)("installs the handler it was given, on the router itself (%s)", ([, assemble]) =>
    Effect.gen(function* () {
      const middleware: Array<unknown> = [];
      const installed: Array<unknown> = [];
      const routers: Array<unknown> = [];
      const real = yield* HttpRouter.make;
      const recording = HttpRouter.HttpRouter.of({
        ...real,
        add: (method, path, handler, options) => {
          installed.push(handler);
          return real.add(method, path, handler, options);
        },
        addAll: (routes) => {
          // @effect-diagnostics-next-line anyUnknownInErrorContext:off - a recording router sees any route's handler.
          for (const route of routes) installed.push(route.handler);
          return real.addAll(routes);
        },
        addGlobalMiddleware: (fn) => {
          middleware.push(fn);
          return real.addGlobalMiddleware(fn);
        },
      });
      const handler = Effect.succeed(HttpServerResponse.text("raw"));
      const typed = HttpRouter.route("GET", "/typed", Effect.succeed(HttpServerResponse.empty()));
      const app = yield* HttpRouter.toHttpEffect(
        assemble(
          Layer.mergeAll(
            registerRoute("localActivity", "GET", "/api/local/activity", handler),
            registerRoutes("environmentHttpApi", [typed]),
            HttpRouter.use((router) => Effect.sync(() => routers.push(router))),
          ),
        ).pipe(Layer.provide(Layer.succeed(HttpRouter.HttpRouter, recording))),
      );
      expect(Effect.isEffect(app)).toBe(true);
      expect(installed).toHaveLength(2);
      expect(installed[0]).toBe(handler);
      expect(installed[1]).toBe(typed.handler);
      expect(routers).toEqual([recording]);
      // Off adds no middleware of its own (observe adds the router-404 recorder).
      expect(middleware).toEqual([]);
    }).pipe(Effect.scoped),
  );

  effectIt.effect("does not log at the caller's request rate in off mode", () => {
    const messages: Array<unknown> = [];
    const logger = Logger.make(({ message }) => void messages.push(message));
    const server = NodeHttp.createServer();
    const route = Layer.merge(
      registerRoute(
        "localActivity",
        "GET",
        "/api/local/activity",
        HttpServerResponse.text("ready"),
      ),
      // Unregistered: observe mode would report it.
      HttpRouter.add("GET", "/unregistered", HttpServerResponse.text("ready")),
    );
    return Effect.gen(function* () {
      const port = yield* serveAssembled(server, route, OFF);
      const answers = yield* Effect.promise(() =>
        Promise.all([
          request(port, "GET", "/api/local/activity"),
          request(port, "GET", "/%61pi/local/activity"),
          request(port, "GET", "/unregistered"),
          request(port, "GET", "/unregistered"),
        ]),
      );
      expect(answers.map((answer) => answer.body)).toEqual(["ready", "ready", "ready", "ready"]);
      expect(messages).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
  });
});

describe("observe mode on a real Node server", () => {
  const OBSERVE: RouteGateSettings = { mode: "observe" };

  it("checks every request and upgrade before any listener, and changes no answer", async () => {
    const events: Array<string> = [];
    const server = gateRouteRequests(NodeHttp.createServer(), OBSERVE, {
      onStructural: (input, reason) => events.push(structuralLabel(input, reason)),
    });
    server.on(
      "request",
      (incoming: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
        events.push(`route ${incoming.method} ${incoming.url}`);
        response.writeHead(incoming.url === "/api/unknown" ? 404 : 200).end(incoming.url);
      },
    );
    server.on("upgrade", (incoming: NodeHttp.IncomingMessage, socket: NodeNet.Socket) => {
      events.push(`upgrade ${incoming.url}`);
      socket.end(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
      );
    });
    const port = await listen(server);

    const answers = [
      await request(port, "GET", "/api/auth/session"),
      await request(port, "GET", "/api/unknown"),
      await request(port, "GET", "/api//x"),
      await upgrade(port, "/ws"),
    ];

    expect(answers).toEqual([
      { status: 200, body: "/api/auth/session" },
      { status: 404, body: "/api/unknown" },
      { status: 200, body: "/api//x" },
      "upgrade 101",
    ]);
    expect(events).toEqual([
      "gate GET /api/auth/session nodeUpgrade=false canonical",
      "route GET /api/auth/session",
      "gate GET /api/unknown nodeUpgrade=false canonical",
      "route GET /api/unknown",
      "gate GET /api//x nodeUpgrade=false empty segment",
      "route GET /api//x",
      "gate GET /ws nodeUpgrade=true canonical",
      "upgrade /ws",
    ]);
  });

  it("checks a request held before the routes attached only once", async () => {
    const decisions: Array<string> = [];
    const held = Promise.withResolvers<void>();
    const server = holdEarlyRequests(
      gateRouteRequests(NodeHttp.createServer(), OBSERVE, {
        onStructural: (input, reason) => {
          decisions.push(structuralLabel(input, reason));
          held.resolve();
        },
      }),
    );
    const port = await listen(server);
    const pending = request(port, "GET", "/api/projects");
    // Attach the real handlers only after the request is held.
    await held.promise;
    server.on("request", (_incoming: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) =>
      response.end("late"),
    );
    server.on("upgrade", (_incoming: NodeHttp.IncomingMessage, socket: NodeNet.Socket) =>
      socket.destroy(),
    );
    expect(await pending).toEqual({ status: 200, body: "late" });
    expect(decisions).toEqual(["gate GET /api/projects nodeUpgrade=false canonical"]);
  });

  it("refuses only structural forms before routing, and lets OPTIONS * reach CORS", () => {
    expect(
      [
        ["GET", "/api/auth/session"],
        ["GET", "/api//x"],
        ["OPTIONS", "*"],
        ["GET", "*"],
        ["GET", "http://relay.example/api/auth/session"],
      ].map(([method, target]) => structuralRefusalStatus(method!, target!)),
    ).toEqual([undefined, 400, undefined, 400, 400]);
  });

  effectIt.effect(
    "agrees with HTTP dispatch when an Upgrade header does not cause a Node upgrade",
    () =>
      Effect.gen(function* () {
        const decisions: Array<{
          nodeUpgrade: boolean | undefined;
          upgradeHeader: boolean;
          entry: string | null;
        }> = [];
        const server = NodeHttp.createServer();
        const routes = Layer.merge(
          registerRoute(
            "environmentHttpApi",
            "GET",
            "/api/auth/session",
            HttpServerResponse.text("regular response"),
          ),
          registerRoute("rpcWebSocket", "GET", "/ws", HttpServerResponse.text("socket route")),
        );
        const port = yield* serveAssembled(server, routes, {
          mode: "observe",
          onDecision: (decision) =>
            decisions.push({ ...decision.transport, entry: decision.entryId }),
        });
        const result = yield* Effect.promise(() =>
          request(port, "GET", "/api/auth/session", {
            connection: "close",
            upgrade: "websocket",
          }),
        );
        expect(result).toEqual({ status: 200, body: "regular response" });
        yield* Effect.promise(() => upgrade(port, "/ws"));
        expect(decisions).toEqual([
          { nodeUpgrade: false, upgradeHeader: true, entry: "auth.session" },
          { nodeUpgrade: true, upgradeHeader: true, entry: "rpc.webSocket" },
        ]);
      }).pipe(Effect.scoped),
  );

  effectIt.effect(
    "decides after the router picks the route, before its middleware and handler",
    () =>
      Effect.gen(function* () {
        const order: Array<string> = [];
        const routeScoped = HttpRouter.middleware((app) =>
          Effect.suspend(() => {
            order.push("route middleware");
            return app;
          }),
        ).layer;
        const server = NodeHttp.createServer();
        const port = yield* serveAssembled(
          server,
          registerRoute(
            "apiKeyTicket",
            "POST",
            "/mcp/api-key",
            Effect.sync(() => {
              order.push("handler");
              return HttpServerResponse.text("served");
            }),
          ).pipe(Layer.provide(routeScoped)),
          {
            mode: "observe",
            onDecision: (decision) => order.push(`decision ${decision.entryId}`),
          },
        );
        const answer = yield* Effect.promise(() => request(port, "POST", "/mcp/api-key"));
        expect(answer).toEqual({ status: 200, body: "served" });
        expect(order).toEqual(["decision apiKey.ticket", "route middleware", "handler"]);
      }).pipe(Effect.scoped),
  );

  effectIt.effect("reports a route it cannot name at most once a minute", () => {
    const messages: Array<unknown> = [];
    const decisions: Array<RouteDecision> = [];
    const logger = Logger.make(({ message }) => void messages.push(message));
    const server = NodeHttp.createServer();
    return Effect.gen(function* () {
      yield* TestClock.adjust("10 minutes");
      const port = yield* serveAssembled(
        server,
        HttpRouter.add("GET", "/unregistered", HttpServerResponse.text("ready")),
        { mode: "observe", onDecision: (decision) => decisions.push(decision) },
      );
      const answers = yield* Effect.promise(() =>
        Promise.all([
          request(port, "GET", "/unregistered"),
          request(port, "GET", "/unregistered"),
          request(port, "GET", "/unregistered"),
        ]),
      );
      expect(answers.map((answer) => answer.body)).toEqual(["ready", "ready", "ready"]);
      expect(decisions.map((decision) => decision.problem)).toEqual([
        "unregistered",
        "unregistered",
        "unregistered",
      ]);
      expect(messages).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
  });

  effectIt.effect(
    "does not record a middleware answer decision when a pass-through middleware is interrupted before inner",
    () =>
      Effect.gen(function* () {
        const decisions: Array<RouteDecision> = [];
        const interruptingReadiness = routeMiddleware(
          "commandReadiness",
          HttpRouter.middleware((app) => Effect.andThen(Effect.interrupt, app), { global: true }),
        );
        const app = yield* HttpRouter.toHttpEffect(
          registerRoute(
            "localActivity",
            "GET",
            "/api/local/activity",
            HttpServerResponse.text("ok"),
          ).pipe(
            Layer.provide(interruptingReadiness),
            Layer.provide(layerRouteGuard),
            Layer.provide(
              Layer.succeed(RouteGate, {
                mode: "observe",
                onDecision: (decision) => decisions.push(decision),
              }),
            ),
          ),
        );
        const exit = yield* Effect.exit(
          app.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(new Request("http://127.0.0.1/api/local/activity")),
            ),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(decisions).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it("records only one decision when a matched route handler fails with RouteNotFound", async () => {
    const decisions: Array<RouteDecision> = [];
    const { handler, dispose } = HttpRouter.toWebHandler(
      registerRoute(
        "localActivity",
        "GET",
        "/api/local/activity",
        Effect.flatMap(HttpServerRequest.HttpServerRequest, (req) =>
          Effect.fail(
            new HttpServerError.HttpServerError({
              reason: new HttpServerError.RouteNotFound({ request: req }),
            }),
          ),
        ),
      ).pipe(
        Layer.provide(layerRouteGuard),
        Layer.provide(
          Layer.succeed(RouteGate, {
            mode: "observe",
            onDecision: (decision) => decisions.push(decision),
          }),
        ),
      ),
      { disableLogger: true },
    );
    try {
      const response = await handler(new Request("http://127.0.0.1/api/local/activity"));
      expect(response.status).toBe(404);
      expect(decisions.map((decision) => [decision.kind, decision.entryId])).toEqual([
        ["route", "local.activity"],
      ]);
    } finally {
      await dispose();
    }
  });

  it("records a middleware decision when a global middleware fails with an HttpServerRespondable response", async () => {
    const decisions: Array<RouteDecision> = [];
    const failingMiddleware = routeMiddleware(
      "commandReadiness",
      HttpRouter.middleware(
        (app) =>
          Effect.andThen(Effect.fail(HttpServerResponse.text("denied", { status: 403 })), app),
        { global: true },
      ),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(
      registerRoute(
        "localActivity",
        "GET",
        "/api/local/activity",
        HttpServerResponse.text("ok"),
      ).pipe(
        Layer.provide(failingMiddleware),
        Layer.provide(layerRouteGuard),
        Layer.provide(
          Layer.succeed(RouteGate, {
            mode: "observe",
            onDecision: (decision) => decisions.push(decision),
          }),
        ),
      ),
      { disableLogger: true },
    );
    try {
      const response = await handler(new Request("http://127.0.0.1/api/local/activity"));
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("denied");
      expect(
        decisions.map((decision) => [decision.kind, decision.registration, decision.problem]),
      ).toEqual([["middleware", "commandReadiness", "unexpected-answer"]]);
    } finally {
      await dispose();
    }
  });
});
