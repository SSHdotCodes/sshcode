// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - verifies local TCP/TLS proxy and half-open blackholing.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { deviceRoute, freePort, latencyProxy } from "./route.ts";

const echoServer = Effect.acquireRelease(
  Effect.gen(function* () {
    const port = yield* freePort();
    const server = NodeHttp.createServer((request, response) =>
      response.end(`${request.headers["x-forwarded-proto"]} ${request.headers.host}`),
    );
    server.on("upgrade", (request, socket: NodeNet.Socket) => {
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Seen-Proto: ${request.headers["x-forwarded-proto"]}\r\n\r\n`,
      );
      socket.pipe(socket);
    });
    yield* Effect.callback<void>((resume) => {
      server.listen(port, "127.0.0.1", () => resume(Effect.void));
    });
    return { server, port };
  }),
  ({ server }) =>
    Effect.sync(() => {
      server.closeAllConnections();
      server.close();
    }),
);

const scratch = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-route-test-"))),
  (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
);

const httpsGet = (port: number, agent: NodeHttps.Agent) =>
  Effect.promise(
    () =>
      new Promise<string>((resolve, reject) => {
        NodeHttps.get({ host: "127.0.0.1", port, path: "/", agent }, (response) => {
          let body = "";
          response.on("data", (chunk) => (body += chunk));
          response.on("end", () => resolve(body));
        }).on("error", reject);
      }),
  );

it.effect(
  "serves TLS over the delayed route, adds X-Forwarded-Proto, passes upgrades, and blackholes half-open sockets",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* scratch;
        const upstream = yield* echoServer;
        const caDir = NodePath.join(dir, "ca");
        const route = yield* deviceRoute(upstream.port, {
          latencyMs: 5,
          https: { caDir, certDir: NodePath.join(dir, "leaf"), host: "127.0.0.1" },
        });
        expect(route.scheme).toBe("https");
        expect(NodeFS.statSync(NodePath.join(caDir, "ca-key.pem")).mode & 0o777).toBe(0o600);

        const ca = NodeFS.readFileSync(NodePath.join(caDir, "ca.pem"));
        const agent = new NodeHttps.Agent({ ca, keepAlive: true, maxSockets: 1 });
        yield* Effect.addFinalizer(() => Effect.sync(() => agent.destroy()));
        expect(yield* httpsGet(route.port, agent)).toBe(`https 127.0.0.1:${route.port}`);

        // Open a TLS-upgraded socket, confirm echo, then blackhole it without FIN/RST.
        const socketState = yield* Effect.promise(
          () =>
            new Promise<{ readonly upgraded: string; readonly closedAfterBlackhole: boolean }>(
              (resolve, reject) => {
                let closed = false;
                let received = "";
                let sawPing = false;
                const socket = NodeTls.connect({ host: "127.0.0.1", port: route.port, ca }, () =>
                  socket.write(
                    "GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
                  ),
                );
                socket.on("close", () => {
                  closed = true;
                });
                socket.on("data", (chunk) => {
                  received += chunk;
                  if (!sawPing && received.endsWith("\r\n\r\n")) {
                    socket.write("ping");
                  } else if (!sawPing && received.endsWith("ping")) {
                    sawPing = true;
                    const count = route.blackholeDeviceConnections();
                    expect(count).toBeGreaterThanOrEqual(1);
                    // Writing to a half-open blackholed socket should NOT close it immediately or echo back.
                    socket.write("after-blackhole");
                    setTimeout(() => {
                      const closedAfterBlackhole = closed;
                      socket.destroy();
                      resolve({ upgraded: received, closedAfterBlackhole });
                    }, 80);
                  }
                });
                socket.on("error", reject);
              },
            ),
        );
        expect(socketState.upgraded).toMatch(/^HTTP\/1\.1 101/);
        expect(socketState.upgraded).toContain("X-Seen-Proto: https");
        expect(socketState.upgraded).not.toContain("after-blackhole");
        expect(socketState.closedAfterBlackhole).toBe(false);
      }),
    ),
);

it.effect("preserves FIFO byte order through latencyProxy", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const upstreamPort = yield* freePort();
      const server = NodeNet.createServer((socket) => socket.pipe(socket));
      yield* Effect.acquireRelease(
        Effect.callback<void>((resume) => {
          server.listen(upstreamPort, "127.0.0.1", () => resume(Effect.void));
        }),
        () => Effect.sync(() => server.close()),
      );
      const proxy = yield* latencyProxy(upstreamPort, 10);
      const echoed = yield* Effect.promise(
        () =>
          new Promise<string>((resolve, reject) => {
            const client = NodeNet.connect({ port: proxy.port, host: "127.0.0.1" }, () => {
              client.write("one-");
              client.write("two-");
              client.end("three");
            });
            let out = "";
            client.on("data", (chunk) => (out += chunk.toString("utf8")));
            client.on("end", () => resolve(out));
            client.on("error", reject);
          }),
      );
      expect(echoed).toBe("one-two-three");
    }),
  ),
);
