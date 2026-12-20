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

type Access = Pick<ApiKeyStore["Service"], "peer" | "list" | "resolveTool" | "gate">;
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const sameConnection = (a: ApiKeyConnection, b: ApiKeyConnection) =>
  a.device === b.device &&
  a.kind === b.kind &&
  a.tool === b.tool &&
  a.variable === b.variable &&
  a.target === b.target &&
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
      const hooks = bindings.filter(({ connection: c }) => c.tool === server.name);
      if (!hooks.length) {
        result.push(server);
        continue;
      }
      const t = server.transport;
      if (t.type !== "stdio" && t.oauth) {
        result.push(server);
        continue;
      }
      const command =
        t.type === "stdio"
          ? [
              yield* Effect.tryPromise(() => NodeFSP.realpath(t.command)).pipe(
                Effect.orElseSucceed(() => ""),
              ),
              ...t.args,
            ]
          : ["@sshcode-streamable-http", t.url];
      const variables = new Set(hooks.map(({ connection }) => connection.variable));
      if (variables.size !== hooks.length) continue;
      const extra = (t.type === "stdio" ? t.env : t.headers).filter(
        (e) => !variables.has(e.name.toUpperCase().replaceAll("-", "_")),
      );
      if (
        extra.some((e) => "sensitive" in e && e.sensitive) ||
        !hooks.every(({ connection, name }) => destinationMatches(connection, command, extra, name))
      )
        continue;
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
