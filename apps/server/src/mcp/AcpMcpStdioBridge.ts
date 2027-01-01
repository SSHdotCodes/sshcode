// The bridge relays opaque JSON-RPC lines verbatim; schema-decoding foreign
// payloads here would reject traffic it must pass through untouched.
// @effect-diagnostics preferSchemaOverJson:off

import * as NodeStream from "@effect/platform-node/NodeStream";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import {
  discardResponseBody,
  type McpHttpResponse,
  responsePayloads,
} from "@t3tools/shared/mcpResponsePayloads";

import { loopbackFetch } from "./loopbackFetch.ts";

/**
 * Stdio-to-HTTP bridge for T3's MCP endpoint.
 *
 * ACP agents must support stdio MCP servers, while optional http/sse support
 * is unevenly implemented. `sshcode acp-mcp-bridge` runs as the stdio MCP server an
 * ACP agent spawns and forwards each JSON-RPC line to T3's authenticated
 * streamable-HTTP endpoint: single JSON responses and SSE streams are written
 * back as newline-delimited JSON-RPC, notification acknowledgements (202/204)
 * produce no output, and the `mcp-session-id` / negotiated protocol version
 * are replayed on subsequent requests.
 *
 * This entry sits on the ACP first-message critical path (bin.ts fast-paths
 * it before the CLI graph), so it imports only effect core and the Node stream adapter; keep the
 * import list lean when changing it.
 */

export class AcpMcpBridgeError extends Error {
  readonly _tag = "AcpMcpBridgeError";
}

const bridgeError = (cause: unknown): AcpMcpBridgeError =>
  cause instanceof AcpMcpBridgeError
    ? cause
    : new AcpMcpBridgeError(cause instanceof Error ? cause.message : String(cause), { cause });

// The connection can break after a write commits but before its reply arrives.
const NO_TOOL_REPLY = "No tool reply. Check what went through before trying again.";
const exchangeError = (method: unknown) =>
  method === "tools/call"
    ? (cause: unknown) => new AcpMcpBridgeError(NO_TOOL_REPLY, { cause })
    : bridgeError;

// Node's HTTP client rejects directly. fetch wraps the same socket error.
// Only classify the initial request here. Resets and reply errors can follow a write.
const requestError = (method: unknown) => (cause: unknown) => {
  const failure = cause instanceof Error ? (cause.cause ?? cause) : cause;
  if (method === "tools/call" && failure && typeof failure === "object" && "code" in failure) {
    switch (failure.code) {
      case "ECONNREFUSED":
      case "EHOSTUNREACH":
      case "ENETUNREACH":
      case "ENOTFOUND":
      case "EAI_AGAIN":
      case "UND_ERR_CONNECT_TIMEOUT":
        return new AcpMcpBridgeError("Could not connect to the MCP server.", { cause });
    }
  }
  return exchangeError(method)(cause);
};

const httpFailure = (target: string, status: number, method: unknown) =>
  `${target} responded with HTTP ${status}.` +
  (method === "tools/call" && status >= 500 ? ` ${NO_TOOL_REPLY}` : "");

type FetchImplementation = (url: string, init?: RequestInit) => Promise<McpHttpResponse>;

/** T3's own endpoint is plain HTTP on this computer; a user's server can be anywhere. */
const fetchFor = (endpoint: string, authorization: string): FetchImplementation =>
  authorization !== "" && endpoint.startsWith("http://127.0.0.1:") ? loopbackFetch : fetch;

interface JsonRpcEnvelope {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly jsonrpc?: string;
  readonly params?: unknown;
  readonly error?: unknown;
  readonly result?: unknown;
}

const MCP_PROTOCOL_VERSION = "2025-06-18";

const isHandshake = (method: unknown) =>
  method === "initialize" || method === "notifications/initialized";

// Allow a cold command server as long as CommandRelay does. A tool itself may
// wait for the user, a job or another agent, with no limit on that work.
const boundDiscovery =
  (method: unknown) =>
  <A>(exchange: Effect.Effect<A, AcpMcpBridgeError>) =>
    isHandshake(method) ||
    method === "tools/list" ||
    method === "prompts/list" ||
    method === "resources/list" ||
    method === "resources/templates/list"
      ? exchange.pipe(
          Effect.timeoutOrElse({
            duration: "60 seconds",
            orElse: () =>
              Effect.fail(
                new AcpMcpBridgeError(
                  `The MCP server did not answer ${method} within 60 seconds. Try connecting again.`,
                ),
              ),
          }),
        )
      : exchange;

export interface AcpMcpStdioBridgeOptions {
  readonly endpoint: string;
  /** T3's credential, or empty when bridging a user's own server. */
  readonly authorization: string;
  /** A user's HTTP MCP server's configured headers (`T3_ACP_MCP_HEADERS`). */
  readonly headers?: Readonly<Record<string, string>>;
  readonly input: NodeJS.ReadableStream;
  /** A live agent closes its input to shut down. A finite batch still reads all its replies. */
  readonly shutdownOnEof?: boolean;
  readonly output: { write(chunk: string): unknown };
  readonly fetchImplementation?: FetchImplementation;
}

function asEnvelope(value: unknown): JsonRpcEnvelope | null {
  return typeof value === "object" && value !== null ? (value as JsonRpcEnvelope) : null;
}

function protocolVersionOf(entry: unknown): string | null {
  const result = asEnvelope(entry)?.result;
  const version =
    typeof result === "object" && result !== null
      ? (result as { readonly protocolVersion?: unknown }).protocolVersion
      : undefined;
  return typeof version === "string" && version.length > 0 ? version : null;
}

function replyToServerRequest(envelope: JsonRpcEnvelope) {
  return envelope.method === "ping"
    ? { jsonrpc: "2.0", id: envelope.id, result: {} }
    : { jsonrpc: "2.0", id: envelope.id, error: { code: -32601, message: "Method not found" } };
}

// A POST's reply ends the exchange even if its event stream stays open. A request
// in the other direction can use the same id, so only a result or error counts.
// Some servers give a number back as text, which some agents accept.
const readExchange = Effect.fnUntraced(function* (
  response: McpHttpResponse,
  request: JsonRpcEnvelope,
  receive: (entry: unknown) => Effect.Effect<void, AcpMcpBridgeError>,
) {
  const expectsReply = request.id !== undefined && typeof request.method === "string";
  let reply: JsonRpcEnvelope | undefined;
  yield* responsePayloads(response, exchangeError(request.method)).pipe(
    Stream.runForEachWhile((payload) =>
      Effect.gen(function* () {
        for (const entry of Array.isArray(payload) ? payload : [payload]) {
          yield* receive(entry);
          const message = asEnvelope(entry);
          if (
            expectsReply &&
            message &&
            String(message.id) === String(request.id) &&
            message.method === undefined &&
            ("result" in message || "error" in message)
          ) {
            reply = message;
          }
        }
        return reply === undefined;
      }),
    ),
  );
  if (expectsReply && !reply) {
    return yield* Effect.fail(
      new AcpMcpBridgeError(
        request.method === "tools/call"
          ? NO_TOOL_REPLY
          : "The server closed the connection without answering.",
      ),
    );
  }
  return reply;
});

export interface AcpMcpToolCallOptions {
  readonly endpoint: string;
  readonly authorization: string;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly fetchImplementation?: FetchImplementation;
}

/**
 * Call one MCP tool through a fresh authenticated HTTP session.
 *
 * This is the terminal fallback for ACP agents that accept `mcpServers` in
 * `session/new` but fail to expose those tools to their model. Compliant ACP
 * agents continue to use the stdio bridge above.
 */
export function callAcpMcpTool(
  options: AcpMcpToolCallOptions,
): Effect.Effect<unknown, AcpMcpBridgeError> {
  const fetchImplementation =
    options.fetchImplementation ?? fetchFor(options.endpoint, options.authorization);
  return Effect.gen(function* () {
    // The bridge is single-fibered at creation time; concurrent sends only
    // read these after the sequential handshake, so plain locals suffice.
    let sessionId: string | null = null;
    let protocolVersion: string | null = null;

    const send = (
      message: JsonRpcEnvelope,
    ): Effect.Effect<JsonRpcEnvelope | undefined, AcpMcpBridgeError> =>
      Effect.gen(function* () {
        const response = yield* Effect.tryPromise({
          try: (signal) =>
            fetchImplementation(options.endpoint, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                authorization: options.authorization,
                ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
                ...(protocolVersion === null ? {} : { "mcp-protocol-version": protocolVersion }),
              },
              body: JSON.stringify(message),
              signal,
            }),
          catch: requestError(message.method),
        });
        sessionId = response.headers.get("mcp-session-id") ?? sessionId;
        if (!response.ok) {
          yield* discardResponseBody(response);
          return yield* Effect.fail(
            new AcpMcpBridgeError(
              httpFailure("SSHCode MCP endpoint", response.status, message.method),
            ),
          );
        }
        return yield* readExchange(response, message, (payload) => {
          protocolVersion = protocolVersionOf(payload) ?? protocolVersion;
          const envelope = asEnvelope(payload);
          if (envelope?.id !== undefined && typeof envelope.method === "string") {
            return send(replyToServerRequest(envelope)).pipe(Effect.asVoid);
          }
          return Effect.void;
        });
      }).pipe(boundDiscovery(message.method));

    const initialized = yield* send({
      jsonrpc: "2.0",
      id: "t3-acp-cli-initialize",
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "t3-code-acp-cli", version: "0.0.0" },
      },
    });
    if (initialized === undefined || initialized.error !== undefined) {
      return yield* Effect.fail(
        new AcpMcpBridgeError("SSHCode MCP endpoint rejected initialization."),
      );
    }
    yield* send({ jsonrpc: "2.0", method: "notifications/initialized" });

    const envelope = yield* send({
      jsonrpc: "2.0",
      id: "t3-acp-cli-tool-call",
      method: "tools/call",
      params: { name: options.tool, arguments: options.arguments },
    });
    if (envelope === undefined || envelope.error !== undefined) {
      const error = envelope?.error;
      const message =
        typeof error === "object" &&
        error !== null &&
        "message" in error &&
        typeof error.message === "string"
          ? error.message
          : "SSHCode MCP tool call failed.";
      return yield* Effect.fail(new AcpMcpBridgeError(message));
    }
    return envelope.result;
  });
}

export function runAcpMcpStdioBridge(options: AcpMcpStdioBridgeOptions): Effect.Effect<void> {
  const fetchImplementation =
    options.fetchImplementation ?? fetchFor(options.endpoint, options.authorization);
  const identity = {
    ...options.headers,
    ...(options.authorization === "" ? {} : { authorization: options.authorization }),
  };
  // Agents read these errors, so a user's own server is not called SSHCode's.
  const target = options.authorization === "" ? "The MCP server" : "T3 Code MCP endpoint";
  return Effect.gen(function* () {
    // Dispatch happens synchronously on the single stream fiber, so plain
    // locals carry the shared session state; forwards mutate them in
    // completion order exactly like the wire does.
    type Session = {
      id: string | null;
      version: string | null;
      pending: number;
      retired: boolean;
      deleting: boolean;
      failed?: boolean;
    };
    let session: Session = { id: null, version: null, pending: 0, retired: false, deleting: false };
    const running = new Set<Fiber.Fiber<void>>();

    const writeMessage = (message: unknown): Effect.Effect<void> =>
      Effect.sync(() => {
        options.output.write(`${JSON.stringify(message)}\n`);
      });

    const respondWithError = (
      requestId: unknown,
      message: string,
      code = -32603,
    ): Effect.Effect<void> =>
      writeMessage({
        jsonrpc: "2.0",
        id: requestId ?? null,
        error: { code, message },
      });

    const retire = (owner: Session): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (!owner.retired || owner.pending !== 0 || owner.id === null || owner.deleting) return;
        owner.deleting = true;
        yield* Effect.tryPromise((signal) =>
          fetchImplementation(options.endpoint, {
            method: "DELETE",
            signal,
            headers: {
              ...identity,
              "mcp-session-id": owner.id!,
              ...(owner.version === null ? {} : { "mcp-protocol-version": owner.version }),
            },
          }).then((response) => response.body?.cancel()),
        ).pipe(Effect.interruptible, Effect.timeout("2 seconds"), Effect.ignore);
      });

    const forward = (line: string, envelope: JsonRpcEnvelope): Effect.Effect<void> =>
      Effect.gen(function* () {
        // A client can open a new MCP session over this same process: Kimi CLI does
        // for every tool call. The endpoint rejects an initialize that carries the
        // old session id (HTTP 400), so end that session and start a fresh one.
        if (envelope.method === "initialize") {
          const previous = session;
          previous.retired = true;
          session = { id: null, version: null, pending: 0, retired: false, deleting: false };
          yield* retire(previous);
        }
        const owner = session;
        if (owner.failed && envelope.method !== undefined) {
          if (envelope.id === undefined) return;
          return yield* respondWithError(
            envelope.id,
            "The MCP session did not start. Request not sent. Reconnect and try again.",
          );
        }
        owner.pending += 1;
        yield* Effect.gen(function* () {
          const response = yield* Effect.tryPromise({
            try: (signal) =>
              fetchImplementation(options.endpoint, {
                method: "POST",
                headers: {
                  ...identity,
                  "content-type": "application/json",
                  accept: "application/json, text/event-stream",
                  ...(owner.id === null ? {} : { "mcp-session-id": owner.id }),
                  ...(owner.version === null ? {} : { "mcp-protocol-version": owner.version }),
                },
                body: line,
                signal,
              }),
            catch: requestError(envelope.method),
          });
          owner.id = response.headers.get("mcp-session-id") ?? owner.id;
          if (!response.ok) {
            if (envelope.method === "initialize") owner.failed = true;
            if (envelope.id !== undefined) {
              yield* respondWithError(
                envelope.id,
                httpFailure(target, response.status, envelope.method),
              );
            }
            return yield* discardResponseBody(response);
          }
          const reply = yield* readExchange(response, envelope, (entry) => {
            owner.version = protocolVersionOf(entry) ?? owner.version;
            return writeMessage(entry);
          });
          if (envelope.method === "initialize" && (reply?.error ?? null) !== null)
            owner.failed = true;
        }).pipe(
          boundDiscovery(envelope.method),
          Effect.onError(() =>
            Effect.sync(() => {
              if (envelope.method === "initialize") owner.failed = true;
            }),
          ),
          Effect.ensuring(
            Effect.gen(function* () {
              owner.pending -= 1;
              yield* retire(owner);
            }),
          ),
        );
      }).pipe(
        Effect.catchCause((cause) => {
          if (envelope.id === undefined || Cause.hasInterruptsOnly(cause)) return Effect.void;
          const error = Cause.squash(cause);
          if (envelope.method === "tools/call" && error instanceof AcpMcpBridgeError)
            return respondWithError(envelope.id, error.message);
          return respondWithError(
            envelope.id,
            `${options.authorization === "" ? "The MCP server could not be reached" : "SSHCode MCP bridge request failed"}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }),
      );

    // Only session establishment is ordered; client responses to
    // server-initiated SSE requests must bypass the barrier or they would
    // deadlock the still-open HTTP exchange, and normal MCP calls stay
    // concurrent after initialization.
    let sessionBarrier: Effect.Effect<void> = Effect.void;
    let sessionBarrierPending = false;

    const launch = (task: Effect.Effect<void>): Effect.Effect<void> =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(task);
        running.add(fiber);
        yield* Effect.forkChild(
          Fiber.await(fiber).pipe(
            Effect.andThen(
              Effect.sync(() => {
                running.delete(fiber);
              }),
            ),
          ),
        );
      });

    const dispatch = (line: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (line.trim().length === 0) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return yield* respondWithError(null, "Parse error", -32700);
        }
        const envelope = asEnvelope(parsed);
        if (envelope === null) return;
        const isResponse =
          envelope.id !== undefined && ("result" in envelope || "error" in envelope);
        if (isResponse) {
          return yield* launch(forward(line, envelope));
        }
        if (isHandshake(envelope.method)) {
          const prior = sessionBarrier;
          const fiber = yield* Effect.forkChild(
            prior.pipe(Effect.andThen(forward(line, envelope))),
          );
          running.add(fiber);
          const barrier = Fiber.await(fiber).pipe(Effect.asVoid);
          sessionBarrier = barrier;
          sessionBarrierPending = true;
          yield* Effect.forkChild(
            Fiber.await(fiber).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  running.delete(fiber);
                  if (sessionBarrier === barrier) sessionBarrierPending = false;
                }),
              ),
            ),
          );
          return;
        }
        const task = sessionBarrierPending
          ? sessionBarrier.pipe(Effect.andThen(forward(line, envelope)))
          : forward(line, envelope);
        return yield* launch(task);
      });

    // Split only wire line endings; Unicode separators inside JSON strings stay intact.
    // The Node adapter also cancels a pending read when the bridge is interrupted.
    yield* NodeStream.fromReadable<Uint8Array | string, AcpMcpBridgeError>({
      evaluate: () => options.input,
      onError: bridgeError,
    }).pipe(
      Stream.map((chunk) => (typeof chunk === "string" ? Buffer.from(chunk) : chunk)),
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach(dispatch),
      Effect.catchCause(() => Effect.void),
    );
    // Let replies already on their way drain. Once the agent has gone, cancel
    // outstanding HTTP requests, including tools that would otherwise wait forever.
    const drain = Fiber.awaitAll(running);
    if (options.shutdownOnEof) {
      yield* drain.pipe(
        Effect.timeoutOrElse({
          duration: "2 seconds",
          orElse: () => Fiber.interruptAll(running),
        }),
      );
    } else yield* drain;
  });
}

/** Terminal fallback output is model-facing, unlike the opaque stdio transport. */
export async function renderAcpMcpToolResult(result: unknown): Promise<string> {
  if (typeof result !== "object" || result === null || Array.isArray(result))
    return JSON.stringify(result) ?? String(result);
  const { content, structuredContent, isError, ...supplemental } = result as Record<
    string,
    unknown
  >;
  const lines: Array<string> = [];
  if (typeof isError === "boolean") lines.push(`isError: ${isError}`);
  const jsonIdentity = (value: unknown) =>
    JSON.stringify(value, (_key, entry: unknown) =>
      typeof entry === "object" && entry !== null && !Array.isArray(entry)
        ? Object.fromEntries(
            Object.entries(entry).sort(([left], [right]) => left.localeCompare(right)),
          )
        : entry,
    );
  const structuredIdentity = jsonIdentity(structuredContent);
  const seenText = new Set<string>();
  let structuredPrinted = false;
  let imageDirectory: string | undefined;
  for (const entry of Array.isArray(content) ? content : []) {
    if (typeof entry !== "object" || entry === null) {
      lines.push(JSON.stringify(entry));
      continue;
    }
    const block = entry as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") {
      if (seenText.has(block.text)) continue;
      seenText.add(block.text);
      let duplicatesStructured = false;
      try {
        duplicatesStructured =
          structuredContent !== undefined &&
          jsonIdentity(JSON.parse(block.text)) === structuredIdentity;
      } catch {
        // Supplemental prose is independent of the structured result.
      }
      if (!duplicatesStructured || !structuredPrinted) lines.push(block.text);
      structuredPrinted ||= duplicatesStructured;
    } else if (block.type === "image" && typeof block.data === "string") {
      // Load filesystem modules only for the terminal fallback's image path,
      // keeping the stdio bridge's first-message import graph small.
      const fs = await import("node:fs/promises");
      const os = await import("node:os");
      const path = await import("node:path");
      imageDirectory ??= await fs.mkdtemp(path.join(os.tmpdir(), "t3-acp-mcp-"));
      const extension =
        block.mimeType === "image/jpeg" ? "jpg" : block.mimeType === "image/png" ? "png" : "image";
      const imagePath = path.join(imageDirectory, `image-${lines.length}.${extension}`);
      await fs.writeFile(imagePath, Buffer.from(block.data, "base64"));
      const { data: _data, ...metadata } = block;
      lines.push(JSON.stringify({ ...metadata, path: imagePath }));
    } else {
      lines.push(JSON.stringify(block));
    }
  }
  if (structuredContent !== undefined && !structuredPrinted)
    lines.push(JSON.stringify(structuredContent));
  if (Object.keys(supplemental).length > 0) lines.push(JSON.stringify(supplemental));
  return lines.join("\n");
}

/**
 * Argv runner for `sshcode acp-mcp-bridge` and `sshcode acp-mcp-call`, shared by the
 * fast-path dispatch in bin.ts and the full CLI's command handlers. Kept free
 * of heavy imports: these commands run on the ACP first-message critical path.
 */
export async function runAcpMcpCliFastPath(
  command: "acp-mcp-bridge" | "acp-mcp-call",
  args: ReadonlyArray<string>,
): Promise<void> {
  const endpoint = process.env.T3_ACP_MCP_ENDPOINT;
  const authorization = process.env.T3_ACP_MCP_AUTHORIZATION;
  if (endpoint === undefined || authorization === undefined) {
    process.stderr.write(`${command} requires T3_ACP_MCP_ENDPOINT and T3_ACP_MCP_AUTHORIZATION.\n`);
    process.exitCode = 2;
    return;
  }
  if (command === "acp-mcp-bridge") {
    let headers: unknown = {};
    try {
      headers = JSON.parse(process.env.T3_ACP_MCP_HEADERS ?? "{}");
    } catch {
      // Rejected below with the other malformed shapes.
    }
    if (
      typeof headers !== "object" ||
      headers === null ||
      Array.isArray(headers) ||
      Object.values(headers).some((value) => typeof value !== "string")
    ) {
      process.stderr.write("T3_ACP_MCP_HEADERS must be a JSON object of strings.\n");
      process.exitCode = 2;
      return;
    }
    await Effect.runPromise(
      runAcpMcpStdioBridge({
        endpoint,
        authorization,
        headers: headers as Record<string, string>,
        input: process.stdin,
        shutdownOnEof: true,
        output: process.stdout,
      }),
    );
    return;
  }
  const [tool, argumentsJson] = args;
  if (tool === undefined || argumentsJson === undefined) {
    process.stderr.write("acp-mcp-call requires <tool> and <arguments-json>.\n");
    process.exitCode = 2;
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    process.stderr.write("acp-mcp-call arguments must be valid JSON.\n");
    process.exitCode = 2;
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    process.stderr.write("acp-mcp-call arguments must be a JSON object.\n");
    process.exitCode = 2;
    return;
  }
  const result = await Effect.runPromise(
    callAcpMcpTool({
      endpoint,
      authorization,
      tool,
      arguments: parsed as Record<string, unknown>,
    }).pipe(Effect.result),
  );
  if (result._tag === "Failure") {
    process.stderr.write(`${result.failure.message}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${await renderAcpMcpToolResult(result.success)}\n`);
}
