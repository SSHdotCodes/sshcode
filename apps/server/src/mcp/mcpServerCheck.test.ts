// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { McpServerTransport } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as CommandRelay from "./CommandRelay.ts";
import * as McpServerCheck from "./mcpServerCheck.ts";

/** Writes its environment down, holds a line open for as long as it lives, and answers in two pages. */
const COMMAND = String.raw`
import * as fs from "node:fs";
import * as net from "node:net";
import * as readline from "node:readline";
const [home, mode = "", port] = process.argv.slice(2);
const channel = port && net.connect(Number(port), "127.0.0.1");
if (channel && mode !== "finishing") channel.unref();
fs.writeFileSync(home + "/seen", JSON.stringify({ token: process.env.SERVER_TOKEN, own: process.env.T3CODE_DEV_AUTH_TOKEN ?? null }));
if (mode === "broken") {
  console.error("no licence for " + process.env.SERVER_TOKEN);
  process.exit(3);
}
if (mode === "trace") {
  console.error("Error [ERR_MODULE_NOT_FOUND]: Cannot find module " + process.env.SERVER_TOKEN
    + "\n    at load (node:internal/modules/esm/loader:123:4)".repeat(12));
  process.exit(1);
}
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: params.protocolVersion, serverInfo: { name: "fake", version: "1" }, capabilities: { tools: {} } } });
  if (mode === "endless" && method === "tools/list") {
    send({ id, result: { tools: [{ name: "more" }], nextCursor: "same" } });
    continue;
  }
  if (method === "tools/list") send({ id, result: params.cursor ? { tools: [{ name: "c" }] } : { tools: [{ name: "a" }, { name: "b" }], nextCursor: "2" } });
}
if (mode === "finishing") channel.write("finishing");
`;

const layer = CommandRelay.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest("/unused", { prefix: "mcp-server-check-" })),
  Layer.provideMerge(NodeServices.layer),
);

const environment = {
  ...process.env,
  SHOP_TOKEN: "shop-secret-value",
  T3CODE_DEV_AUTH_TOKEN: "administrative-token",
};
const check = (transport: McpServerTransport, enabled = true) =>
  McpServerCheck.make.pipe(
    Effect.flatMap((run) => run({ name: "shop", transport, enabled })),
    Effect.provideService(HostProcess.Environment, environment),
  );
const command = (home: string, mode = "", port = 0): McpServerTransport => ({
  type: "stdio",
  command: process.execPath,
  args: [`${home}/server.mjs`, home, mode, ...(port ? [String(port)] : [])],
  env: [{ name: "SERVER_TOKEN", value: "${SHOP_TOKEN}", sensitive: true }],
});

const listen = (server: NodeNet.Server) =>
  Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    }),
    () => Effect.sync(() => server.close()),
  );

it.layer(layer.pipe(Layer.provide(Layer.succeed(HostProcess.Environment, environment))))(
  "mcpServerCheck",
  (it) => {
    it.effect("starts a command as a chat would, counts its tools and stops it", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(path.join(home, "server.mjs"), COMMAND);
        const ended = yield* Deferred.make<void>();
        const line = NodeNet.createServer((socket) => {
          socket.on("error", () => {});
          socket.once("close", () => Deferred.doneUnsafe(ended, Effect.void));
          socket.resume();
        });
        yield* listen(line);
        const { port } = line.address() as NodeNet.AddressInfo;

        expect(yield* check(command(home, "", port))).toEqual({
          works: true,
          text: "Works. 3 tools.",
        });
        yield* Deferred.await(ended);
        const seen = JSON.parse(yield* fs.readFileString(path.join(home, "seen")));
        // Never the credentials the server itself runs with.
        expect(seen).toMatchObject({ token: "shop-secret-value", own: null });

        expect(yield* check(command(home, "broken"))).toEqual({
          works: false,
          text: "It stopped: no licence for …",
        });
        expect(
          yield* check({ type: "stdio", command: "/nowhere/shop-mcp", args: [], env: [] }),
        ).toEqual({
          works: false,
          text: "It could not be started, since /nowhere/shop-mcp was not found.",
        });
        expect(
          yield* check({
            type: "stdio",
            command: process.execPath,
            args: [],
            env: [{ name: "TOKEN", value: "${SHOP_UNSET_7}", sensitive: true }],
          }),
        ).toEqual({
          works: false,
          text: "Not loaded: SHOP_UNSET_7 is not set on this computer.",
        });
      }).pipe(Effect.scoped),
    );

    it.effect("shows the reason above a long stack trace with the configured value hidden", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(path.join(home, "server.mjs"), COMMAND);
        expect(yield* check(command(home, "trace"))).toEqual({
          works: false,
          text: "It stopped: Error [ERR_MODULE_NOT_FOUND]: Cannot find module …",
        });
      }).pipe(Effect.scoped),
    );

    it.effect("does not start a command switched off before the request arrived", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(path.join(home, "server.mjs"), COMMAND);
        const result = yield* check(command(home), false);
        expect(yield* fs.exists(path.join(home, "seen"))).toBe(false);
        expect(result.works).toBeNull();
      }).pipe(Effect.scoped),
    );

    it.effect("keeps a check in progress until its server has finished", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString((yield* Path.Path).join(home, "server.mjs"), COMMAND);
        const finishing = yield* Deferred.make<NodeNet.Socket>();
        const line = NodeNet.createServer((socket) => {
          socket.on("error", () => {});
          socket.once("data", () => Deferred.doneUnsafe(finishing, Effect.succeed(socket)));
        });
        yield* listen(line);
        const { port } = line.address() as NodeNet.AddressInfo;
        const running = yield* check(command(home, "finishing", port)).pipe(Effect.forkChild);
        const socket = yield* Deferred.await(finishing);
        const beforeExit = running.pollUnsafe();
        socket.end();
        expect((yield* Fiber.join(running)).works).toBe(true);
        expect(beforeExit).toBeUndefined();
      }).pipe(Effect.scoped),
    );

    it.effect("never reports a partial count when a command keeps returning another page", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString((yield* Path.Path).join(home, "server.mjs"), COMMAND);
        expect((yield* check(command(home, "endless"))).works).toBe(false);
      }).pipe(Effect.scoped),
    );

    it.effect("ends a web session even when becoming ready or listing tools fails", () =>
      Effect.gen(function* () {
        const ended: string[] = [];
        const server = NodeHttp.createServer((request, response) => {
          request.resume();
          const session = request.url!.slice(1);
          if (request.method === "DELETE") {
            ended.push(String(request.headers["mcp-session-id"]));
            return void response.writeHead(204).end();
          }
          if (!request.headers["mcp-session-id"]) {
            response.setHeader("mcp-session-id", session);
            return void response.end(
              JSON.stringify({
                id: 1,
                result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
              }),
            );
          }
          let body = "";
          request.on("data", (chunk) => (body += chunk));
          request.on("end", () => {
            const { id } = JSON.parse(body);
            if (id === undefined)
              return void response.writeHead(session === "ready" ? 503 : 202).end();
            if (session === "list") return void response.writeHead(500).end();
            if (session === "redirect")
              return void response.writeHead(307, { location: "/elsewhere" }).end();
            if (session === "json" || session === "stream") {
              const stream = session === "stream";
              response.setHeader("content-type", stream ? "text/event-stream" : "application/json");
              if (stream) response.write("data: ");
              response.write(" ".repeat(16 * 1024 * 1024));
              return void response.end(JSON.stringify({ id, result: { tools: [] } }) + "\n\n");
            }
            response.end(
              JSON.stringify({ id, result: session === "invalid" ? {} : { tools: [] } }),
            );
          });
        });
        yield* listen(server);
        yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()));
        const { port } = server.address() as NodeNet.AddressInfo;
        const cases = ["ready", "list", "invalid", "redirect", "json", "stream"];
        for (const name of cases) {
          const result = yield* check({
            type: "http",
            url: `http://127.0.0.1:${port}/${name}`,
            headers: [],
          });
          expect.soft(result.works, name).toBe(false);
        }
        expect(ended).toEqual(cases);
      }).pipe(Effect.scoped),
    );

    it.effect("tells a web server that works from one that wants a sign-in or is gone", () =>
      Effect.gen(function* () {
        const ended: Array<string> = [];
        const server = NodeHttp.createServer((request, response) => {
          if (request.method === "DELETE") {
            ended.push(String(request.headers["mcp-session-id"]));
            return void response.writeHead(204).end();
          }
          let body = "";
          request.on("data", (chunk) => (body += chunk));
          request.on("end", () => {
            const { id, method } = JSON.parse(body) as { id?: number; method: string };
            if (request.url === "/sign-in") return void response.writeHead(401).end();
            if (request.url === "/page")
              return void response.writeHead(200, { "content-type": "text/html" }).end("<html>");
            if (request.url === "/key" && request.headers["x-api-key"] !== "right")
              return void response.writeHead(200, { "content-type": "application/json" }).end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  error: { code: 1, message: `bad key ${request.headers["x-api-key"]}` },
                }),
              );
            if (id === undefined) return void response.writeHead(202).end();
            const result =
              method === "initialize"
                ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } }
                : { tools: [{ name: "one" }] };
            // A stream that says something else first and stays open afterwards.
            response.writeHead(200, {
              "content-type": "text/event-stream",
              "mcp-session-id": "session-1",
            });
            response.write(
              `event: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message" })}\r\n\r\n`,
            );
            response.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
          });
        });
        yield* listen(server);
        yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()));
        const { port } = server.address() as NodeNet.AddressInfo;
        const web = (path: string, headers: Record<string, string> = {}): McpServerTransport => ({
          type: "http",
          url: `http://127.0.0.1:${port}${path}`,
          headers: Object.entries(headers).map(([name, value]) => ({
            name,
            value,
            sensitive: true,
          })),
        });

        expect(yield* check(web("/ok"))).toEqual({ works: true, text: "Works. 1 tool." });
        expect(ended).toEqual(["session-1"]);
        expect(yield* check(web("/sign-in"))).toEqual({
          works: false,
          text: "It asks for a sign-in. Each agent signs in on its own.",
        });
        expect(yield* check(web("/sign-in", { Authorization: "Bearer old" }))).toEqual({
          works: false,
          text: "It refuses the key in its headers (401).",
        });
        expect(yield* check(web("/key", { "x-api-key": "wrong-key-value" }))).toEqual({
          works: false,
          text: "It refused: bad key …",
        });
        expect(yield* check(web("/page"))).toEqual({
          works: false,
          text: "It answered, but not as an MCP server.",
        });
        expect(yield* check(web("/ok", { "x-api-key": "{{SHOP_KEY}}" }))).toMatchObject({
          works: false,
        });
        server.closeAllConnections();
        yield* Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void));
        });
        expect(yield* check(web("/ok"))).toEqual({
          works: false,
          text: "Nothing answers at this address.",
        });
      }).pipe(Effect.scoped),
    );
  },
);
