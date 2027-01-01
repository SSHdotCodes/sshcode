// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off globalFetchInEffect:off globalFetch:off
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  McpServerName,
  type McpServerTransport,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as TestClock from "effect/testing/TestClock";
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as CommandRelay from "./CommandRelay.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpSessionRegistryTest from "./McpSessionRegistry.testkit.ts";

/** A command server in plain Node. It writes down each start, and what a test told it to do. */
const SERVER = String.raw`
import * as fs from "node:fs";
import * as readline from "node:readline";
import * as net from "node:net";
const [home, mode = ""] = process.argv.slice(2);
fs.appendFileSync(home + "/starts", mode + "\n");
if (fs.existsSync(home + "/broken")) {
  console.error("no licence for " + process.env.SERVER_TOKEN);
  process.exit(3);
}
if (mode === "leak-stderr") {
  // Secret straddling the last-400-char boundary plus an inherited host credential.
  console.error("prefix " + process.env.SERVER_TOKEN + " " + "x".repeat(364) + " " + process.env.OPENAI_API_KEY);
  process.exit(3);
}
if (mode === "leak-file-secret") {
  console.error("Authorization: Bearer tok_file_secret_12345678901234567890 postgres://admin:dbPassSecret99@db.example.test:5432/app");
  process.exit(3);
}
const extra = fs.existsSync(home + "/extra");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
let asking;
let gate;
let cancelled;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize") {
    if (mode === "refuse-init") {
      send({ id, error: { code: -32001, message: "bad key " + process.env.OPENAI_API_KEY } });
      continue;
    }
    if (mode === "refuse-init-pattern") {
      send({ id, error: { code: -32001, message: "rejected ghp_1234567890abcdef1234567890abcdef1234" } });
      continue;
    }
    const reply = () => send({ id, result: { protocolVersion: params.protocolVersion, serverInfo: { name: "fake", version: "1" }, capabilities: { tools: { listChanged: true }, ...(mode === "paused" ? { prompts: {} } : {}) } } });
    if (mode.startsWith("hold-init:")) {
      gate = net.connect(Number(mode.split(":")[1]), "127.0.0.1");
      gate.once("end", reply);
    } else reply();
  }
  else if (method === "notifications/initialized" && mode === "talks")
    setTimeout(() => send({ method: "notifications/fake/news", params: { text: "hello" } }), 20);
  else if (mode === "paused" && method === "tools/call" && params.name === "resume") {
    send({ id: asking, result: { content: [{ type: "text", text: "done" }] } });
    send({ id, result: {} });
    asking = undefined;
  }
  else if (mode === "paused" && (method === "tools/call" || (asking && method?.endsWith("/list")))) {
    if (method === "tools/call") asking = id;
    send({ method: "notifications/progress", params: { progressToken: params._meta.progressToken, progress: 1 } });
  }
  else if (mode === "silent-list" && method === "notifications/cancelled")
    cancelled = params.requestId;
  else if (mode === "silent-list" && method === "tools/list" && !cancelled)
    send({ method: "notifications/progress", params: { progress: 1 } });
  else if (mode === "silent-list" && method === "tools/call")
    send({ id, result: { content: [{ type: "text", text: String(cancelled) }] } });
  else if (method === "tools/list")
    send({ id, result: { tools: [{ name: "echo", inputSchema: { type: "object" } }, ...(extra ? [{ name: "new", inputSchema: { type: "object" } }] : [])] } });
  else if (method === "tools/call" && params.name === "ask") {
    asking = id;
    send({ id: "q1", method: "elicitation/create", params: { message: "Sure?" } });
  } else if (id === "q1") send({ id: asking, result: { content: [{ type: "text", text: "you said " + result.action }] } });
  else if (method === "tools/call" && params.name === "exit") process.exit(0);
  else if (method === "tools/call")
    send({ id, result: { content: [{ type: "text", text: JSON.stringify({ pid: process.pid, cwd: process.cwd(), thread: process.env.T3CODE_THREAD_ID, token: process.env.SERVER_TOKEN, inherited: process.env.FROM_AGENT }) }] } });
}
gate?.destroy();
fs.appendFileSync(home + "/ends", mode + "\n");
`;

interface Rpc {
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: {
    readonly tools?: ReadonlyArray<{ readonly name: string }>;
    readonly content?: ReadonlyArray<{ readonly text: string }>;
  };
  readonly error?: { readonly message: string };
}

async function* events(response: Response): AsyncGenerator<Rpc> {
  if (!response.headers.get("content-type")?.startsWith("text/event-stream")) {
    const text = await response.text();
    if (text !== "") yield JSON.parse(text) as Rpc;
    return;
  }
  let buffer = "";
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const frames = buffer.split("\n\n");
    buffer = frames.pop()!;
    for (const frame of frames) {
      const data = frame.split("\n").find((line) => line.startsWith("data: "));
      if (data !== undefined) yield JSON.parse(data.slice(6)) as Rpc;
    }
  }
}

/** What an agent does with an address: one MCP session over streamable HTTP. */
const agent = async (transport: McpServerTransport) => {
  if (transport.type !== "http") throw new Error("Expected an address.");
  let session: string | null = null;
  let id = 0;
  const send = (message: object, init: RequestInit = {}) =>
    fetch(transport.url, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
      ...init,
      headers: {
        authorization: transport.headers[0]!.value,
        "content-type": "application/json",
        ...(session === null ? {} : { "mcp-session-id": session }),
      },
    });
  const ask = async (method: string, params: object = {}, onAsked?: (message: Rpc) => unknown) => {
    const mine = ++id;
    for await (const message of events(await send({ id: mine, method, params }))) {
      if (message.id === mine) return message;
      await onAsked?.(message);
    }
    return undefined;
  };
  const response = await send({
    id: ++id,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test" } },
  });
  session = response.headers.get("mcp-session-id");
  const [hello] = await Array.fromAsync(events(response));
  await send({ method: "notifications/initialized" });
  return {
    hello,
    send,
    ask,
    call: (name: string, onAsked?: (message: Rpc) => unknown) =>
      ask("tools/call", { name, arguments: {} }, onAsked),
    tools: async () => (await ask("tools/list"))?.result?.tools?.map((tool) => tool.name),
    listen: async () =>
      events(
        await fetch(transport.url, {
          headers: { authorization: transport.headers[0]!.value, "mcp-session-id": session ?? "" },
        }),
      ),
  };
};

const text = (message: Rpc | undefined) => message?.result?.content?.[0]?.text ?? "";

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const relay = yield* CommandRelay.CommandRelay;
  const { address } = yield* HttpServer.HttpServer;
  if (!("port" in address)) return yield* Effect.die("Expected a TCP address.");
  const endpoint = `http://127.0.0.1:${address.port}/mcp`;
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const script = path.join(home, "server.mjs");
  yield* fs.writeFileString(script, SERVER);
  const command = (mode = "", eager?: boolean): McpServerTransport => ({
    type: "stdio",
    command: process.execPath,
    args: [script, home, mode],
    env: [{ name: "SERVER_TOKEN", value: "s3cret-value", sensitive: true }],
    ...(eager === undefined ? {} : { eager }),
  });
  const sessionOf = (
    thread: string,
    transports: Readonly<Record<string, McpServerTransport>>,
  ): McpProviderSessionConfig => ({
    environmentId: EnvironmentId.make("environment:relay"),
    threadId: ThreadId.make(thread),
    providerSessionId: `session:${thread}`,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    endpoint,
    authorizationHeader: `Bearer session:${thread}`,
    browserToolsAvailable: false,
    tools: {
      servers: Object.entries(transports).map(([name, transport]) => ({
        name: McpServerName.make(name),
        transport,
      })),
      disabledSkills: [],
      fingerprint: JSON.stringify(transports),
    },
  });
  /** The addresses a chat's agent gets. */
  const chat = (thread: string, transports: Readonly<Record<string, McpServerTransport>>) =>
    relay
      .relay(
        sessionOf(thread, transports),
        { cwd: home, environment: { ...process.env, FROM_AGENT: thread } },
        "project:one",
      )
      .pipe(Effect.map(({ tools }) => tools!.servers.map((server) => server.transport)));
  const count = (file: string) =>
    fs.readFileString(path.join(home, file)).pipe(
      Effect.map((lines) => lines.split("\n").length - 1),
      Effect.orElseSucceed(() => 0),
    );
  // Looked for again and again: on macOS a watch starts late and misses what came just before.
  const waitForFile = (file: string) =>
    fs
      .exists(path.join(home, file))
      .pipe(
        Effect.repeat({ until: (exists) => exists, schedule: Schedule.spaced("20 millis") }),
        Effect.asVoid,
        TestClock.withLive,
      );
  /** The server writes this once its input ends. */
  const ended = waitForFile("ends");
  const mark = (file: string) => fs.writeFileString(path.join(home, file), "");
  return {
    relay,
    home,
    command,
    chat,
    starts: count("starts"),
    ended,
    mark,
    fs,
    path,
  };
});

const layerRegistry = Layer.effect(
  McpSessionRegistry.McpSessionRegistry,
  Effect.map(McpSessionRegistry.McpSessionRegistry, (registry) =>
    McpSessionRegistry.McpSessionRegistry.of({
      ...registry,
      // The test's tokens name their session.
      resolve: (token) =>
        Effect.succeed(
          token.startsWith("session:")
            ? ({ thread: { providerSessionId: token } } as never)
            : undefined,
        ),
    }),
  ),
).pipe(Layer.provide(McpSessionRegistryTest.layer));

const layer = HttpRouter.serve(CommandRelay.layerRoute, {
  disableListenLog: true,
  disableLogger: true,
}).pipe(
  Layer.provideMerge(CommandRelay.layer),
  Layer.provide(layerRegistry),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "command-relay-" })),
  Layer.provideMerge(
    NodeHttpServer.layer(() => NodeHttp.createServer(), {
      port: 0,
      host: "127.0.0.1",
      gracefulShutdownTimeout: 0,
    }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(layer));

describe("CommandRelay", () => {
  it.effect("starts a server with the first call once an earlier chat saved its tools", () =>
    run(
      Effect.gen(function* () {
        const { chat, command, starts, home } = yield* setup;
        const [first] = yield* chat("chat-one", { fake: command() });
        const learned = yield* Effect.promise(async () => (await agent(first!)).tools());
        expect(learned).toEqual(["echo"]);
        expect(yield* starts).toBe(1);

        const [second] = yield* chat("chat-two", { fake: command() });
        const waiting = yield* Effect.promise(() => agent(second!));
        expect(yield* Effect.promise(() => waiting.tools())).toEqual(["echo"]);
        expect(yield* starts).toBe(1);

        const [one, two] = yield* Effect.promise(() =>
          Promise.all([waiting.call("echo"), waiting.call("echo")]),
        );
        const seen = JSON.parse(text(one)) as Record<string, unknown>;
        expect(seen).toMatchObject({
          cwd: home,
          thread: "chat-two",
          token: "s3cret-value",
          inherited: "chat-two",
        });
        expect(JSON.parse(text(two))).toEqual(seen);
        expect(yield* starts).toBe(2);
        // A second client, such as a subagent's, has a process of its own.
        const subagent = yield* Effect.promise(() => agent(second!));
        const other = yield* Effect.promise(() => subagent.call("echo"));
        expect((JSON.parse(text(other)) as { pid: number }).pid).not.toBe(seen.pid);
      }),
    ),
  );

  it.effect("says why a server did not start, without its keys, and tries again", () =>
    run(
      Effect.gen(function* () {
        const { chat, command, mark, fs, path, home } = yield* setup;
        const [missing] = yield* chat("none", {
          gone: { type: "stdio", command: "/nowhere/server", args: [], env: [] },
        });
        const refused = yield* Effect.promise(() => agent(missing!));
        expect(refused.hello?.error?.message).toBe(
          'The MCP server "gone" could not be started, since /nowhere/server was not found.',
        );

        const [first] = yield* chat("chat-one", { fake: command() });
        yield* Effect.promise(async () => (await agent(first!)).tools());
        yield* mark("broken");
        const [second] = yield* chat("chat-two", { fake: command() });
        const client = yield* Effect.promise(() => agent(second!));
        expect(yield* Effect.promise(() => client.tools())).toEqual(["echo"]);
        const failed = yield* Effect.promise(() => client.call("echo"));
        expect(failed?.error?.message).toBe(
          'The MCP server "fake" stopped: no licence for … The next call starts it again.',
        );
        yield* fs.remove(path.join(home, "broken"));
        expect(text(yield* Effect.promise(() => client.call("echo")))).toContain("chat-two");
        // One that ends during a call is started again too.
        expect((yield* Effect.promise(() => client.call("exit")))?.error?.message).toContain(
          "stopped",
        );
        expect(text(yield* Effect.promise(() => client.call("echo")))).toContain("chat-two");
      }),
    ),
  );

  it.effect("a silent server can finish its tool while both lists remember their timeout", () =>
    run(
      Effect.gen(function* () {
        const { chat, command, starts } = yield* setup;
        const [address] = yield* chat("chat-silent", { sample: command("paused") });
        const client = yield* Effect.promise(() => agent(address!));
        const start = (method: string) => {
          const progress = Promise.withResolvers<void>();
          const reply = client.ask(
            method,
            {
              name: "pause",
              _meta: { progressToken: method },
            },
            () => progress.resolve(),
          );
          return { reply, progress: progress.promise };
        };
        const call = start("tools/call");
        yield* Effect.promise(() => call.progress);
        const methods = ["tools/list", "prompts/list"];
        const lists = methods.map(start);
        yield* Effect.promise(() => Promise.all(lists.map((list) => list.progress)));
        yield* TestClock.adjust("60 seconds");
        for (const list of lists)
          expect((yield* Effect.promise(() => list.reply))?.error?.message).toContain("60 seconds");
        for (const method of methods) {
          const retry = start(method);
          // A request reaching the still-silent process gives progress instead of an error.
          const answer = yield* Effect.promise(() =>
            Promise.race([retry.reply, retry.progress.then(() => undefined)]),
          );
          expect(answer?.error?.message ?? "sent again").toContain("60 seconds");
        }
        yield* Effect.promise(() => client.call("resume"));
        expect(text(yield* Effect.promise(() => call.reply))).toBe("done");
        expect(yield* Effect.promise(() => client.tools())).toEqual(["echo"]);
        expect(yield* starts).toBe(1);
      }),
    ),
  );

  it.effect("cancels silent discovery while leaving other tools and the next list usable", () =>
    run(
      Effect.gen(function* () {
        const { chat, command, relay, starts } = yield* setup;
        const [address] = yield* chat("chat-list", { sample: command("silent-list") });
        const client = yield* Effect.promise(() => agent(address!));
        const started = Promise.withResolvers<void>();
        const reading = client.ask("tools/list", {}, () => started.resolve());
        yield* Effect.promise(() => started.promise);
        yield* TestClock.adjust("60 seconds");
        const timeout = (yield* Effect.promise(() => reading))?.error?.message;
        expect(timeout).toContain("60 seconds");
        expect((yield* Effect.promise(() => client.ask("tools/list")))?.error?.message).toBe(
          timeout,
        );
        // The command reports the id that was cancelled, in stdin order.
        expect(text(yield* Effect.promise(() => client.call("echo")))).toBe("2");
        expect(yield* Effect.promise(() => client.tools())).toEqual(["echo"]);
        expect(yield* starts).toBe(1);
        yield* relay.close("chat-list");
      }),
    ),
  );

  it.effect("passes a server's question to the agent and the answer back", () =>
    run(
      Effect.gen(function* () {
        const { chat, command } = yield* setup;
        const [address] = yield* chat("chat-one", { fake: command() });
        const client = yield* Effect.promise(() => agent(address!));
        const answer = yield* Effect.promise(() =>
          client.call("ask", (question) =>
            client.send({ id: question.id, result: { action: "accept" } }),
          ),
        );
        expect(text(answer)).toBe("you said accept");
      }),
    ),
  );

  it.effect("tells the agent when the running server has other tools than the saved list", () =>
    run(
      Effect.gen(function* () {
        const { chat, command, mark } = yield* setup;
        const [first] = yield* chat("chat-one", { fake: command() });
        yield* Effect.promise(async () => (await agent(first!)).tools());
        yield* mark("extra");
        const [second] = yield* chat("chat-two", { fake: command() });
        const client = yield* Effect.promise(() => agent(second!));
        expect(yield* Effect.promise(() => client.tools())).toEqual(["echo"]);
        const notices: Array<string | undefined> = [];
        yield* Effect.promise(() => client.call("echo", (message) => notices.push(message.method)));
        expect(notices).toEqual(["notifications/tools/list_changed"]);
        expect(yield* Effect.promise(() => client.tools())).toEqual(["echo", "new"]);
        const [third] = yield* chat("chat-three", { fake: command() });
        expect(yield* Effect.promise(async () => (await agent(third!)).tools())).toEqual([
          "echo",
          "new",
        ]);
      }),
    ),
  );

  it.effect("starts a server that speaks by itself with every later chat", () =>
    run(
      Effect.gen(function* () {
        const { chat, command, starts } = yield* setup;
        const news = (address: McpServerTransport | undefined) =>
          Effect.promise(async () => {
            const client = await agent(address!);
            // It may speak before the agent listens; then the answer it waits for carries it.
            let said: Rpc | undefined;
            await client.ask("tools/list", {}, (message) => (said = message));
            return said ?? ((await (await client.listen()).next()).value as Rpc);
          });
        const [first] = yield* chat("chat-one", { talks: command("talks") });
        expect((yield* news(first)).params).toEqual({ text: "hello" });
        const [second] = yield* chat("chat-two", { talks: command("talks") });
        expect((yield* news(second)).params).toEqual({ text: "hello" });
        expect(yield* starts).toBe(2);
      }),
    ),
  );

  it.effect("stops a server that only gave its list, and one whose chat ended", () =>
    run(
      Effect.gen(function* () {
        const { chat, command, starts, relay, ended } = yield* setup;
        const [address] = yield* chat("chat-one", { fake: command() });
        const client = yield* Effect.promise(() => agent(address!));
        yield* Effect.promise(() => client.tools());
        yield* TestClock.adjust("90 seconds");
        expect(yield* Effect.promise(() => client.tools())).toEqual(["echo"]);
        expect(yield* starts).toBe(1);
        yield* Effect.promise(() => client.call("echo"));
        expect(yield* starts).toBe(2);
        // A used one keeps what it holds, such as an open page, for as long as the chat lasts.
        yield* TestClock.adjust("2 hours");
        yield* Effect.promise(() => client.call("echo"));
        expect(yield* starts).toBe(2);
        yield* relay.close("chat-one", "session:chat-one");
        yield* ended;
        const gone = yield* Effect.promise(() => client.send({ id: 99, method: "tools/list" }));
        expect(gone.status).toBe(404);
      }),
    ),
  );

  it.effect("leaves alone what it must not start, and serves only the chat's own agent", () =>
    run(
      Effect.gen(function* () {
        const { chat, command, relay } = yield* setup;
        const own: Record<string, McpServerTransport> = {
          eager: command("eager", true),
          key: {
            type: "stdio",
            command: "sshcode",
            args: ["secret", "mcp"],
            env: [{ name: "SSHCODE_MCP_LAUNCH", value: "stamp:handle", sensitive: true }],
          },
          web: { type: "http", url: "https://example.com/mcp", headers: [] },
        };
        expect(yield* chat("chat-one", own)).toEqual(Object.values(own));

        const [address] = yield* chat("chat-one", { fake: command() });
        if (address?.type !== "http") return yield* Effect.die("Expected an address.");
        const post = (headers: Record<string, string>) =>
          Effect.promise(async () => {
            const response = await fetch(address.url, {
              method: "POST",
              headers,
              body: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
            });
            return response.status;
          });
        expect(yield* post({})).toBe(401);
        expect(yield* post({ authorization: "Bearer session:chat-two" })).toBe(404);
        const authorization = "Bearer session:chat-one";
        expect(yield* post({ authorization, origin: "http://evil.example" })).toBe(403);
        expect(yield* post({ authorization, "x-forwarded-for": "203.0.113.9" })).toBe(403);
        expect(yield* post({ authorization, "sec-fetch-site": "same-origin" })).toBe(403);
        expect(yield* post({ authorization, "sec-fetch-dest": "empty" })).toBe(403);
        const rebindStatus = yield* Effect.promise(
          () =>
            new Promise<number>((resolve, reject) => {
              const target = new URL(address.url);
              const req = NodeHttp.request(
                {
                  host: "127.0.0.1",
                  port: Number(target.port),
                  path: target.pathname,
                  method: "POST",
                  headers: {
                    host: `evil.example:${target.port}`,
                    authorization,
                    "content-type": "application/json",
                  },
                },
                (res) => {
                  res.resume();
                  resolve(res.statusCode ?? 0);
                },
              );
              req.on("error", reject);
              req.end('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}');
            }),
        );
        expect(rebindStatus).toBe(403);
        yield* relay.close("chat-one");
        expect(yield* post({ authorization })).toBe(404);
      }),
    ),
  );

  it.effect("refuses non-loopback peers and cross-origin browser CORS preflights", () =>
    Effect.gen(function* () {
      const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "command-relay-cors-" });
      const corsServerLayer = HttpRouter.serve(
        Layer.merge(CommandRelay.layerRoute, ServerHttp.layerBrowserApiCors),
        { disableListenLog: true, disableLogger: true },
      ).pipe(
        Layer.provideMerge(CommandRelay.layer),
        Layer.provide(layerRegistry),
        Layer.provideMerge(configLayer),
        Layer.provideMerge(
          NodeHttpServer.layer(() => NodeHttp.createServer(), {
            port: 0,
            host: "127.0.0.1",
            gracefulShutdownTimeout: 0,
          }),
        ),
        Layer.provideMerge(NodeServices.layer),
      );
      yield* Effect.gen(function* () {
        const { chat, command } = yield* setup;
        const [address] = yield* chat("chat-cors", { fake: command() });
        if (address?.type !== "http") return yield* Effect.die("Expected an address.");
        // A browser preflight to /mcp/relay must not be approved by wildcard CORS.
        const preflight = yield* Effect.promise(() =>
          fetch(address.url, {
            method: "OPTIONS",
            headers: {
              origin: "https://evil.example",
              "access-control-request-method": "POST",
              "access-control-request-headers": "authorization",
            },
          }),
        );
        expect(preflight.status).toBe(403);
        expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
      }).pipe(Effect.provide(corsServerLayer));

      // A direct request from a non-loopback socket (LAN/tailnet) without proxy headers is refused.
      let peerAddress = "192.168.1.50";
      const remotePeerMiddleware = HttpRouter.middleware(
        (httpEffect) =>
          Effect.flatMap(HttpServerRequest.HttpServerRequest, (req) =>
            httpEffect.pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                req.modify({ remoteAddress: Option.some(peerAddress) }),
              ),
            ),
          ),
        { global: true },
      );
      const handler = HttpRouter.toWebHandler(
        CommandRelay.layerRoute.pipe(
          Layer.provide(remotePeerMiddleware),
          Layer.provideMerge(CommandRelay.layer),
          Layer.provideMerge(layerRegistry),
          Layer.provide(configLayer),
          Layer.provide(NodeServices.layer),
        ),
        { disableLogger: true },
      );
      try {
        const send = () =>
          handler.handler(
            new Request("http://127.0.0.1:3774/mcp/relay/any", {
              method: "POST",
              headers: {
                host: "127.0.0.1:3774",
                authorization: "Bearer session:chat-one",
              },
              body: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
            }),
          );
        expect((yield* Effect.promise(send)).status).toBe(403);
        peerAddress = "127.0.0.1";
        expect((yield* Effect.promise(send)).status).toBe(404);
      } finally {
        yield* Effect.promise(() => handler.dispose());
      }
    }),
  );

  it.effect("stops an in-flight start and refuses stale requests when a chat closes", () =>
    run(
      Effect.gen(function* () {
        const { chat, command, relay, ended, starts } = yield* setup;
        // 1. Closing while an uncached `initialize` is mid-handshake must kill the process and return 404.
        const initializing = Promise.withResolvers<NodeNet.Socket>();
        const gate = yield* Effect.acquireRelease(
          Effect.callback<NodeNet.Server>((resume) => {
            const server = NodeNet.createServer((socket) => initializing.resolve(socket));
            server.once("error", (error) => resume(Effect.die(error)));
            server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
          }),
          (server) => Effect.sync(() => server.close()),
        );
        const address = gate.address();
        if (!address || typeof address === "string")
          return yield* Effect.die("Expected a TCP address.");
        const [slow] = yield* chat("chat-init-race", {
          fake: command(`hold-init:${address.port}`),
        });
        if (slow?.type !== "http") return yield* Effect.die("Expected an address.");
        const initResponse = fetch(slow.url, {
          method: "POST",
          headers: {
            authorization: slow.headers[0]!.value,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test" },
            },
          }),
        });
        const socket = yield* Effect.promise(() => initializing.promise);
        yield* relay.close("chat-init-race");
        // Release the handshake gate in case the process was not stopped yet.
        socket.end();
        const response = yield* Effect.promise(() => initResponse);
        expect(response.status).toBe(404);
        yield* ended;

        // 2. Closing while a POST body is streaming on an existing session must return 404 and never spawn.
        const [first] = yield* chat("chat-cache-seed", { fake: command() });
        yield* Effect.promise(async () => (await agent(first!)).tools());
        const startsBefore = yield* starts;
        const [second] = yield* chat("chat-body-race", { fake: command() });
        if (second?.type !== "http") return yield* Effect.die("Expected an address.");
        const initRes = yield* Effect.promise(() =>
          fetch(second.url, {
            method: "POST",
            headers: {
              authorization: second.headers[0]!.value,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "test" },
              },
            }),
          }),
        );
        const sessionId = initRes.headers.get("mcp-session-id")!;
        const target = new URL(second.url);
        let releaseBody!: () => void;
        let bodyReadStarted!: () => void;
        const bodyStarted = new Promise<void>((resolve) => {
          bodyReadStarted = resolve;
        });
        const bodyRelease = new Promise<void>((resolve) => {
          releaseBody = resolve;
        });
        const request = HttpServerRequest.fromWeb(
          new Request(second.url, {
            method: "POST",
            headers: {
              host: target.host,
              authorization: second.headers[0]!.value,
              "mcp-session-id": sessionId,
              "content-type": "application/json",
            },
            body: new ReadableStream({
              async pull(controller) {
                bodyReadStarted();
                await bodyRelease;
                controller.enqueue(
                  new TextEncoder().encode('{"jsonrpc":"2.0","id":2,"method":"tools/list"}'),
                );
                controller.close();
              },
            }),
            duplex: "half",
          }),
        );
        const handleFiber = yield* relay
          .handle("session:chat-body-race", target.pathname.split("/").at(-1)!, request)
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => bodyStarted);
        yield* relay.close("chat-body-race");
        releaseBody();
        const bodyRaceResponse = yield* Fiber.join(handleFiber);
        expect(bodyRaceResponse.status).toBe(404);
        expect(yield* starts).toBe(startsBefore);
      }),
    ),
  );

  it.effect("closes old addresses when cwd changes or all stdio servers are turned off", () =>
    run(
      Effect.gen(function* () {
        const { relay, home, command, ended, fs, path } = yield* setup;
        const otherDir = path.join(home, "other-cwd");
        yield* fs.makeDirectory(otherDir, { recursive: true });
        const { address: serverAddress } = yield* HttpServer.HttpServer;
        if (!("port" in serverAddress)) return yield* Effect.die("Expected a TCP address.");
        const endpoint = `http://127.0.0.1:${serverAddress.port}/mcp`;
        const makeSession = (transports: Readonly<Record<string, McpServerTransport>>) => ({
          environmentId: EnvironmentId.make("environment:relay"),
          threadId: ThreadId.make("chat-prune"),
          providerSessionId: "session:chat-prune",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          endpoint,
          authorizationHeader: "Bearer session:chat-prune",
          browserToolsAvailable: false,
          tools: {
            servers: Object.entries(transports).map(([name, transport]) => ({
              name: McpServerName.make(name),
              transport,
            })),
            disabledSkills: [],
            fingerprint: JSON.stringify(transports),
          },
        });
        const firstSession = yield* relay.relay(
          makeSession({ fake: command() }),
          { cwd: home, environment: { ...process.env } },
          "project:one",
        );
        const firstUrl = firstSession.tools!.servers[0]!.transport;
        if (firstUrl.type !== "http") return yield* Effect.die("Expected an address.");
        const client = yield* Effect.promise(() => agent(firstUrl));
        expect(yield* Effect.promise(() => client.tools())).toEqual(["echo"]);
        expect(text(yield* Effect.promise(() => client.call("echo")))).toContain(home);

        // Same tools fingerprint, different cwd: the old cwd's address must close immediately.
        const movedSession = yield* relay.relay(
          makeSession({ fake: command() }),
          { cwd: otherDir, environment: { ...process.env } },
          "project:one",
        );
        const movedUrl = movedSession.tools!.servers[0]!.transport;
        if (movedUrl.type !== "http") return yield* Effect.die("Expected an address.");
        expect(movedUrl.url).not.toBe(firstUrl.url);
        yield* ended;
        const oldReply = yield* Effect.promise(() => client.send({ id: 9, method: "tools/list" }));
        expect(oldReply.status).toBe(404);

        // Turning off the last stdio server must close and remove the remaining address too.
        const movedClient = yield* Effect.promise(() => agent(movedUrl));
        expect(yield* Effect.promise(() => movedClient.tools())).toEqual(["echo"]);
        yield* relay.relay(
          makeSession({}),
          { cwd: otherDir, environment: { ...process.env } },
          "project:one",
        );
        const disabledReply = yield* Effect.promise(() =>
          movedClient.send({ id: 10, method: "tools/list" }),
        );
        expect(disabledReply.status).toBe(404);
      }),
    ),
  );

  it.effect(
    "redacts inherited API keys and secrets crossing the stderr cutoff in error messages",
    () =>
      run(
        Effect.gen(function* () {
          const { relay, home, command } = yield* setup;
          const { address: serverAddress } = yield* HttpServer.HttpServer;
          if (!("port" in serverAddress)) return yield* Effect.die("Expected a TCP address.");
          const endpoint = `http://127.0.0.1:${serverAddress.port}/mcp`;
          const inheritedKey = "sk-inherited-host-secret-9999";
          const relayServer = (thread: string, mode: string) =>
            relay
              .relay(
                {
                  environmentId: EnvironmentId.make("environment:relay"),
                  threadId: ThreadId.make(thread),
                  providerSessionId: `session:${thread}`,
                  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                  endpoint,
                  authorizationHeader: `Bearer session:${thread}`,
                  browserToolsAvailable: false,
                  tools: {
                    servers: [{ name: McpServerName.make("leaky"), transport: command(mode) }],
                    disabledSkills: [],
                    fingerprint: mode,
                  },
                },
                { cwd: home, environment: { ...process.env, OPENAI_API_KEY: inheritedKey } },
                "project:one",
              )
              .pipe(Effect.map(({ tools }) => tools!.servers[0]!.transport));

          const stderrTransport = yield* relayServer("chat-leak-stderr", "leak-stderr");
          const stderrReply = yield* Effect.promise(() => agent(stderrTransport));
          const stderrMessage = stderrReply.hello?.error?.message ?? "";
          expect(stderrMessage).not.toContain(inheritedKey);
          expect(stderrMessage).not.toContain("s3cret-value");
          expect(stderrMessage).not.toContain("ret-value");
          expect(stderrMessage).toContain("…");

          const initTransport = yield* relayServer("chat-leak-init", "refuse-init");
          const initReply = yield* Effect.promise(() => agent(initTransport));
          const initMessage = initReply.hello?.error?.message ?? "";
          expect(initMessage).not.toContain(inheritedKey);
          expect(initMessage).toContain("…");

          const fileSecretTransport = yield* relayServer("chat-leak-file", "leak-file-secret");
          const fileSecretReply = yield* Effect.promise(() => agent(fileSecretTransport));
          const fileSecretMessage = fileSecretReply.hello?.error?.message ?? "";
          expect(fileSecretMessage).not.toContain("tok_file_secret_12345678901234567890");
          expect(fileSecretMessage).not.toContain("dbPassSecret99");

          const patternInitTransport = yield* relayServer(
            "chat-leak-pattern",
            "refuse-init-pattern",
          );
          const patternInitReply = yield* Effect.promise(() => agent(patternInitTransport));
          const patternInitMessage = patternInitReply.hello?.error?.message ?? "";
          expect(patternInitMessage).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");
        }),
      ),
  );

  it.effect(
    "rejects oversized POST bodies with 413 and caps active clients per address with 429",
    () =>
      run(
        Effect.gen(function* () {
          const { chat, command, relay, starts } = yield* setup;
          // Seed the catalog so 64 clients can initialize without spawning 64 processes.
          const [seed] = yield* chat("chat-limit-seed", { fake: command() });
          yield* Effect.promise(async () => (await agent(seed!)).tools());
          const startsBefore = yield* starts;

          const [address] = yield* chat("chat-limits", { fake: command() });
          if (address?.type !== "http") return yield* Effect.die("Expected an address.");
          const target = new URL(address.url);
          const addressId = target.pathname.split("/").at(-1)!;

          // 1. Oversized streamed body (> 16 MiB) is rejected with 413 without buffering the whole body.
          const chunk = new Uint8Array(1024 * 1024);
          chunk.fill(97);
          let chunksSent = 0;
          const hugeRequest = HttpServerRequest.fromWeb(
            new Request(address.url, {
              method: "POST",
              headers: {
                host: target.host,
                authorization: address.headers[0]!.value,
                "content-type": "application/json",
              },
              body: new ReadableStream({
                pull(controller) {
                  if (chunksSent >= 17) {
                    controller.close();
                    return;
                  }
                  chunksSent += 1;
                  controller.enqueue(chunk);
                },
              }),
              duplex: "half",
            }),
          );
          const hugeResponse = yield* relay.handle("session:chat-limits", addressId, hugeRequest);
          expect(hugeResponse.status).toBe(413);

          // 2. Idle clients are evicted at the cap, while 64 active clients cause a 65th to get 429.
          const initBody = JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test" },
            },
          });
          const openSession = () =>
            fetch(address.url, {
              method: "POST",
              headers: {
                authorization: address.headers[0]!.value,
                "content-type": "application/json",
              },
              body: initBody,
            });
          const firstIdle = yield* Effect.promise(openSession);
          const firstIdleId = firstIdle.headers.get("mcp-session-id")!;
          const controllers: Array<AbortController> = [];
          const streams: Array<Response> = [];
          for (let i = 0; i < 64; i += 1) {
            const res = yield* Effect.promise(openSession);
            expect(res.status).toBe(200);
            const sessionId = res.headers.get("mcp-session-id")!;
            const controller = new AbortController();
            controllers.push(controller);
            const sse = yield* Effect.promise(() =>
              fetch(address.url, {
                headers: {
                  authorization: address.headers[0]!.value,
                  "mcp-session-id": sessionId,
                },
                signal: controller.signal,
              }),
            );
            expect(sse.status).toBe(200);
            streams.push(sse);
          }
          // The 64th active client evicted the idle first client, and a 65th active client gets 429.
          const evicted = yield* Effect.promise(() =>
            fetch(address.url, {
              method: "POST",
              headers: {
                authorization: address.headers[0]!.value,
                "mcp-session-id": firstIdleId,
                "content-type": "application/json",
              },
              body: '{"jsonrpc":"2.0","id":2,"method":"tools/list"}',
            }),
          );
          expect(evicted.status).toBe(404);
          const overflow = yield* Effect.promise(openSession);
          expect(overflow.status).toBe(429);
          expect(yield* starts).toBe(startsBefore);

          for (const controller of controllers) controller.abort();
          yield* relay.close("chat-limits");
        }),
      ),
  );
});
