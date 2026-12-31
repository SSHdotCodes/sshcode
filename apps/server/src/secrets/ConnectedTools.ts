// @effect-diagnostics nodeBuiltinImport:off -- Match resolved MCP executables at the process boundary.
import * as NodeFSP from "node:fs/promises";
import type {
  ApiKeyMetadata,
  ApiKeyConnection,
  ResolvedMcpServer,
  ThreadId,
} from "@t3tools/contracts";
import { selfInvocationArgs, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { privateToolChat } from "../bots/botsRuntime.ts";
import type { ApiKeyStore } from "./ApiKeyStore.ts";
import { planTool, validateConnection, type Writer } from "./ApiKeyLedger.ts";
import { argumentDigest, destinationMatches } from "./ToolDestination.ts";
import { environmentReferenceNames } from "../mcp/mcpEnvironmentReferences.ts";

type Access = Pick<ApiKeyStore["Service"], "peer" | "list" | "resolveTool" | "gate">;
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const sameConnection = (a: ApiKeyConnection, b: ApiKeyConnection) =>
  a.device === b.device &&
  a.kind === b.kind &&
  a.tool === b.tool &&
  a.variable === b.variable &&
  a.target === b.target &&
  a.resolved === b.resolved &&
  a.argsDigest === b.argsDigest &&
  a.optionsDigest === b.optionsDigest &&
  a.baseVariable === b.baseVariable &&
  a.fileTemplate === b.fileTemplate &&
  a.providerProxy === b.providerProxy &&
  a.delivery === b.delivery;

const isActiveRow = (row: Pick<ApiKeyMetadata, "scope" | "expiresAt">, now: number) =>
  row.scope === "all" && (row.expiresAt === null || row.expiresAt > now);

export const connectionsFor = (
  keys: readonly ApiKeyMetadata[],
  device: Writer,
  kind: ApiKeyConnection["kind"],
  now: number = DateTime.toEpochMillis(DateTime.nowUnsafe()),
) => {
  if (device !== "Mac" && device !== "Remote") return [];
  return keys.flatMap((key) =>
    !isActiveRow(key, now)
      ? []
      : (key.connections ?? []).flatMap((c) =>
          c.kind === kind && c.device === device && validateConnection(c, key)
            ? [{ connection: c, name: key.name, id: key.id }]
            : [],
        ),
  );
};

export const harnessEnvironment = (
  keys: Access | undefined,
  input: ProviderHost.ChatEnvironmentInput,
  environment: NodeJS.ProcessEnv,
) =>
  Effect.gen(function* () {
    const threadId = input.threadId;
    if (
      !keys?.peer ||
      !keys.gate ||
      !keys.resolveTool ||
      !threadId ||
      !privateToolChat(threadId) ||
      planTool.test(input.driver) ||
      planTool.test(input.instanceId)
    )
      return environment;
    const clock = yield* Clock.Clock;
    const gate = keys.gate;
    const read = keys.resolveTool;
    const matches = connectionsFor(
      yield* keys.list(),
      keys.peer.machine,
      "harness",
      clock.currentTimeMillisUnsafe(),
    ).filter(({ connection: c }) => c.tool === input.driver || c.tool === input.instanceId);
    if (!matches.length) return environment;
    const result = { ...environment };
    for (const { connection: c, name, id } of matches) {
      const { base, token } = yield* Effect.tryPromise(() =>
        gate.harness(encode([threadId, input.driver, input.instanceId, id, name, c]), {
          thread: threadId,
          instance: input.instanceId,
          target: c.target,
          valid: (rows) => {
            const now = clock.currentTimeMillisUnsafe();
            return rows.some(
              (row) =>
                row.id === id &&
                row.name === name &&
                isActiveRow(row, now) &&
                row.connections?.some((binding) => sameConnection(binding, c)),
            );
          },
          use: async () => {
            if (!privateToolChat(threadId)) return;
            const value = await Effect.runPromise(read(name, c));
            return value && privateToolChat(threadId) ? Redacted.value(value) : undefined;
          },
        }),
      );
      result[c.variable] = token;
      result[c.baseVariable!] = base;
    }
    return result;
  }).pipe(Effect.orElseSucceed(() => environment));

/** The keys the owner connected to a server, or "changed" when it is no longer what they approved. */
const approvedConnections = Effect.fn("ConnectedTools.approvedConnections")(function* (
  server: ResolvedMcpServer,
  bindings: ReturnType<typeof connectionsFor>,
) {
  const hooks = bindings.filter(({ connection: c }) => c.tool === server.name);
  const t = server.transport;
  if (!hooks.length || (t.type !== "stdio" && t.oauth)) return undefined;
  const command = t.type === "stdio" ? [t.command, ...t.args] : ["@sshcode-streamable-http", t.url];
  const real =
    t.type === "stdio"
      ? yield* Effect.tryPromise(() => NodeFSP.realpath(t.command)).pipe(
          Effect.orElseSucceed(() => ""),
        )
      : undefined;
  const variables = new Set(hooks.map(({ connection }) => connection.variable));
  const extra = (t.type === "stdio" ? t.env : t.headers).filter(
    (e) => !variables.has(e.name.toUpperCase().replaceAll("-", "_")),
  );
  if (
    variables.size !== hooks.length ||
    extra.some((e) => "sensitive" in e && e.sensitive) ||
    !hooks.every(({ connection, name }) =>
      destinationMatches(connection, command, extra, name, real),
    )
  )
    return "changed" as const;
  // Only a link has to run under its own name; everything else as the file the owner approved.
  const link = real === undefined || hooks.some(({ connection }) => connection.resolved);
  return { hooks, command: link ? command : [real, ...command.slice(1)], extra };
});

/**
 * Why saved keys keep these servers out of a chat, by server name. Ends a sentence that says the
 * server is left out. Reads metadata only.
 */
export const missingKeyReasons = Effect.fn("ConnectedTools.missingKeyReasons")(function* (
  servers: readonly ResolvedMcpServer[],
  keys: Pick<Access, "peer" | "list"> | undefined,
) {
  const reasons = new Map<string, string>();
  const named = servers.map((server) => ({
    server,
    wanted: environmentReferenceNames([server]).flatMap((name) =>
      name.startsWith("key:") ? [name.slice("key:".length)] : [],
    ),
  }));
  if (!keys?.peer) {
    for (const { server, wanted } of named)
      if (wanted.length)
        reasons.set(
          server.name,
          "saved keys do not reach MCP servers here, so name an environment variable with ${NAME} instead",
        );
    return reasons;
  }
  const now = (yield* Clock.Clock).currentTimeMillisUnsafe();
  const rows = yield* keys.list();
  const bindings = connectionsFor(rows, keys.peer.machine, "mcp", now);
  for (const { server, wanted } of named) {
    const approved = yield* approvedConnections(server, bindings);
    if (approved === "changed")
      reasons.set(server.name, "its key is connected to another command, address or option");
    else if (approved === undefined && wanted.length) {
      const absent = wanted.find(
        (name) => !rows.some((row) => row.name === name && isActiveRow(row, now)),
      );
      reasons.set(
        server.name,
        absent === undefined
          ? `the key ${wanted[0]} is not connected to it. Ask an agent to connect it`
          : `there is no key ${absent} for all chats`,
      );
    }
  }
  return reasons;
});

/** Whether a chat hands this server a saved key, which only a chat may do. Reads metadata only. */
export const getsSavedKey = Effect.fn("ConnectedTools.getsSavedKey")(function* (
  server: ResolvedMcpServer,
  keys: Pick<Access, "peer" | "list"> | undefined,
) {
  if (environmentReferenceNames([server]).some((name) => name.startsWith("key:"))) return true;
  if (!keys?.peer) return false;
  const now = (yield* Clock.Clock).currentTimeMillisUnsafe();
  return connectionsFor(yield* keys.list(), keys.peer.machine, "mcp", now).some(
    ({ connection }) => connection.tool === server.name,
  );
});

/** A provider receives a one-use stream handle. Only the owner-approved executable
 * and arguments (or HTTPS endpoint) may receive the corresponding credential. */
export const connectedMcpServers = (
  servers: readonly ResolvedMcpServer[],
  keys: Access,
  thread: ThreadId,
  invocation: SelfInvocation,
) =>
  Effect.gen(function* () {
    if (!keys.peer || !keys.gate || !keys.resolveTool || !privateToolChat(thread)) return servers;
    const clock = yield* Clock.Clock;
    const bindings = connectionsFor(
      yield* keys.list(),
      keys.peer.machine,
      "mcp",
      clock.currentTimeMillisUnsafe(),
    );
    if (!bindings.length) return servers;
    const { gate, resolveTool } = keys;
    const result: ResolvedMcpServer[] = [];
    for (const server of servers) {
      const approved = yield* approvedConnections(server, bindings);
      if (approved === undefined) {
        result.push(server);
        continue;
      }
      if (approved === "changed") continue;
      const { hooks, command, extra } = approved;
      const t = server.transport;
      const valid = (rows: readonly ApiKeyMetadata[]) => {
        const now = clock.currentTimeMillisUnsafe();
        return hooks.every(({ id, name, connection }) =>
          rows.some(
            (row) =>
              row.id === id &&
              row.name === name &&
              isActiveRow(row, now) &&
              row.connections?.some((c) => sameConnection(c, connection)),
          ),
        );
      };
      const stamp = argumentDigest([encode(server), encode(hooks)]);
      const handle = yield* Effect.tryPromise(() =>
        gate.mcp(
          thread,
          async (stream) => {
            if (!privateToolChat(thread) || stream.destroyed) throw new Error();
            gate.guard(stream, { thread, valid });
            const values = await Promise.all(
              hooks.map(async ({ connection, name }) => {
                const v = await Effect.runPromise(resolveTool(name, connection));
                if (!v) throw new Error();
                return {
                  ...connection,
                  name,
                  value: Redacted.value(v),
                  ...(t.type === "stdio" && extra.length ? { publicOptions: extra } : {}),
                };
              }),
            );
            if (!privateToolChat(thread) || stream.destroyed) throw new Error();
            if (t.type === "stdio") {
              const { launchTool } = await import("../cli/connectedTool.ts");
              const shutdown = new AbortController();
              const unwatch = gate.onClose?.(() => shutdown.abort());
              try {
                await launchTool(
                  command,
                  Redacted.make(encode(values)),
                  stream,
                  undefined,
                  shutdown.signal,
                );
              } finally {
                unwatch?.();
              }
            } else {
              const { bridge } = await import("../cli/connectedMcp.ts");
              await bridge(t.url, values, extra, stream);
            }
          },
          valid,
        ),
      );
      result.push({
        name: server.name,
        transport: {
          type: "stdio",
          command: invocation.command,
          args: selfInvocationArgs(invocation, ["secret", "mcp"]),
          env: [{ name: "SSHCODE_MCP_LAUNCH", value: stamp + ":" + handle, sensitive: true }],
        },
      });
    }
    return result;
  });
