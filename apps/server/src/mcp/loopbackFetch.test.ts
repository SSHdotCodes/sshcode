// @effect-diagnostics nodeBuiltinImport:off - Talks to a real HTTP server over a real socket.
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";

import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { runAcpMcpStdioBridge } from "./AcpMcpStdioBridge.ts";

const once = (emitter: NodeEvents.EventEmitter, event: string) =>
  new Promise<unknown>((resolve) => emitter.once(event, resolve));

const makeServer = (handler: NodeHttp.RequestListener) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const server = NodeHttp.createServer(handler);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("No port.");
      return { server, endpoint: `http://127.0.0.1:${address.port}/mcp` };
    }),
    ({ server }) =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
      }),
  );

/** Runs the bridge against `endpoint` with Node's `fetch` forbidden. */
const makeBridge = Effect.fnUntraced(function* (endpoint: string) {
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      vi.stubGlobal("fetch", () => {
        throw new Error("The bridge must not load fetch for its own endpoint.");
      }),
    ),
    () => Effect.sync(() => vi.unstubAllGlobals()),
  );
  const input = new NodeStream.PassThrough();
  const output = new NodeEvents.EventEmitter();
  const fiber = yield* runAcpMcpStdioBridge({
    endpoint,
    authorization: "Bearer bridge-test",
    input,
    output: { write: (chunk) => output.emit("line", chunk) },
  }).pipe(Effect.forkChild);
  return {
    fiber,
    input,
    ask: (message: Record<string, unknown>) =>
      Effect.promise(async () => {
        const answer = once(output, "line");
        input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
        return JSON.parse(String(await answer)) as unknown;
      }),
  };
});

describe("loopbackFetch", () => {
  it.live("carries the session, streamed answers and refusals of the own endpoint", () =>
    Effect.gen(function* () {
      const seen: Array<ReadonlyArray<string | undefined>> = [];
      const closed: Array<Promise<unknown>> = [];
      const { endpoint } = yield* makeServer((request, response) => {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
          const { id, method } = JSON.parse(body) as { id: number; method: string };
          const session = request.headers["mcp-session-id"];
          seen.push([method, request.headers.authorization, session?.toString()]);
          if (method === "refused") {
            response.writeHead(404).end("gone");
            return;
          }
          response.writeHead(200, {
            "content-type": "text/event-stream",
            "Mcp-Session-Id": "session-1",
          });
          response.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result: "é" })}\n\n`);
          // Left open: an answer must arrive while the server still holds the stream.
          closed.push(once(response, "close"));
        });
      });
      const bridge = yield* makeBridge(endpoint);

      expect(yield* bridge.ask({ id: 1, method: "tools/list" })).toMatchObject({ result: "é" });
      expect(yield* bridge.ask({ id: 2, method: "tools/call" })).toMatchObject({ id: 2 });
      expect(yield* bridge.ask({ id: 3, method: "refused" })).toMatchObject({
        id: 3,
        error: { message: "T3 Code MCP endpoint responded with HTTP 404." },
      });
      expect(seen).toEqual([
        ["tools/list", "Bearer bridge-test", undefined],
        ["tools/call", "Bearer bridge-test", "session-1"],
        ["refused", "Bearer bridge-test", "session-1"],
      ]);

      // Each answer releases its own socket while the bridge can still take calls.
      expect(yield* Effect.promise(() => Promise.all(closed))).toHaveLength(2);
      yield* Fiber.interrupt(bridge.fiber);
    }).pipe(Effect.scoped),
  );

  it.live("answers with an error when the endpoint cannot be reached", () =>
    Effect.gen(function* () {
      const { endpoint, server } = yield* makeServer(() => {});
      yield* Effect.promise(() => new Promise((resolve) => server.close(resolve)));
      const bridge = yield* makeBridge(endpoint);
      expect(yield* bridge.ask({ id: 1, method: "tools/list" })).toMatchObject({
        id: 1,
        error: { message: expect.stringContaining("ECONNREFUSED") },
      });
      expect(yield* bridge.ask({ id: 2, method: "tools/call" })).toMatchObject({
        id: 2,
        error: { message: "Could not connect to the MCP server." },
      });
    }).pipe(Effect.scoped),
  );
});
