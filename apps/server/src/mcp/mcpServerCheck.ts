import {
  type McpHttpTransport,
  mcpServerVariableRecord,
  type ResolvedMcpServer,
} from "@t3tools/contracts";
import { sanitizeDiagnosticText } from "@t3tools/shared/secretText";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import { getsSavedKey, missingKeyReasons } from "../secrets/ConnectedTools.ts";
import * as CommandRelay from "./CommandRelay.ts";
import { expandEnvironmentReferences } from "./mcpEnvironmentReferences.ts";
import { makeReferenceReader } from "./mcpServerProblems.ts";

/** As long as Claude Code waits for a web server before it goes on without it. */
const HTTP_TIMEOUT = "30 seconds";
/** From here on a new chat notices the wait. */
const SLOW_MS = 5_000;
/** Per answer, counting decoded bytes even when the body is compressed or never ends. */
const MAX_REPLY_BYTES = 16 * 1024 * 1024;

class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", {
  message: Schema.String,
}) {}

const isCheckFailed = Schema.is(CheckFailed);

const Reply = Schema.Struct({
  id: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  result: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  error: Schema.optionalKey(Schema.Struct({ message: Schema.optionalKey(Schema.String) })),
});
const decodeReply = Schema.decodeUnknownOption(Schema.fromJsonString(Reply));
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

/** The answer to request `id`, sent as plain JSON or as an event of a stream that may stay open. */
async function readReply(response: Response, id: number) {
  const answer = (text: string) => {
    const reply = Option.getOrUndefined(decodeReply(text));
    return reply?.id === id ? reply : undefined;
  };
  if (!response.body) return undefined;
  const stream = response.headers.get("content-type")?.startsWith("text/event-stream");
  const decoder = new TextDecoder();
  let bytes = 0;
  let buffer = "";
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_REPLY_BYTES)
      throw new CheckFailed({ message: "Its answer was too large to check." });
    // Look only at the new text and any separator that may straddle the boundary.
    const from = Math.max(0, buffer.length - 3);
    buffer += decoder.decode(chunk, { stream: true });
    if (!stream || !/\r?\n\r?\n/.test(buffer.slice(from))) continue;
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop() ?? "";
    for (const event of events) {
      const data = event.split(/\r?\n/).flatMap((line) => /^data: ?(.*)$/.exec(line)?.[1] ?? []);
      const found = answer(data.join("\n"));
      if (found !== undefined) return found;
    }
  }
  return stream ? undefined : answer(buffer + decoder.decode());
}

const unreachable = (cause: unknown) => {
  const { code } = (cause instanceof Error && (cause.cause as { code?: unknown })) || {};
  return code === "ECONNREFUSED" || code === "EHOSTUNREACH" || code === "ETIMEDOUT"
    ? "Nothing answers at this address."
    : code === "ENOTFOUND" || code === "EAI_AGAIN"
      ? "This address does not exist, or this computer is offline."
      : `It could not be reached${typeof code === "string" ? ` (${code})` : ""}.`;
};

/** A server's own words can repeat the key it was sent. */
const withoutValues = (text: string, transport: McpHttpTransport) =>
  sanitizeDiagnosticText(
    transport.headers.reduce(
      (current, { value }) => (value.length > 3 ? current.replaceAll(value, "…") : current),
      text,
    ),
  );

/** Counts the tools a web server offers, with one short session of its own. */
const countHttpTools = (transport: McpHttpTransport) =>
  Effect.tryPromise({
    try: async (signal) => {
      const session: Record<string, string> = {};
      const send = (method: "POST" | "DELETE", message?: object) =>
        // @effect-diagnostics-next-line globalFetch:off -- One exchange that ends with its signal.
        fetch(transport.url, {
          method,
          // The saved headers and session belong only to the configured endpoint.
          redirect: "manual",
          headers: {
            ...mcpServerVariableRecord(transport.headers),
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...session,
          },
          ...(message ? { body: encodeJson({ jsonrpc: "2.0", ...message }) } : {}),
          // Nobody waits long for a server to forget its session.
          signal: method === "DELETE" ? AbortSignal.timeout(2_000) : signal,
        });
      const post = async (message: object) => {
        const response = await send("POST", message).catch((cause) => {
          throw new CheckFailed({ message: unreachable(cause) });
        });
        if (response.status === 401 || response.status === 403) {
          await response.body?.cancel();
          throw new CheckFailed({
            message: transport.headers.some(({ name }) => /auth|key|token/i.test(name))
              ? `It refuses the key in its headers (${response.status}).`
              : "It asks for a sign-in. Each agent signs in on its own.",
          });
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new CheckFailed({ message: `It answered with error ${response.status}.` });
        }
        return response;
      };
      const ask = async (id: number, method: string, params: object) => {
        const response = await post({ id, method, params });
        if (method === "initialize") {
          const sessionId = response.headers.get("mcp-session-id");
          if (sessionId !== null) session["mcp-session-id"] = sessionId;
        }
        const reply = await readReply(response, id);
        if (reply?.result === undefined)
          throw new CheckFailed({
            message: reply?.error?.message
              ? `It refused: ${withoutValues(reply.error.message, transport).slice(0, 200)}`
              : "It answered, but not as an MCP server.",
          });
        return reply.result;
      };
      try {
        const { protocolVersion, capabilities } = await ask(1, "initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "SSHCode", version: "1" },
        });
        if (
          typeof protocolVersion !== "string" ||
          typeof capabilities !== "object" ||
          capabilities === null
        )
          throw new CheckFailed({ message: "It answered, but not as an MCP server." });
        session["mcp-protocol-version"] = protocolVersion;
        const ready = await post({ method: "notifications/initialized" });
        await ready.body?.cancel();
        if (!("tools" in capabilities)) return 0;
        let count = 0;
        let params = {};
        for (let page = 0; page < CommandRelay.MAX_LIST_PAGES; page += 1) {
          const { tools, nextCursor } = await ask(2 + page, "tools/list", params);
          if (!Array.isArray(tools))
            throw new CheckFailed({ message: "It did not send a list of tools." });
          count += tools.length;
          if (typeof nextCursor !== "string") return count;
          params = { cursor: nextCursor };
        }
        throw new CheckFailed({ message: "Its list of tools did not end." });
      } finally {
        if (session["mcp-session-id"] !== undefined)
          await send("DELETE")
            .then((ended) => ended.body?.cancel())
            .catch(() => {});
      }
    },
    catch: (cause) =>
      isCheckFailed(cause) ? cause : new CheckFailed({ message: unreachable(cause) }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: HTTP_TIMEOUT,
      orElse: () => Effect.fail(new CheckFailed({ message: "No answer within 30 seconds." })),
    }),
  );

/**
 * Starts one saved server the way a chat does, counts its tools and stops it again, so Settings can
 * say which servers work.
 */
export const make = Effect.gen(function* () {
  const relay = yield* Effect.serviceOption(CommandRelay.CommandRelay);
  const keys = Option.getOrUndefined(yield* Effect.serviceOption(ApiKeyStore.ApiKeyStore));
  const readReferences = yield* makeReferenceReader;

  const countTools = ({ name, transport }: ResolvedMcpServer) =>
    transport.type === "http"
      ? countHttpTools(transport)
      : Option.match(relay, {
          onNone: () => new CheckFailed({ message: "Commands can't be started here." }),
          onSome: (commands) =>
            commands.countTools(name, transport).pipe(
              // The row already says which server this is about.
              Effect.mapError(
                ({ message }) =>
                  new CheckFailed({ message: message.replace(`The MCP server "${name}"`, "It") }),
              ),
            ),
        });

  return Effect.fn("mcpServerCheck")(function* (
    saved: ResolvedMcpServer & { readonly enabled: boolean },
  ) {
    // Another window may have switched it off while the request was on its way.
    if (!saved.enabled) return { works: null, text: "This server is off." };
    const reason = (yield* missingKeyReasons([saved], keys).pipe(
      Effect.orElseSucceed(() => new Map<string, string>()),
    )).get(saved.name);
    const { servers, leftOut } = expandEnvironmentReferences(
      [saved],
      yield* readReferences([saved]),
    );
    const server = servers[0];
    if (reason !== undefined || server === undefined)
      return { works: false, text: `Not loaded: ${reason ?? leftOut[0]?.reason}.` };
    if (yield* getsSavedKey(saved, keys).pipe(Effect.orElseSucceed(() => true)))
      return { works: null, text: "Can't be checked here: its saved key is only given to chats." };
    const [took, tools] = yield* Effect.timed(Effect.result(countTools(server)));
    if (tools._tag === "Failure") return { works: false, text: tools.failure.message };
    const ms = Duration.toMillis(took);
    const slow = ms < SLOW_MS ? "" : ` It took ${Math.round(ms / 1000)} seconds to answer.`;
    return {
      works: true,
      text:
        tools.success === 0
          ? `Works, but offers no tools.${slow}`
          : `Works. ${tools.success} ${tools.success === 1 ? "tool" : "tools"}.${slow}`,
    };
  });
});
