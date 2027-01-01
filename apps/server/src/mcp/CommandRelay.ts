/**
 * Starts the user's MCP command servers for the agents, each when an agent first uses it.
 *
 * An agent gets a local address instead of the command. T3 answers it from the tool list an
 * earlier chat saved, so every tool shows at once, and starts the command with the first call.
 * Every client of an address has a process of its own, as when the agent starts the command:
 * servers keep state (an open browser page, a login) that chats and subagents must not share.
 */
// @effect-diagnostics nodeBuiltinImport:off -- Synchronous digests and session ids.
import * as NodeCrypto from "node:crypto";

import { mcpServerVariableRecord, type McpStdioTransport } from "@t3tools/contracts";
import type {
  McpCommandHost,
  McpProviderSessionConfig,
} from "@t3tools/provider-core/server/mcpSession";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { sanitizeDiagnosticText } from "@t3tools/shared/secretText";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import { registerRoute } from "../http/routeRegistry.ts";
import { CHAT_ID_ENV } from "../process/agentScope.ts";
import { httpRequestProvenance, isDirectLocalRequest } from "../requestProvenance.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";

export const RELAY_PATH = "/mcp/relay";
/** A first start can download the server, as `npx` does. The agent's own tool limit still applies. */
const START_TIMEOUT = "60 seconds";
/** Some servers only learn what they offer when asked, so the list comes before the first call. */
const FIRST_LIST_TIMEOUT = "10 seconds";
const CLOSE_GRACE = "2 seconds";
/** Well under the five minutes after which agents drop a silent response. */
const KEEP_ALIVE = "1 minute";
const SWEEP = "30 seconds";
/** A list nobody used for this long is read again from the server at the next chat's start. */
const CATALOG_MAX_AGE_MS = 4 * 60 * 60_000;
/** A server that only gave its lists stops after this, as does one whose client went away. */
const IDLE_MS = 60_000;
/** An agent that never listens for messages may only be quiet, so its server waits longer. */
const QUIET_CLIENT_IDLE_MS = 10 * 60_000;
const MAX_BACKLOG = 256;
/** A server whose list never ends must not hold a count forever. */
export const MAX_LIST_PAGES = 100;
/** JSON-RPC request body cap; large enough for images, bounded against memory exhaustion. */
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const BODY_READ_TIMEOUT = "30 seconds";
/** Active client sessions allowed per relayed server address. */
const MAX_CLIENTS = 64;

const Fields = Schema.Record(Schema.String, Schema.Unknown);
type Fields = typeof Fields.Type;
const Message = Schema.Struct({
  jsonrpc: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Fields),
  result: Schema.optionalKey(Fields),
  error: Schema.optionalKey(Fields),
});
type Message = typeof Message.Type;
type MessageId = string | number;
const parseMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Message));
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

/** What a server answered, kept for chats that have not started it yet. */
const Catalog = Schema.Struct({
  time: Schema.Number,
  handshake: Fields,
  pages: Schema.Record(Schema.String, Fields),
  /** The server spoke up by itself, so it runs for the whole chat. */
  live: Schema.optionalKey(Schema.Boolean),
});
type Catalog = typeof Catalog.Type;
const parseCatalog = Schema.decodeUnknownOption(Schema.fromJsonString(Catalog));

const LISTS = new Map([
  ["tools/list", { key: "tools", capability: "tools" }],
  ["prompts/list", { key: "prompts", capability: "prompts" }],
  ["resources/list", { key: "resources", capability: "resources" }],
  ["resources/templates/list", { key: "resourceTemplates", capability: "resources" }],
]);
const isRecord = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const offers = (handshake: Fields, capability: string) =>
  isRecord(handshake.capabilities) && handshake.capabilities[capability] !== undefined;
/** Extensions such as Claude's channels send messages into a chat that nobody asked for. */
const speaksFirst = (handshake: Fields) =>
  isRecord(handshake.capabilities) &&
  isRecord(handshake.capabilities.experimental) &&
  Object.keys(handshake.capabilities.experimental).length > 0;
/** Messages any server sends around a start or a call. Others count as speaking up by itself. */
const isOrdinaryMessage = (method: string) =>
  /^(?:ping|roots\/list|notifications\/(?:message|progress|cancelled|.+\/list_changed))$/.test(
    method,
  );

// Set anew for each chat or agent process, so they say nothing about what a server offers.
const CHAT_VARIABLE =
  /^(?:_|PWD|OLDPWD|SHLVL|TMPDIR|TMP|TEMP|(?:T3|T3CODE|SSHCODE|AGENT_DEVICE|CLAUDE|CLAUDE_CODE|MCP)_.*|CLAUDECODE)$/i;
const CREDENTIAL_VARIABLE =
  /(?:TOKEN|KEY|PASSWORD|SECRET|AUTH|AUTHORIZATION|DATABASE_URL|CONNECTION_STRING|DSN)$/i;

const digest = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(encodeJson(value)).digest("hex");

/** Values a server's words must not carry into a chat or a saved list. */
const secretsOf = (transport: McpStdioTransport, environment: NodeJS.ProcessEnv) => [
  ...transport.env.flatMap((v) => (v.sensitive ? [v.value] : [])),
  ...Object.entries(environment).flatMap(([key, value]) =>
    value !== undefined && value.length > 5 && CREDENTIAL_VARIABLE.test(key) ? [value] : [],
  ),
];

export class CommandServerError extends Schema.TaggedError<CommandServerError>()(
  "CommandServerError",
  {
    message: Schema.String,
  },
) {}

type Outbox = Queue.Queue<string, Cause.Done>;
const event = (message: Message) => `event: message\ndata: ${encodeJson(message)}\n\n`;
const failure = (id: Message["id"], message: string, code = -32000): Message => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message },
});

interface Server {
  readonly name: string;
  readonly transport: McpStdioTransport;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
}

interface Connection {
  readonly send: (message: Message) => void;
  readonly ask: (message: Message) => Effect.Effect<Message, CommandServerError>;
  readonly answer: (id: MessageId, message: Message) => void;
  readonly closed: () => boolean;
  readonly close: () => void;
  readonly stopped: Effect.Effect<void>;
}

/** One agent connection to an address, with the process it uses. */
interface Client {
  readonly hello: Message;
  readonly catalogFile: string;
  catalog: Catalog | undefined;
  /** The tools the agent was told about, to notice when the running server has others. */
  told: string | undefined;
  handshake: Fields | undefined;
  /** Ready for calls. */
  connection: Connection | undefined;
  /** The latest process, also one still starting. */
  process: Connection | undefined;
  starting: Deferred.Deferred<Connection, CommandServerError> | undefined;
  readonly calls: Map<MessageId, { readonly outbox: Outbox; readonly token: unknown }>;
  events: Outbox | undefined;
  backlog: Array<string>;
  logging: Message | undefined;
  live: boolean;
  used: boolean;
  listened: boolean;
  lastUse: number;
  closed: boolean;
}

interface Address {
  readonly server: Server;
  readonly secrets: ReadonlyArray<string>;
  /** Everything but the client that the saved list depends on. */
  readonly catalogKey: string;
  readonly clients: Map<string, Client>;
  /** Clients mid-`initialize`, not in `clients` yet, so `closeAddress` stops them too. */
  readonly opening: Set<Client>;
  closed: boolean;
}

interface Owner {
  readonly threadId: string;
  tools: string;
  readonly addresses: Map<string, Address>;
}

export class CommandRelay extends Context.Service<
  CommandRelay,
  {
    /** The session with its command servers behind local addresses, except those the user starts with every chat. */
    readonly relay: (
      session: McpProviderSessionConfig,
      host: McpCommandHost,
      projectId: string | null,
    ) => Effect.Effect<McpProviderSessionConfig>;
    /** Stops a session's servers. Without an id, every session of the thread. */
    readonly close: (threadId: string, providerSessionId?: string) => Effect.Effect<void>;
    /** Starts a command once in the user's home folder, counts the tools it offers and stops it. */
    readonly countTools: (
      name: string,
      transport: McpStdioTransport,
    ) => Effect.Effect<number, CommandServerError>;
    readonly handle: (
      owner: string,
      address: string,
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
  }
>()("t3/mcp/CommandRelay") {}

export const make = Effect.gen(function* () {
  const agentScope = yield* AgentScope;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join((yield* ServerConfig.ServerConfig).stateDir, "mcp-catalogs");
  const hostEnvironment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const scope = yield* Effect.scope;
  const run = Effect.runForkWith(yield* Effect.context<never>());
  const owners = new Map<string, Owner>();
  /** Servers that spoke by themselves since this start, by catalog file. */
  const speakers = new Set<string>();
  let asked = 0;
  const nextId = () => `t3-relay:${++asked}`;

  const redact = (text: string, secrets: ReadonlyArray<string>, env: McpStdioTransport["env"]) => {
    const values = [...new Set([...secrets, ...Object.values(mcpServerVariableRecord(env))])]
      .filter((value) => value.length > 3)
      .toSorted((left, right) => right.length - left.length);
    const withoutKnown = values.reduce((current, value) => current.replaceAll(value, "…"), text);
    return sanitizeDiagnosticText(withoutKnown);
  };

  const connect = Effect.fn("CommandRelay.connect")(function* (
    { name, transport, cwd, environment: env }: Server,
    secrets: ReadonlyArray<string>,
    onMessage: (message: Message) => void,
  ) {
    const processScope = yield* Scope.fork(scope);
    const pending = new Map<MessageId, Deferred.Deferred<Message, CommandServerError>>();
    const stopped = Deferred.makeUnsafe<void>();
    const clock = yield* Clock.Clock;
    // Clients discover tools, prompts and resources in parallel. One timeout
    // must not send the other stalled requests straight back to the process.
    const silentLists = new Map<string, bigint>();
    let closed = false;
    let errors = "";
    const command = yield* resolveSpawnCommand(transport.command, transport.args, { env });
    // Its own scope: an agent several chats share must not hold one chat's servers.
    const scoped = command.shell
      ? command
      : yield* agentScope.wrap({ command: command.command, args: command.args, name: "mcp", env });
    const failed = (what: string) => {
      // Keep the reason when a Node stack trace alone would fill the whole notice.
      const diagnostic = redact(errors.trim(), secrets, transport.env);
      const headline =
        diagnostic.length > 400
          ? diagnostic.match(/^\w*Error(?: \[\w+\])?: .+(?=\r?\n[ \t]+at )/gm)?.at(-1)
          : undefined;
      const detail = headline?.slice(0, 400) ?? diagnostic.slice(-400);
      return new CommandServerError({
        message: `The MCP server "${name}" ${what}${detail === "" ? "." : `: ${detail}`}`,
      });
    };
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(scoped.command, scoped.args, {
          cwd,
          env,
          shell: command.shell,
          forceKillAfter: CLOSE_GRACE,
        }),
      )
      .pipe(
        Scope.provide(processScope),
        Effect.mapError((error) =>
          failed(
            error.reason._tag === "NotFound"
              ? `could not be started, since ${transport.command} was not found`
              : "could not be started",
          ),
        ),
        Effect.onError(() => Scope.close(processScope, Exit.void)),
      );
    const outbox = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const encoder = new TextEncoder();
    const send = (message: Message) => {
      if (!closed) Queue.offerUnsafe(outbox, encoder.encode(`${encodeJson(message)}\n`));
    };
    const end = (what: string) => {
      if (closed) return;
      closed = true;
      const error = failed(what);
      for (const reply of pending.values()) Deferred.doneUnsafe(reply, Effect.fail(error));
      pending.clear();
      Queue.endUnsafe(outbox);
      // Closed input asks a server to finish; closing its scope ends the whole process group.
      run(
        Effect.exit(handle.exitCode).pipe(
          Effect.timeoutOption(CLOSE_GRACE),
          Effect.andThen(Scope.close(processScope, Exit.void)),
          Effect.andThen(
            "unit" in scoped && scoped.unit !== undefined
              ? agentScope.stop(scoped.unit)
              : Effect.void,
          ),
          Effect.ignore,
          Effect.ensuring(Deferred.succeed(stopped, undefined)),
        ),
      );
    };
    const receive = (line: string) => {
      const message = Option.getOrUndefined(parseMessage(line));
      if (message === undefined) return;
      if (message.method === "ping" && message.id != null)
        return send({ jsonrpc: "2.0", id: message.id, result: {} });
      if (message.method !== undefined) return onMessage(message);
      const reply = message.id == null ? undefined : pending.get(message.id);
      if (reply === undefined) return;
      pending.delete(message.id!);
      silentLists.clear();
      Deferred.doneUnsafe(reply, Effect.succeed(message));
    };
    yield* Stream.fromQueue(outbox).pipe(
      Stream.run(handle.stdin),
      Effect.ignore,
      Effect.forkIn(processScope),
    );
    yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((text) =>
        Effect.sync(() => {
          errors = (errors + text).slice(-4_000);
        }),
      ),
      Effect.ignore,
      Effect.forkIn(processScope),
    );
    yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => Effect.sync(() => receive(line))),
      Effect.ignore,
      Effect.andThen(Effect.sync(() => end("stopped"))),
      Effect.forkIn(processScope),
    );
    // A helper the server left can hold its output open after it exited.
    yield* Effect.exit(handle.exitCode).pipe(
      Effect.andThen(Effect.sleep("1 second")),
      Effect.andThen(Effect.sync(() => end("stopped"))),
      Effect.forkIn(processScope),
    );
    return {
      send,
      ask: (message) =>
        Effect.suspend(() => {
          const id = message.id!;
          if (closed) return Effect.fail(failed("stopped"));
          const method = message.method ?? "";
          const noList = () =>
            Effect.fail(
              new CommandServerError({
                message: `The MCP server "${name}" did not answer ${method} within 60 seconds. Try again in a few seconds.`,
              }),
            );
          const until = silentLists.get(method);
          if (until !== undefined && clock.monotonicTimeNanosUnsafe() < until) return noList();
          const reply = Deferred.makeUnsafe<Message, CommandServerError>();
          pending.set(id, reply);
          send(message);
          const wait = Deferred.await(reply).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                if (!pending.delete(id)) return;
                send({
                  jsonrpc: "2.0",
                  method: "notifications/cancelled",
                  params: { requestId: id },
                });
              }),
            ),
          );
          // A list can stall even after initialize succeeded. Cancel only that request,
          // never an agent's tool call or the process its other calls are using.
          if (!LISTS.has(method)) return wait;
          return wait.pipe(
            Effect.timeoutOrElse({
              duration: START_TIMEOUT,
              orElse: () => {
                silentLists.set(method, clock.monotonicTimeNanosUnsafe() + 5_000_000_000n);
                return noList();
              },
            }),
          );
        }),
      answer: (id, message) => {
        const reply = pending.get(id);
        pending.delete(id);
        if (reply !== undefined) Deferred.doneUnsafe(reply, Effect.succeed(message));
      },
      closed: () => closed,
      stopped: Deferred.await(stopped),
      close: () => end("stopped"),
    } satisfies Connection;
  });

  /** Introduces a client to a process just started, and returns what the server answers. */
  const greet = Effect.fn("CommandRelay.greet")(function* (
    connection: Connection,
    server: Server,
    secrets: ReadonlyArray<string>,
    params: Fields,
  ) {
    const reply = yield* connection
      .ask({ jsonrpc: "2.0", id: nextId(), method: "initialize", params })
      .pipe(
        Effect.timeoutOrElse({
          duration: START_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new CommandServerError({
                message: `The MCP server "${server.name}" did not answer within 60 seconds of its start.`,
              }),
            ),
        }),
      );
    if (reply.result === undefined)
      return yield* new CommandServerError({
        message: `The MCP server "${server.name}" refused to start: ${redact(String(reply.error?.message ?? "no reason given"), secrets, server.transport.env)}`,
      });
    return reply.result;
  });

  /** To the call it belongs to, else the open event stream, else the next of either. */
  const deliver = (client: Client, message: Message) => {
    const text = event(message);
    const token =
      message.method === "notifications/progress" ? message.params?.progressToken : undefined;
    const calls = [...client.calls.values()];
    const target =
      (token === undefined ? undefined : calls.find((call) => call.token === token))?.outbox ??
      calls[0]?.outbox ??
      client.events;
    if (target !== undefined) return void Queue.offerUnsafe(target, text);
    client.backlog.push(text);
    if (client.backlog.length > MAX_BACKLOG) client.backlog.shift();
  };
  const flushBacklog = (client: Client, outbox: Outbox) => {
    for (const text of client.backlog.splice(0)) Queue.offerUnsafe(outbox, text);
  };

  const save = Effect.fn("CommandRelay.save")(
    function* (address: Address, client: Client) {
      const { catalog } = client;
      const tools = catalog?.pages["tools/list"];
      if (catalog === undefined) return;
      if (offers(catalog.handshake, "tools") && tools === undefined) return;
      const text = encodeJson(catalog);
      if (address.secrets.some((secret) => text.includes(encodeJson(secret).slice(1, -1)))) return;
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      const temporary = `${client.catalogFile}.${NodeCrypto.randomUUID()}`;
      yield* fs.writeFileString(temporary, text, { mode: 0o600, flag: "wx" });
      yield* fs.rename(temporary, client.catalogFile);
    },
    Effect.catchCause((cause) => Effect.logDebug("Could not save an MCP server's tools.", cause)),
  );

  /** Keeps a complete list for later chats. A page of a longer one is worth nothing without its process. */
  const record = (address: Address, client: Client, request: Message, reply: Message) =>
    Effect.gen(function* () {
      const list = LISTS.get(request.method ?? "");
      if (list === undefined || client.handshake === undefined) return;
      const known = reply.error?.code === -32601;
      const values = reply.result?.[list.key];
      const usable =
        request.params?.cursor === undefined &&
        reply.result?.nextCursor === undefined &&
        (known || (Array.isArray(values) && (list.key !== "tools" || values.length > 0)));
      if (request.method === "tools/list" && reply.result !== undefined)
        client.told = encodeJson(values);
      if (!usable) {
        // A tool list that cannot be kept ends what earlier chats saved.
        if (request.method !== "tools/list") return;
        client.catalog = undefined;
        return yield* fs.remove(client.catalogFile, { force: true }).pipe(Effect.ignore);
      }
      client.catalog = {
        time: yield* Clock.currentTimeMillis,
        handshake: client.handshake,
        pages: {
          ...client.catalog?.pages,
          [request.method!]: known ? { error: reply.error } : { result: reply.result },
        },
        ...(client.live ? { live: true } : {}),
      };
      yield* save(address, client);
    });

  const start = Effect.fn("CommandRelay.start")(function* (address: Address, client: Client) {
    const ended = new CommandServerError({ message: "The chat has ended." });
    if (client.closed || address.closed) return yield* ended;
    let ready = false;
    const connection = yield* connect(address.server, address.secrets, (message) => {
      if (client.closed) return;
      if (ready && !client.live && !client.used && !isOrdinaryMessage(message.method ?? "")) {
        // Later chats start it at once, so they get these messages without a call too.
        client.live = true;
        speakers.add(client.catalogFile);
        if (client.catalog !== undefined) {
          client.catalog = { ...client.catalog, live: true };
          run(save(address, client));
        }
      }
      deliver(client, message);
    });
    client.process = connection;
    return yield* Effect.gen(function* () {
      if (client.closed || address.closed) return yield* ended;
      const handshake = yield* greet(
        connection,
        address.server,
        address.secrets,
        client.hello.params!,
      );
      client.handshake = handshake;
      client.live ||= speaksFirst(handshake);
      connection.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      if (client.logging !== undefined) connection.send({ ...client.logging, id: nextId() });
      ready = true;
      const refresh = (method: string) =>
        Effect.gen(function* () {
          const before = client.told;
          const request = { jsonrpc: "2.0", id: nextId(), method, params: {} };
          yield* record(address, client, request, yield* connection.ask(request));
          if (method === "tools/list" && before !== undefined && before !== client.told)
            deliver(client, { jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        });
      // The agent works from a saved list: read what this process offers now.
      const saved = Object.keys(client.catalog?.pages ?? {});
      if (saved.includes("tools/list"))
        yield* refresh("tools/list").pipe(Effect.timeoutOption(FIRST_LIST_TIMEOUT), Effect.ignore);
      yield* Effect.forEach(
        saved.filter((method) => method !== "tools/list"),
        (method) => refresh(method).pipe(Effect.ignore),
        { discard: true },
      ).pipe(Effect.forkIn(scope));
      if (client.closed) return yield* ended;
      client.connection = connection;
      return connection;
    }).pipe(
      Effect.onExit((exit) => Effect.sync(() => exit._tag === "Failure" && connection.close())),
    );
  });

  /** Every request that needs the process waits for the same start. A failed one is tried again. */
  const running = (address: Address, client: Client) =>
    Effect.suspend(() => {
      if (client.connection !== undefined && !client.connection.closed())
        return Effect.succeed(client.connection);
      if (client.starting !== undefined) return Deferred.await(client.starting);
      const starting = Deferred.makeUnsafe<Connection, CommandServerError>();
      client.starting = starting;
      run(
        start(address, client).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              client.starting = undefined;
              Deferred.doneUnsafe(starting, exit);
            }),
          ),
          Effect.ignore,
        ),
      );
      return Deferred.await(starting);
    });

  const closeClient = (client: Client) => {
    client.closed = true;
    client.process?.close();
    if (client.events !== undefined) Queue.endUnsafe(client.events);
    for (const { outbox } of client.calls.values()) Queue.endUnsafe(outbox);
  };
  const closeAddress = (address: Address) => {
    address.closed = true;
    for (const client of address.opening) closeClient(client);
    address.opening.clear();
    for (const client of address.clients.values()) closeClient(client);
    address.clients.clear();
  };
  const closeOwner = (id: string) => {
    for (const address of owners.get(id)?.addresses.values() ?? []) closeAddress(address);
    owners.delete(id);
  };

  const encoder = new TextEncoder();
  const stream = (session: string, outbox: Outbox, onEnd: () => void) =>
    HttpServerResponse.stream(
      Stream.fromQueue(outbox).pipe(
        // Agents give up on a silent connection long before they give up on a slow tool.
        Stream.merge(Stream.tick(KEEP_ALIVE).pipe(Stream.map(() => ": keep-alive\n\n")), {
          haltStrategy: "left",
        }),
        Stream.map((text) => encoder.encode(text)),
        Stream.ensuring(Effect.sync(onEnd)),
      ),
      {
        contentType: "text/event-stream",
        headers: { "cache-control": "no-cache, no-transform", "mcp-session-id": session },
      },
    );

  const openClient = Effect.fn("CommandRelay.openClient")(function* (
    address: Address,
    hello: Message,
  ) {
    const { protocolVersion, capabilities, clientInfo } = hello.params ?? {};
    const catalogFile = path.join(
      directory,
      digest([
        address.catalogKey,
        protocolVersion,
        capabilities,
        isRecord(clientInfo) ? clientInfo.name : undefined,
      ]),
    );
    const now = yield* Clock.currentTimeMillis;
    const catalog = yield* fs.readFileString(catalogFile).pipe(
      Effect.map((text) => Option.getOrUndefined(parseCatalog(text))),
      Effect.orElseSucceed(() => undefined),
    );
    const fresh = catalog !== undefined && now - catalog.time < CATALOG_MAX_AGE_MS;
    const client: Client = {
      hello,
      catalogFile,
      catalog: fresh ? catalog : undefined,
      told: undefined,
      handshake: fresh ? catalog.handshake : undefined,
      connection: undefined,
      process: undefined,
      starting: undefined,
      calls: new Map(),
      events: undefined,
      backlog: [],
      logging: undefined,
      live: catalog?.live === true || speakers.has(catalogFile),
      used: false,
      listened: false,
      lastUse: now,
      closed: false,
    };
    return client;
  });

  const post = Effect.fn("CommandRelay.post")(function* (
    address: Address,
    session: string,
    client: Client,
    message: Message,
  ) {
    const clock = yield* Clock.Clock;
    client.lastUse = clock.currentTimeMillisUnsafe();
    const headers = { "mcp-session-id": session };
    const reply = (payload: Message) => HttpServerResponse.jsonUnsafe(payload, { headers });
    const { id, method } = message;
    const connected = client.connection !== undefined && !client.connection.closed();
    if (method === undefined || id == null) {
      const target = message.params?.requestId;
      if (
        method === "notifications/cancelled" &&
        (typeof target === "string" || typeof target === "number")
      ) {
        const call = client.calls.get(target);
        client.calls.delete(target);
        if (connected) {
          client.connection!.send(message);
          // A server need not answer a cancelled call.
          client.connection!.answer(target, failure(target, "Cancelled.", -32800));
        }
        if (call !== undefined) Queue.endUnsafe(call.outbox);
        // `start` tells the process itself that its client is ready.
      } else if (method !== "notifications/initialized" && connected) {
        client.connection!.send(message);
      }
      return HttpServerResponse.empty({ status: 202 });
    }
    if (method === "ping") return reply({ jsonrpc: "2.0", id, result: {} });
    if (method === "logging/setLevel") {
      client.logging = message;
      if (!connected) return reply({ jsonrpc: "2.0", id, result: {} });
    }
    const list = LISTS.get(method);
    if (list !== undefined && !connected && client.starting === undefined) {
      const page = client.catalog?.pages[method];
      if (page !== undefined && message.params?.cursor === undefined) {
        if (method === "tools/list" && isRecord(page.result))
          client.told = encodeJson(page.result.tools);
        return reply({ jsonrpc: "2.0", id, ...page });
      }
      if (client.handshake !== undefined && !offers(client.handshake, list.capability))
        return reply(failure(id, "Method not found", -32601));
    }
    if (list === undefined && method !== "logging/setLevel") client.used = true;
    const outbox = yield* Queue.unbounded<string, Cause.Done>();
    const meta = message.params?._meta;
    const call = { outbox, token: isRecord(meta) ? meta.progressToken : undefined };
    client.calls.set(id, call);
    if (client.events === undefined) flushBacklog(client, outbox);
    // Runs apart from the response, which starts at once; ending the response cancels the call.
    const fiber = run(
      running(address, client).pipe(
        Effect.flatMap((connection) =>
          client.calls.get(id) === call
            ? connection
                .ask(message)
                .pipe(Effect.tap((response) => record(address, client, message, response)))
            : Effect.succeed(failure(id, "Cancelled.", -32800)),
        ),
        Effect.catch((error) => {
          const restart = client.connection === undefined || client.connection.closed();
          return Effect.succeed(
            failure(
              id,
              restart ? `${error.message} The next call starts it again.` : error.message,
            ),
          );
        }),
        Effect.flatMap((response) =>
          Effect.sync(() => {
            Queue.offerUnsafe(outbox, event(response));
            Queue.endUnsafe(outbox);
          }),
        ),
      ),
    );
    return stream(session, outbox, () => {
      if (client.calls.get(id) === call) client.calls.delete(id);
      fiber.interruptUnsafe();
      client.lastUse = clock.currentTimeMillisUnsafe();
    });
  });

  const readBody = (
    request: HttpServerRequest.HttpServerRequest,
  ): Effect.Effect<
    | { readonly ok: true; readonly text: string }
    | { readonly ok: false; readonly status: 400 | 408 | 413 }
  > => {
    const contentLength = request.headers["content-length"];
    if (
      contentLength !== undefined &&
      /^\d+$/.test(contentLength) &&
      Number(contentLength) > MAX_BODY_BYTES
    ) {
      return Effect.succeed({ ok: false, status: 413 });
    }
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    return Stream.runForEach(request.stream.pipe(Stream.mapError(() => 400 as const)), (chunk) => {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) return Effect.fail(413 as const);
      chunks.push(chunk);
      return Effect.void;
    }).pipe(
      Effect.map(() => ({ ok: true as const, text: Buffer.concat(chunks).toString("utf8") })),
      Effect.catch((status) => Effect.succeed({ ok: false as const, status })),
      Effect.timeoutOrElse({
        duration: BODY_READ_TIMEOUT,
        orElse: () => Effect.succeed({ ok: false as const, status: 408 as const }),
      }),
    );
  };

  const makeRoom = (address: Address): boolean => {
    if (address.clients.size + address.opening.size < MAX_CLIENTS) return true;
    for (const [sessionId, existing] of address.clients) {
      if (
        existing.connection === undefined &&
        existing.starting === undefined &&
        existing.calls.size === 0 &&
        existing.events === undefined
      ) {
        closeClient(existing);
        address.clients.delete(sessionId);
        return true;
      }
    }
    return false;
  };

  const handle: CommandRelay["Service"]["handle"] = Effect.fn("CommandRelay.handle")(
    function* (owner, id, request) {
      const expired = HttpServerResponse.empty({ status: 404 });
      const address = owners.get(owner)?.addresses.get(id);
      if (address === undefined) return expired;
      const session = request.headers["mcp-session-id"];
      const client = session === undefined ? undefined : address.clients.get(session);
      if (request.method === "GET" || request.method === "DELETE") {
        if (session === undefined || client === undefined) return expired;
        if (request.method === "DELETE") {
          closeClient(client);
          address.clients.delete(session);
          return HttpServerResponse.empty({ status: 204 });
        }
        const events = yield* Queue.unbounded<string, Cause.Done>();
        if (client.events !== undefined) Queue.endUnsafe(client.events);
        client.events = events;
        client.listened = true;
        flushBacklog(client, events);
        const clock = yield* Clock.Clock;
        return stream(session, events, () => {
          client.lastUse = clock.currentTimeMillisUnsafe();
          if (client.events === events) client.events = undefined;
        });
      }
      if (request.method !== "POST") return HttpServerResponse.empty({ status: 405 });
      const body = yield* readBody(request);
      if (!body.ok) return HttpServerResponse.empty({ status: body.status });
      if (address.closed) return expired;
      const message = Option.getOrUndefined(parseMessage(body.text));
      if (message === undefined) return HttpServerResponse.empty({ status: 400 });
      if (session !== undefined)
        return client === undefined || client.closed
          ? expired
          : yield* post(address, session, client, message);
      // Nothing would tell two clients apart without a session, so agents fall back to `initialize`.
      if (message.method === "server/discover")
        return HttpServerResponse.jsonUnsafe(failure(message.id, "Method not found", -32601));
      if (message.method !== "initialize" || message.id == null)
        return HttpServerResponse.empty({ status: 400 });
      if (!makeRoom(address)) return HttpServerResponse.empty({ status: 429 });
      const opened = yield* openClient(address, message);
      if (address.closed) return expired;
      if (!makeRoom(address)) return HttpServerResponse.empty({ status: 429 });
      const key = NodeCrypto.randomUUID();
      if (opened.handshake === undefined) {
        address.opening.add(opened);
        const outcome = yield* Effect.result(
          running(address, opened).pipe(
            Effect.onInterrupt(() => Effect.sync(() => closeClient(opened))),
            Effect.ensuring(Effect.sync(() => address.opening.delete(opened))),
          ),
        );
        if (address.closed || opened.closed) {
          closeClient(opened);
          return expired;
        }
        if (outcome._tag === "Failure")
          return HttpServerResponse.jsonUnsafe(failure(message.id, outcome.failure.message));
        address.clients.set(key, opened);
      } else {
        address.clients.set(key, opened);
        if (opened.live) run(Effect.ignore(running(address, opened)));
      }
      return HttpServerResponse.jsonUnsafe(
        { jsonrpc: "2.0", id: message.id, result: opened.handshake },
        { headers: { "mcp-session-id": key } },
      );
    },
  );

  /** Stops processes nobody needs. Their client keeps its session, so a later call starts them again. */
  const sweep = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const { addresses } of owners.values()) {
      for (const { clients } of addresses.values()) {
        const newest = [...clients.values()].at(-1);
        for (const [sessionId, client] of clients) {
          if (client.calls.size > 0 || client.live) continue;
          if (client.connection !== undefined) {
            if (client.used && client.events !== undefined) continue;
            const limit =
              !client.used || client.listened
                ? IDLE_MS
                : client === newest
                  ? Infinity
                  : QUIET_CLIENT_IDLE_MS;
            if (now - client.lastUse < limit) continue;
            client.connection.close();
            client.connection = undefined;
          }
          if (
            client !== newest &&
            client.starting === undefined &&
            client.events === undefined &&
            now - client.lastUse >= QUIET_CLIENT_IDLE_MS
          ) {
            closeClient(client);
            clients.delete(sessionId);
          }
        }
      }
    }
  });
  yield* Effect.sleep(SWEEP).pipe(Effect.andThen(sweep), Effect.forever, Effect.forkIn(scope));
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const id of owners.keys()) closeOwner(id);
    }),
  );
  // Lists too old to use, from servers and keys that are gone.
  yield* Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const name of yield* fs.readDirectory(directory)) {
      const file = path.join(directory, name);
      const modified = Option.getOrUndefined((yield* fs.stat(file)).mtime)?.getTime() ?? now;
      if (now - modified > CATALOG_MAX_AGE_MS) yield* fs.remove(file, { force: true });
    }
  }).pipe(Effect.ignore, Effect.forkIn(scope));

  return CommandRelay.of({
    handle,
    close: (threadId, providerSessionId) =>
      Effect.sync(() => {
        for (const [id, owner] of owners)
          if (owner.threadId === threadId && (providerSessionId ?? id) === id) closeOwner(id);
      }),
    countTools: Effect.fn("CommandRelay.countTools")(function* (name, transport) {
      // What every agent gets: without the credentials this server itself runs with.
      const agent = yield* mergeProviderInstanceEnvironment(undefined, hostEnvironment);
      const environment = { ...agent, ...mcpServerVariableRecord(transport.env) };
      const server = { name, transport, cwd: home, environment };
      const secrets = secretsOf(transport, environment).filter((secret) => secret !== "");
      return yield* Effect.acquireUseRelease(
        connect(server, secrets, () => {}),
        (connection) =>
          Effect.gen(function* () {
            const handshake = yield* greet(connection, server, secrets, {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "SSHCode", version: "1" },
            });
            connection.send({ jsonrpc: "2.0", method: "notifications/initialized" });
            if (!offers(handshake, "tools")) return 0;
            let count = 0;
            let params: Fields = {};
            for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
              const { result, error } = yield* connection.ask({
                jsonrpc: "2.0",
                id: nextId(),
                method: "tools/list",
                params,
              });
              if (result === undefined || !Array.isArray(result.tools))
                return yield* new CommandServerError({
                  message: `The MCP server "${name}" could not list its tools: ${redact(String(error?.message ?? "no reason given"), secrets, transport.env)}`,
                });
              count += result.tools.length;
              if (typeof result.nextCursor !== "string") return count;
              params = { cursor: result.nextCursor };
            }
            return yield* new CommandServerError({
              message: `The MCP server "${name}" never finished listing its tools.`,
            });
          }).pipe(
            Effect.timeoutOrElse({
              duration: START_TIMEOUT,
              orElse: () =>
                Effect.fail(
                  new CommandServerError({
                    message: `The MCP server "${name}" did not finish within 60 seconds.`,
                  }),
                ),
            }),
          ),
        // A slot is free only once the process and its children have stopped.
        (connection) => Effect.andThen(Effect.sync(connection.close), connection.stopped),
      );
    }),
    relay: Effect.fn("CommandRelay.relay")(function* (session, host, projectId) {
      const { tools, threadId, providerSessionId } = session;
      if (tools === undefined) return session;
      for (const [id, owner] of owners)
        if (owner.threadId === threadId && id !== providerSessionId) closeOwner(id);
      const owner = owners.get(providerSessionId) ?? {
        threadId,
        tools: tools.fingerprint,
        addresses: new Map<string, Address>(),
      };
      const kept = new Set<string>();
      const servers = tools.servers.map((server) => {
        const { name, transport } = server;
        if (
          transport.type !== "stdio" ||
          transport.eager === true ||
          // Starts with a one-use key grant that belongs to the process the agent starts.
          transport.env.some((variable) => variable.name === "SSHCODE_MCP_LAUNCH")
        )
          return server;
        const own = mcpServerVariableRecord(transport.env);
        const environment = { ...host.environment, ...own, [CHAT_ID_ENV]: threadId };
        const lasting = Object.entries(environment)
          .filter(
            ([key, value]) =>
              value !== undefined && !CHAT_VARIABLE.test(key) && !value.includes(threadId),
          )
          .toSorted(([left], [right]) => (left < right ? -1 : 1));
        const catalogKey = digest([
          session.providerInstanceId,
          projectId,
          name,
          transport,
          lasting,
        ]);
        // The same for equal settings: some agents are given their servers again every turn.
        const id = digest([catalogKey, host.cwd]);
        kept.add(id);
        if (!owner.addresses.has(id))
          owner.addresses.set(id, {
            server: { name, transport, cwd: host.cwd, environment },
            secrets: [
              session.authorizationHeader.replace(/^Bearer /, ""),
              ...secretsOf(transport, environment),
            ].filter((secret) => secret !== ""),
            catalogKey,
            clients: new Map(),
            opening: new Set(),
            closed: false,
          });
        return {
          name,
          transport: {
            type: "http" as const,
            url: `${session.endpoint}${RELAY_PATH.slice("/mcp".length)}/${id}`,
            headers: [
              { name: "Authorization", value: session.authorizationHeader, sensitive: true },
            ],
          },
        };
      });
      owner.tools = tools.fingerprint;
      for (const [id, address] of owner.addresses) {
        if (kept.has(id)) continue;
        closeAddress(address);
        owner.addresses.delete(id);
      }
      if (owner.addresses.size > 0) owners.set(providerSessionId, owner);
      else owners.delete(providerSessionId);
      return { ...session, tools: { ...tools, servers } };
    }),
  });
});

export const layer = Layer.effect(CommandRelay, make);

/** The addresses `relay` hands out. Only the session that got one may use it, from this computer. */
export const layerRoute = registerRoute(
  "mcpCommandRelay",
  "*",
  `${RELAY_PATH}/:address`,
  Effect.fn("CommandRelay.route")(function* (request) {
    const relay = yield* CommandRelay;
    const registry = yield* McpSessionRegistry.McpSessionRegistry;
    const provenance = httpRequestProvenance(request);
    if (
      provenance.origin !== undefined ||
      request.headers["sec-fetch-site"] !== undefined ||
      request.headers["sec-fetch-dest"] !== undefined ||
      !isDirectLocalRequest(provenance)
    )
      return HttpServerResponse.empty({ status: 403, headers: { "cache-control": "no-store" } });
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1]?.trim() ?? "";
    const scope = yield* registry.resolve(token);
    if (scope === undefined) return HttpServerResponse.empty({ status: 401 });
    const { address = "" } = yield* HttpRouter.params;
    return yield* relay.handle(scope.thread.providerSessionId, address, request);
  }),
);
