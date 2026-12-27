import { ProviderInstanceId, type RunId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";

/**
 * Whether the agent MCP surface (McpHttpServer.layer) serves the preview
 * tools. Keep harness browser instructions aligned with this registration.
 */
export const AGENT_MCP_SERVES_PREVIEW_TOOLS = true;

export interface McpCredentialRequest {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  /**
   * When false, the credential is minted without the "preview" capability so
   * the user's choice to withhold agent browser access holds everywhere the
   * token is honored (#7083). Defaults to full access.
   */
  readonly browserToolsAvailable?: boolean;
  readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
}

export interface McpIssuedCredential {
  readonly config: McpProviderSession.McpProviderSessionConfig;
}

export interface McpSessionRegistryShape {
  readonly issue: (request: McpCredentialRequest) => Effect.Effect<McpIssuedCredential>;
  readonly resolve: (
    rawToken: string,
  ) => Effect.Effect<McpInvocationContext.McpThreadInvocationScope | undefined>;
  /** Binds the currently executing run onto the thread's active MCP credential. */
  readonly bindRun?: (threadId: ThreadId, runId: RunId) => Effect.Effect<void>;
  /** Clears the active run binding if it still points to `runId`. */
  readonly clearRun?: (threadId: ThreadId, runId: RunId) => Effect.Effect<void>;
  /**
   * Returns the active run currently bound to a live `providerSessionId`, if any.
   * Kept out of `McpInvocationScope` so `resolve` preserves stable scope object identity.
   */
  readonly activeRunForProviderSession?: (
    providerSessionId: string,
  ) => Effect.Effect<RunId | undefined>;
  /** Provider registries without an HTTP catalog have no list to use for link guidance. */
  readonly linkFilesWereListed?: (
    threadId: ThreadId,
    providerInstanceId: ProviderInstanceId,
  ) => Effect.Effect<boolean>;
  /**
   * Revokes one credential, or keeps it (false) while `held` says a session still uses it.
   * `held` runs in the same step as the removal, so a session that takes the credential up
   * meanwhile either keeps it valid or finds it gone.
   */
  readonly revokeProviderSession: (
    providerSessionId: string,
    held?: () => boolean,
  ) => Effect.Effect<boolean>;
  readonly revokeThread: (threadId: ThreadId) => Effect.Effect<void>;
  /**
   * Sets who is asked whether a live session still has a credential that was not used for a day.
   * Until then the answer is no.
   */
  readonly askWhetherHeld: (
    held: (threadId: ThreadId, providerSessionId: string) => boolean,
  ) => Effect.Effect<void>;
  readonly revokeAll: Effect.Effect<void>;
}

export class McpSessionRegistry extends Context.Service<
  McpSessionRegistry,
  McpSessionRegistryShape
>()("t3/mcp/McpSessionRegistry") {}

export const ToolDiscoveryCatalog = Context.Reference<
  (scope: McpInvocationContext.McpThreadInvocationScope) => Effect.Effect<string> | undefined
>("t3/mcp/ToolDiscoveryCatalog", { defaultValue: () => () => undefined });

/**
 * Registry credentials always belong to a provider session, so their scope has a thread.
 *
 * `ProviderSessionManager` revokes each one with the last session that uses it, however long that
 * takes: an agent can work or wait for days without calling one of these tools, and a laptop can
 * sleep as long. That bound matters: `/mcp` is mounted outside the environment auth stack and is
 * reachable on whatever host the server binds to, so this token is all that guards the `t3-code`
 * toolkits there. Whoever issues one must also revoke it.
 */
interface CredentialRecord {
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  readonly activeRunId?: RunId | undefined;
  /** Kept in place, since every tool call sets it. */
  lastUsedAt: number;
}

/**
 * Should a credential ever be forgotten instead of revoked, it ends here: one that was not used
 * for this long works on only if a live session still has it. Asked when it is used, not by a
 * timer, so neither a sleep nor a clock that jumps can end one that is in use.
 */
const QUESTIONED_AFTER_MS = 24 * 60 * 60 * 1_000;

interface RegistryState {
  readonly records: ReadonlyMap<string, CredentialRecord>;
}

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const tokenFromBytes = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

// A wildcard bind is reachable on loopback, which is where the provider
// subprocesses run; anything else is announced as the address it bound.
const getHttpMcpEndpointHost = (address: NetAddress.IpAddress): string =>
  NetAddress.isUnspecified(address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address));

const makeRegistry = Effect.fn("McpSessionRegistry.make")(function* () {
  const crypto = yield* Crypto.Crypto;
  const toolDiscoveryCatalog = yield* ToolDiscoveryCatalog;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const httpServer = yield* HttpServer.HttpServer;
  const state = yield* SynchronizedRef.make<RegistryState>({ records: new Map() });
  let heldBySession: (threadId: ThreadId, providerSessionId: string) => boolean = () => false;
  const endpoint = NetAddress.isInetAddress(httpServer.address)
    ? `http://${getHttpMcpEndpointHost(httpServer.address.address)}:${httpServer.address.port}/mcp`
    : "http://127.0.0.1/mcp";

  const hashToken = (token: string) =>
    crypto
      .digest("SHA-256", new TextEncoder().encode(token))
      .pipe(Effect.map(bytesToHex), Effect.orDie);

  const issue: McpSessionRegistryShape["issue"] = Effect.fn("McpSessionRegistry.issue")(
    function* (request) {
      const issuedAt = yield* Clock.currentTimeMillis;
      const providerSessionId = yield* crypto.randomUUIDv4().pipe(Effect.orDie);
      const rawToken = yield* crypto.randomBytes(32).pipe(Effect.map(tokenFromBytes), Effect.orDie);
      const tokenHash = yield* hashToken(rawToken);
      const browserToolsAvailable = request.browserToolsAvailable ?? true;
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: providerSessionId,
        thread: {
          threadId: ThreadId.make(request.threadId),
          providerSessionId,
          providerInstanceId: ProviderInstanceId.make(request.providerInstanceId),
        },
        client: undefined,
        linkFilesCatalog: {},
        capabilities: new Set<McpInvocationContext.McpCapability>([
          "orchestration",
          "worktree",
          "pull-requests",
          ...(request.capabilities ?? (browserToolsAvailable ? (["preview"] as const) : [])),
        ]),
        issuedAt,
      };
      yield* SynchronizedRef.update(state, ({ records }) => ({
        records: new Map(records).set(tokenHash, { scope, lastUsedAt: issuedAt }),
      }));
      const catalog = toolDiscoveryCatalog(scope);
      return {
        config: {
          environmentId,
          threadId: scope.thread.threadId,
          providerSessionId,
          providerInstanceId: scope.thread.providerInstanceId,
          endpoint,
          authorizationHeader: `Bearer ${rawToken}`,
          browserToolsAvailable:
            AGENT_MCP_SERVES_PREVIEW_TOOLS && scope.capabilities.has("preview"),
          capabilities: scope.capabilities,
          ...(catalog === undefined ? {} : { toolDiscoveryCatalog: catalog }),
        },
      };
    },
  );

  const resolve: McpSessionRegistryShape["resolve"] = Effect.fn("McpSessionRegistry.resolve")(
    function* (rawToken) {
      if (rawToken.length === 0) return undefined;
      const tokenHash = yield* hashToken(rawToken);
      const now = yield* Clock.currentTimeMillis;
      return yield* SynchronizedRef.modify(state, (current) => {
        const record = current.records.get(tokenHash);
        if (record === undefined) return [undefined, current] as const;
        const { threadId, providerSessionId } = record.scope.thread;
        // Set back that far, the clock no longer tells how long it was.
        if (
          Math.abs(now - record.lastUsedAt) >= QUESTIONED_AFTER_MS &&
          !heldBySession(threadId, providerSessionId)
        ) {
          const records = new Map(current.records);
          records.delete(tokenHash);
          return [undefined, { records }] as const;
        }
        record.lastUsedAt = now;
        return [record.scope, current] as const;
      });
    },
  );

  const bindRun: NonNullable<McpSessionRegistryShape["bindRun"]> = Effect.fn(
    "McpSessionRegistry.bindRun",
  )(function* (threadId, runId) {
    yield* SynchronizedRef.update(state, ({ records }) => {
      const next = new Map(records);
      for (const [tokenHash, record] of records) {
        if (record.scope.thread.threadId === threadId) {
          next.set(tokenHash, { ...record, activeRunId: runId });
        }
      }
      return { records: next };
    });
  });

  const clearRun: NonNullable<McpSessionRegistryShape["clearRun"]> = Effect.fn(
    "McpSessionRegistry.clearRun",
  )(function* (threadId, runId) {
    yield* SynchronizedRef.update(state, ({ records }) => {
      const next = new Map(records);
      for (const [tokenHash, record] of records) {
        if (record.scope.thread.threadId === threadId && record.activeRunId === runId) {
          const { activeRunId: _cleared, ...rest } = record;
          next.set(tokenHash, rest);
        }
      }
      return { records: next };
    });
  });

  const activeRunForProviderSession: NonNullable<
    McpSessionRegistryShape["activeRunForProviderSession"]
  > = Effect.fn("McpSessionRegistry.activeRunForProviderSession")(function* (providerSessionId) {
    const { records } = yield* SynchronizedRef.get(state);
    for (const record of records.values()) {
      if (record.scope.thread.providerSessionId === providerSessionId) return record.activeRunId;
    }
    return undefined;
  });

  const revokeWhere = (predicate: (record: CredentialRecord) => boolean) =>
    SynchronizedRef.update(state, ({ records }) => ({
      records: new Map(Array.from(records).filter(([, record]) => !predicate(record))),
    }));

  return McpSessionRegistry.of({
    issue,
    resolve,
    bindRun,
    clearRun,
    activeRunForProviderSession,
    linkFilesWereListed: (threadId, providerInstanceId) =>
      SynchronizedRef.get(state).pipe(
        Effect.map(({ records }) => {
          let listed = false;
          for (const { scope } of records.values()) {
            if (scope.thread.threadId === threadId) {
              listed =
                scope.thread.providerInstanceId === providerInstanceId &&
                scope.linkFilesCatalog?.latest?.inLastList === true;
            }
          }
          return listed;
        }),
      ),
    revokeProviderSession: Effect.fn("McpSessionRegistry.revokeProviderSession")(function* (
      providerSessionId,
      held = () => false,
    ) {
      return yield* SynchronizedRef.modify(state, (current) => {
        if (held()) return [false, current] as const;
        const records = new Map(
          Array.from(current.records).filter(
            ([, record]) => record.scope.thread.providerSessionId !== providerSessionId,
          ),
        );
        return [true, { records }] as const;
      });
    }),
    revokeThread: Effect.fn("McpSessionRegistry.revokeThread")(function* (threadId) {
      yield* revokeWhere((record) => record.scope.thread.threadId === threadId);
    }),
    askWhetherHeld: (held) =>
      Effect.sync(() => {
        heldBySession = held;
      }),
    revokeAll: SynchronizedRef.set(state, { records: new Map() }),
  });
});

let activeMcpSessionRegistry: McpSessionRegistryShape | undefined;

const make = Effect.acquireRelease(
  makeRegistry().pipe(
    Effect.tap((registry) =>
      Effect.sync(() => {
        activeMcpSessionRegistry = registry;
      }),
    ),
  ),
  (registry) =>
    Effect.sync(() => {
      if (activeMcpSessionRegistry === registry) {
        activeMcpSessionRegistry = undefined;
      }
    }),
);

export const layer = Layer.effect(McpSessionRegistry, make);

export const bindActiveMcpRun = (threadId: ThreadId, runId: RunId): Effect.Effect<void> =>
  activeMcpSessionRegistry?.bindRun
    ? activeMcpSessionRegistry.bindRun(threadId, runId)
    : Effect.void;

export const clearActiveMcpRun = (threadId: ThreadId, runId: RunId): Effect.Effect<void> =>
  activeMcpSessionRegistry?.clearRun
    ? activeMcpSessionRegistry.clearRun(threadId, runId)
    : Effect.void;

/** Exposed for tests. */
export const __testing = {
  make: makeRegistry,
  /** From the registry of the running server. */
  issue: (request: McpCredentialRequest) =>
    Effect.suspend(() => activeMcpSessionRegistry!.issue(request)),
};
