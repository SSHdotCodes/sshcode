import type { Options, Query } from "@anthropic-ai/claude-agent-sdk";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { RELAY_PATH } from "../../mcp/CommandRelay.ts";

/**
 * Claude Code gives an MCP server that never answers 30 seconds, and starts no turn meanwhile. A
 * web server on a computer that is asleep would cost every new chat and subagent that wait. So
 * one that used it up is remembered, later sessions start without it, and it joins their running
 * session once its address answers again. Claude shows its tools from the next step on.
 */
const SILENT_AFTER = Duration.seconds(20);
const PROBE_TIMEOUT = "10 seconds";
const PROBE_EVERY = "1 minute";

type McpServers = NonNullable<Options["mcpServers"]>;

type McpSession = Pick<Query, "setMcpServers" | "mcpServerStatus">;

/** None for a command T3 starts behind an address of its own: that address always answers. */
const urlOf = (server: McpServers[string] | undefined) =>
  server !== undefined && "url" in server && !server.url.includes(`${RELAY_PATH}/`)
    ? server.url
    : undefined;

/**
 * Any answer will do, also a refusal: no key is sent. It is an MCP request, since a proxy can
 * answer everything else for a server that is gone.
 */
const knock = (url: string, signal: AbortSignal) =>
  // @effect-diagnostics-next-line globalFetch:off -- Only whether any answer comes back matters.
  fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    signal,
  }).then((response) => response.body?.cancel());

const answers = (url: string) =>
  Effect.tryPromise((signal) => knock(url, signal)).pipe(
    Effect.timeout(PROBE_TIMEOUT),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

export const makeSilentMcpServers = () => {
  const silent = new Set<string>();
  const isSilent = (server: McpServers[string]) => silent.has(urlOf(server) ?? "");

  /** Remembers the servers a slow registration waited for in vain. */
  const learn = (session: McpSession, servers: McpServers, took: Duration.Duration) =>
    Duration.isLessThan(took, SILENT_AFTER)
      ? Effect.void
      : Effect.tryPromise(() => session.mcpServerStatus()).pipe(
          Effect.timeout("2 seconds"),
          Effect.map((statuses) => {
            for (const { name, error } of statuses) {
              const url = urlOf(servers[name]);
              if (name !== "t3-code" && url !== undefined && /tim(?:ed|e) ?out/i.test(error ?? ""))
                silent.add(url);
            }
          }),
          Effect.ignore,
        );

  /** Adds the servers the session started without (`later`), each as soon as it answers. */
  const join = Effect.fn("silentMcpServers.join")(function* (
    session: McpSession,
    servers: McpServers,
    later: ReadonlyArray<string>,
  ) {
    const waiting = new Set(later);
    while (waiting.size > 0) {
      const back = yield* Effect.filter([...waiting], (name) => answers(urlOf(servers[name])!), {
        concurrency: "unbounded",
      });
      if (back.length > 0) {
        for (const name of back) waiting.delete(name);
        const joined = Object.fromEntries(
          Object.entries(servers).filter(([name]) => !waiting.has(name)),
        );
        const [took] = yield* Effect.tryPromise(() => session.setMcpServers(joined)).pipe(
          Effect.ignore,
          Effect.timed,
        );
        // An address can answer while its MCP server still does not.
        if (Duration.isLessThan(took, SILENT_AFTER))
          for (const name of back) silent.delete(urlOf(servers[name])!);
      }
      if (waiting.size > 0) yield* Effect.sleep(PROBE_EVERY);
    }
  });

  return {
    /** The servers to start with, and the names of the ones to add later. */
    split: (servers: McpServers) => ({
      now: Object.fromEntries(Object.entries(servers).filter(([, server]) => !isSilent(server))),
      later: Object.keys(servers).filter((name) => isSilent(servers[name]!)),
    }),
    learn,
    join,
  };
};
