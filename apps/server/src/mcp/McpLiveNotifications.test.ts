// @effect-diagnostics-next-line nodeBuiltinImport:off -- NodeHttpServer.layer takes a native server factory.
import * as NodeHttp from "node:http";
import * as DebugLog from "../debug/DebugLog.ts";
import { QaSandbox } from "../preview/QaSandbox.ts";
import * as ComputerUseService from "../computer/ComputerUseService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as MonitorService from "../monitors/MonitorService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ThreadLinkFiles from "../orchestration-v2/ThreadLinkFiles.ts";
import {
  linkById,
  linksOf,
  prepareThreadLinkAwareness,
  withThreadLinks,
} from "../orchestration-v2/ThreadLinks.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ServerConfig from "../config.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  DEFAULT_SERVER_SETTINGS,
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
  type ThreadLink,
  type ServerSettings as ServerSettingsSnapshot,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema } from "effect/ai";
import { FetchHttpClient, HttpBody, HttpClient, HttpRouter, HttpServer } from "effect/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import { setWorkflowsBetaEnabled } from "../workflows/workflowsBeta.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as AgentToolPolicy from "./AgentToolPolicy.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as MergeTaskMcpServiceTestkit from "./MergeTaskMcpService.testkit.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as McpLiveNotifications from "./McpLiveNotifications.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as ChatControls from "../sessionBoxes/chatControls.ts";
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";

const ownerScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env-live"),
  requestNamespace: "owner",
  capabilities: new Set(["device"]),
  issuedAt: 1,
  thread: {
    threadId: ThreadId.make("thread-live"),
    providerSessionId: "owner",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
};

const scopeWith = (
  patch: Partial<
    Pick<McpInvocationContext.McpInvocationScope, "environmentId" | "requestNamespace">
  >,
): McpInvocationContext.McpInvocationScope => ({ ...ownerScope, ...patch });

const decodeChunk = (chunk: Uint8Array) => new TextDecoder().decode(chunk);

it.effect("delivers list_changed and a keepalive, then releases the idle listener", () =>
  Effect.gen(function* () {
    const live = yield* McpLiveNotifications.McpLiveNotifications;
    yield* live.bindInitializedSession({
      sessionId: "session-1",
      protocolVersion: "2025-06-18",
      scope: ownerScope,
    });

    expect(
      yield* Effect.flip(
        live.listen({ sessionId: undefined, protocolVersion: undefined, scope: ownerScope }),
      ),
    ).toBeInstanceOf(McpLiveNotifications.McpListenMissingSession);
    expect(
      yield* Effect.flip(
        live.listen({
          sessionId: "session-1",
          protocolVersion: "2025-06-18",
          scope: scopeWith({ requestNamespace: "other" }),
        }),
      ),
    ).toBeInstanceOf(McpLiveNotifications.McpListenUnknownSession);
    expect(
      yield* Effect.flip(
        live.listen({
          sessionId: "session-1",
          protocolVersion: "2025-06-18",
          scope: scopeWith({ environmentId: EnvironmentId.make("env-other") }),
        }),
      ),
    ).toBeInstanceOf(McpLiveNotifications.McpListenUnknownSession);
    expect(
      yield* Effect.flip(
        live.listen({
          sessionId: "session-1",
          protocolVersion: "2025-11-25",
          scope: ownerScope,
        }),
      ),
    ).toBeInstanceOf(McpLiveNotifications.McpListenProtocolMismatch);

    const open = yield* live.listen({
      sessionId: "session-1",
      protocolVersion: undefined,
      scope: ownerScope,
    });
    expect(open.protocolVersion).toBe("2025-06-18");
    expect(
      yield* Effect.flip(
        live.listen({
          sessionId: "session-1",
          protocolVersion: "2025-06-18",
          scope: ownerScope,
        }),
      ),
    ).toBeInstanceOf(McpLiveNotifications.McpListenAlreadyAttached);

    const sawList = yield* Deferred.make<string>();
    const sawKeepalive = yield* Deferred.make<string>();
    const reader = yield* open.events.pipe(
      Stream.runForEach((chunk) => {
        const text = decodeChunk(chunk);
        const target = text.includes("keepalive")
          ? sawKeepalive
          : text.includes("notifications/tools/list_changed")
            ? sawList
            : undefined;
        return target === undefined
          ? Effect.void
          : Deferred.succeed(target, text).pipe(Effect.ignore);
      }),
      Effect.forkChild,
    );

    yield* live.publishToolsListChanged;
    expect(yield* Deferred.await(sawList)).toContain("notifications/tools/list_changed");
    yield* TestClock.adjust(McpLiveNotifications.MCP_SSE_KEEPALIVE);
    expect(yield* Deferred.await(sawKeepalive)).toContain(": keepalive");

    yield* Fiber.interrupt(reader);
    expect(yield* live.awaitListenerReleased).toBe("session-1");
    const again = yield* live.listen({
      sessionId: "session-1",
      protocolVersion: "2025-06-18",
      scope: ownerScope,
    });
    expect(again.sessionId).toBe("session-1");

    yield* live.endSession("session-1");
    expect(
      yield* Effect.flip(
        live.listen({
          sessionId: "session-1",
          protocolVersion: "2025-06-18",
          scope: ownerScope,
        }),
      ),
    ).toBeInstanceOf(McpLiveNotifications.McpListenUnknownSession);
    yield* live.endSession("session-1");
  }).pipe(Effect.provide(McpLiveNotifications.layer)),
);

const idleTtl = "1 minute";

it.effect("drops a disconnected session after the idle bound and keeps a live one", () =>
  Effect.gen(function* () {
    expect(McpLiveNotifications.MCP_SESSION_IDLE_TTL).toBe("24 hours");
    expect(McpLiveNotifications.MCP_SESSION_LIMIT).toBe(1_024);
    const live = yield* McpLiveNotifications.McpLiveNotifications;
    const listen = (sessionId: string) =>
      live.listen({ sessionId, protocolVersion: "2025-06-18", scope: ownerScope });
    yield* live.bindInitializedSession({
      sessionId: "kept",
      protocolVersion: "2025-06-18",
      scope: ownerScope,
    });
    const open = yield* listen("kept");
    const frames = yield* Queue.unbounded<string>();
    const reader = yield* open.events.pipe(
      Stream.runForEach((chunk) => Queue.offer(frames, decodeChunk(chunk))),
      Effect.forkChild,
    );
    yield* live.publishToolsListChanged;
    expect(
      yield* Effect.gen(function* () {
        let text = "";
        while (!text.includes("notifications/tools/list_changed")) {
          text = yield* Queue.take(frames);
        }
        return text;
      }),
    ).toContain("notifications/tools/list_changed");

    yield* TestClock.adjust(idleTtl);
    yield* live.publishToolsListChanged;
    const stillOpen = yield* Effect.gen(function* () {
      let text = "";
      while (!text.includes("notifications/tools/list_changed")) {
        text = yield* Queue.take(frames);
      }
      return text;
    });
    expect(stillOpen).toContain("notifications/tools/list_changed");
    expect(yield* Effect.flip(listen("kept"))).toBeInstanceOf(
      McpLiveNotifications.McpListenAlreadyAttached,
    );

    yield* Fiber.interrupt(reader);
    expect(yield* live.awaitListenerReleased).toBe("kept");
    yield* TestClock.adjust(idleTtl);
    expect(yield* Effect.flip(listen("kept"))).toBeInstanceOf(
      McpLiveNotifications.McpListenUnknownSession,
    );
  }).pipe(Effect.provide(McpLiveNotifications.layerWith({ idleTtl }))),
);

it.effect("evicts the oldest idle session before a live listener", () =>
  Effect.gen(function* () {
    const live = yield* McpLiveNotifications.McpLiveNotifications;
    const bind = (sessionId: string) =>
      live.bindInitializedSession({
        sessionId,
        protocolVersion: "2025-06-18",
        scope: ownerScope,
      });
    const listen = (sessionId: string) =>
      live.listen({ sessionId, protocolVersion: "2025-06-18", scope: ownerScope });

    yield* bind("live");
    const open = yield* listen("live");
    const saw = yield* Deferred.make<string>();
    const reader = yield* open.events.pipe(
      Stream.runForEach((chunk) => {
        const text = decodeChunk(chunk);
        return text.includes("notifications/tools/list_changed")
          ? Deferred.succeed(saw, text).pipe(Effect.ignore)
          : Effect.void;
      }),
      Effect.forkChild,
    );
    yield* bind("idle-old");
    yield* bind("idle-new");
    expect(yield* Effect.flip(listen("idle-old"))).toBeInstanceOf(
      McpLiveNotifications.McpListenUnknownSession,
    );

    yield* live.publishToolsListChanged;
    expect(yield* Deferred.await(saw)).toContain("notifications/tools/list_changed");
    expect(yield* Effect.flip(listen("live"))).toBeInstanceOf(
      McpLiveNotifications.McpListenAlreadyAttached,
    );
    const replaced = yield* listen("idle-new");
    expect(replaced.sessionId).toBe("idle-new");

    yield* bind("overflow");
    expect(yield* live.awaitListenerReleased).toBe("live");
    expect(yield* Effect.flip(listen("live"))).toBeInstanceOf(
      McpLiveNotifications.McpListenUnknownSession,
    );
    yield* Fiber.interrupt(reader);
  }).pipe(Effect.provide(McpLiveNotifications.layerWith({ limit: 2 }))),
);

const ownerToken = "ownerTokenWithoutDots";
const otherNamespaceToken = "otherNamespaceToken";
const otherEnvironmentToken = "otherEnvironmentToken";
const otherNamespaceScope = scopeWith({ requestNamespace: "other-namespace" });
const otherEnvironmentScope = scopeWith({
  environmentId: EnvironmentId.make("env-other"),
});

// NodeHttpServer.layerTest listens on a wildcard but its client calls IPv4 loopback.
// On macOS a second server can bind that port on loopback and take the POST /mcp.
const layerTestHttp = HttpServer.layerTestClient.pipe(
  Layer.provide(
    FetchHttpClient.layer.pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ keepalive: false })),
    ),
  ),
  Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 })),
);

const layerTransport = McpHttpServer.layerMcpTransport.pipe(
  Layer.provide(ServerSettings.layerTest({})),
  Layer.provide(
    Layer.mock(McpSessionRegistry.McpSessionRegistry)({
      resolve: (presented) =>
        Effect.succeed(
          presented === ownerToken
            ? (ownerScope as McpInvocationContext.McpThreadInvocationScope)
            : presented === otherNamespaceToken
              ? (otherNamespaceScope as McpInvocationContext.McpThreadInvocationScope)
              : presented === otherEnvironmentToken
                ? (otherEnvironmentScope as McpInvocationContext.McpThreadInvocationScope)
                : undefined,
        ),
    }),
  ),
);

const headerRecord = (headers: Record<string, string | undefined>) =>
  Object.fromEntries(
    Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

it.effect("rejects a bad idle GET and cleans it up on disconnect and DELETE", () =>
  Effect.gen(function* () {
    const context = yield* HttpRouter.serve(layerTransport, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(Layer.build);
    const live = Context.get(context, McpLiveNotifications.McpLiveNotifications);
    const httpClient = yield* HttpClient.HttpClient;
    const readers: Array<Fiber.Fiber<void, unknown>> = [];
    yield* Effect.addFinalizer(() =>
      Effect.forEach(readers, (fiber) => Fiber.interrupt(fiber), { discard: true }),
    );

    const getMcp = (token: string | undefined, headers: Record<string, string | undefined> = {}) =>
      httpClient.get("/mcp", {
        headers: headerRecord({
          accept: "text/event-stream",
          authorization: token === undefined ? undefined : `Bearer ${token}`,
          ...headers,
        }),
      });

    const missingAuth = yield* getMcp(undefined);
    expect(missingAuth.status).toBe(401);
    expect(yield* missingAuth.json).toMatchObject({ error: "invalid_mcp_credential" });
    expect(missingAuth.headers["www-authenticate"]).toContain("Bearer");

    const badAuth = yield* getMcp("not-a-credential");
    expect(badAuth.status).toBe(401);
    expect(yield* badAuth.json).toMatchObject({ error: "invalid_mcp_credential" });
    expect(badAuth.headers["www-authenticate"]).toContain("invalid_token");

    const initialize = yield* httpClient.post("/mcp", {
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${ownerToken}`,
      },
      body: HttpBody.text(
        `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"live","version":"1.0.0"}}}`,
        "application/json",
      ),
    });
    expect(initialize.status).toBe(200);
    const sessionId = initialize.headers["mcp-session-id"];
    expect(sessionId).toBeDefined();
    yield* initialize.text;

    const methodNotAllowed = yield* httpClient.put("/mcp", {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(methodNotAllowed.status).toBe(405);
    expect(methodNotAllowed.headers.allow).toBe("POST, DELETE");
    yield* methodNotAllowed.text;

    const missingSession = yield* getMcp(ownerToken);
    expect(missingSession.status).toBe(400);
    yield* missingSession.text;

    const unknownSession = yield* getMcp(ownerToken, { "mcp-session-id": "missing-session" });
    expect(unknownSession.status).toBe(404);
    yield* unknownSession.text;

    const foreignNamespace = yield* getMcp(otherNamespaceToken, { "mcp-session-id": sessionId });
    expect(foreignNamespace.status).toBe(404);
    yield* foreignNamespace.text;

    const foreignEnvironment = yield* getMcp(otherEnvironmentToken, {
      "mcp-session-id": sessionId,
    });
    expect(foreignEnvironment.status).toBe(404);
    yield* foreignEnvironment.text;

    const badAccept = yield* getMcp(ownerToken, {
      accept: "application/json",
      "mcp-session-id": sessionId,
    });
    expect(badAccept.status).toBe(406);
    yield* badAccept.text;

    const rejectedStream = yield* getMcp(ownerToken, {
      accept: "text/event-stream;q=0",
      "mcp-session-id": sessionId,
    });
    expect(rejectedStream.status).toBe(406);
    yield* rejectedStream.text;

    const foreignOrigin = yield* getMcp(ownerToken, {
      origin: "https://evil.example",
      "mcp-session-id": sessionId,
      "mcp-protocol-version": "2025-06-18",
    });
    expect(foreignOrigin.status).toBe(403);
    yield* foreignOrigin.text;

    const mismatch = yield* getMcp(ownerToken, {
      "mcp-session-id": sessionId,
      "mcp-protocol-version": "2025-11-25",
    });
    expect(mismatch.status).toBe(400);
    expect(yield* mismatch.json).toMatchObject({
      jsonrpc: "2.0",
      error: { code: McpSchema.HEADER_MISMATCH_ERROR_CODE },
    });

    const open = yield* getMcp(ownerToken, { "mcp-session-id": sessionId });
    expect(open.status).toBe(200);
    expect(open.headers["content-type"]).toContain("text/event-stream");
    expect(open.headers["cache-control"]).toContain("no-cache");
    expect(open.headers["mcp-session-id"]).toBe(sessionId);
    expect(open.headers["mcp-protocol-version"]).toBe("2025-06-18");

    const frame = yield* Deferred.make<string>();
    const ended = yield* Deferred.make<void>();
    readers.push(
      yield* open.stream.pipe(
        Stream.runForEach((chunk) => {
          const text = decodeChunk(chunk);
          return text.includes("notifications/tools/list_changed")
            ? Deferred.succeed(frame, text).pipe(Effect.ignore)
            : Effect.void;
        }),
        Effect.ensuring(Deferred.succeed(ended, undefined)),
        Effect.forkChild,
      ),
    );

    const busy = yield* getMcp(ownerToken, {
      "mcp-session-id": sessionId,
      "mcp-protocol-version": "2025-06-18",
    });
    expect(busy.status).toBe(409);
    yield* busy.text;

    const foreignDelete = (token: string) =>
      httpClient.del("/mcp", {
        headers: { authorization: `Bearer ${token}`, "mcp-session-id": sessionId! },
      });
    const deletedByNamespace = yield* foreignDelete(otherNamespaceToken);
    expect(deletedByNamespace.status).toBe(404);
    yield* deletedByNamespace.text;
    const deletedByEnvironment = yield* foreignDelete(otherEnvironmentToken);
    expect(deletedByEnvironment.status).toBe(404);
    yield* deletedByEnvironment.text;
    const foreignList = yield* httpClient.post("/mcp", {
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${otherNamespaceToken}`,
        "mcp-session-id": sessionId!,
        "mcp-protocol-version": "2025-06-18",
      },
      body: HttpBody.text(
        `{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{}}`,
        "application/json",
      ),
    });
    expect(foreignList.status).toBe(404);
    yield* foreignList.text;

    const ownerList = yield* httpClient.post("/mcp", {
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${ownerToken}`,
        "mcp-session-id": sessionId!,
        "mcp-protocol-version": "2025-06-18",
      },
      body: HttpBody.text(
        `{"jsonrpc":"2.0","id":4,"method":"tools/list","params":{}}`,
        "application/json",
      ),
    });
    expect(ownerList.status).toBe(200);
    expect(yield* ownerList.text).toContain('"tools"');

    yield* live.publishToolsListChanged;
    expect(yield* Deferred.await(frame)).toContain("notifications/tools/list_changed");
    yield* Fiber.interrupt(readers[0]!);
    expect(yield* live.awaitListenerReleased).toBe(sessionId);

    const reattached = yield* getMcp(ownerToken, {
      "mcp-session-id": sessionId,
      "mcp-protocol-version": "2025-06-18",
    });
    expect(reattached.status).toBe(200);
    const endedAgain = yield* Deferred.make<void>();
    readers.push(
      yield* reattached.stream.pipe(
        Stream.runDrain,
        Effect.ensuring(Deferred.succeed(endedAgain, undefined)),
        Effect.forkChild,
      ),
    );

    const deleted = yield* httpClient.del("/mcp", {
      headers: { authorization: `Bearer ${ownerToken}`, "mcp-session-id": sessionId! },
    });
    expect(deleted.status).toBe(204);
    yield* deleted.text;
    yield* Deferred.await(endedAgain);

    const afterDelete = yield* getMcp(ownerToken, { "mcp-session-id": sessionId });
    expect(afterDelete.status).toBe(404);
    yield* afterDelete.text;

    const ping = yield* httpClient.post("/mcp", {
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${ownerToken}`,
        "mcp-session-id": sessionId!,
        "mcp-protocol-version": "2025-06-18",
      },
      body: HttpBody.text(
        `{"jsonrpc":"2.0","id":2,"method":"ping","params":{}}`,
        "application/json",
      ),
    });
    expect(ping.status).toBe(404);
    yield* ping.text;
  }).pipe(Effect.provide(layerTestHttp)),
);

const layerStubServices = Layer.mergeAll(
  Layer.mock(DebugLog.DebugLog)({}),
  Layer.mock(ComputerUseService.ComputerUseService)({}),
  Layer.mock(UsageLimitSources.UsageLimitSources)({}),
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
  Layer.mock(ThreadManagementService.ThreadManagementService)({}),
  Layer.mock(ProviderRegistry.ProviderRegistry)({}),
  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
  Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(GitVcsDriver.GitVcsDriver)({}),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
  MergeTaskMcpServiceTestkit.layerStub,
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  McpProviderSessions.layer,
);

/**
 * `ServerSettings.layerTest` leaves `streamChanges` empty, so the production
 * watcher would never observe `updateSettings`. This double buffers the
 * patches and marks itself ready when that watcher starts reading.
 */
const makePublishingSettings = Effect.gen(function* () {
  const current = yield* Ref.make(DEFAULT_SERVER_SETTINGS);
  const changes = yield* Queue.unbounded<ServerSettingsSnapshot>();
  const subscribed = Deferred.makeUnsafe<void>();
  const updateSettings = (patch: ServerSettingsPatch) =>
    Ref.get(current).pipe(
      Effect.map((settings) => applyServerSettingsPatch(settings, patch)),
      Effect.tap((next) => Ref.set(current, next)),
      Effect.tap((next) => Queue.offer(changes, next)),
    );
  const service = {
    start: Effect.void,
    ready: Effect.void,
    getSettings: Ref.get(current),
    getProviderPolicy: Ref.get(current),
    updateSettings,
    modifySettings: () => Effect.die("Unexpected settings mutation"),
    updateProviderInstance: () =>
      Effect.die(
        "The MCP live-notification settings double does not edit provider instances.",
      ).pipe(Effect.andThen(Ref.get(current))),
    withSettingsSnapshot: <A, E, R>(
      use: (settings: ServerSettingsSnapshot) => Effect.Effect<A, E, R>,
    ) => Effect.flatMap(Ref.get(current), use),
    streamChanges: Stream.suspend(() => {
      Deferred.doneUnsafe(subscribed, Effect.void);
      return Stream.fromQueue(changes);
    }),
    subscribeChanges: Effect.succeed(Stream.empty),
  } satisfies ServerSettings.ServerSettingsService["Service"];
  return { service, subscribed };
});

it.effect("tracks live and startup catalogs as linked folders change", () =>
  Effect.gen(function* () {
    const publishing = yield* makePublishingSettings;
    const layerRoutes = McpHttpServer.layer.pipe(
      Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, publishing.service)),
      Layer.provide(Layer.mock(DeviceService.DeviceService)({})),
      Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({})),
      Layer.provide(Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({})),
      Layer.provide(
        Layer.mock(MonitorService.MonitorService)({
          canDeliver: () => true,
          ownsCwd: () => false,
          hasOpenWork: () => false,
        }),
      ),
      Layer.provideMerge(
        McpSessionRegistry.layer.pipe(
          Layer.provide(AgentToolPolicy.layerDiscovery),
          Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, publishing.service)),
        ),
      ),
    );
    const context = yield* HttpRouter.serve(layerRoutes, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provide(
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed("environment-scratch" as never),
        }),
      ),
      Layer.provide(PreviewAutomationBroker.layer),
      Layer.provide(Layer.mock(QaSandbox)({ touch: () => Effect.void })),
      Layer.provide(PreviewBrowser.layer),
      Layer.provide(layerStubServices),
      Layer.build,
    );
    const live = Context.get(context, McpLiveNotifications.McpLiveNotifications);
    const registry = Context.get(context, McpSessionRegistry.McpSessionRegistry);
    // The SDK keeps the idle GET and its POST sockets open. The inner scope
    // destroys this dispatcher before the provided HTTP server waits for them.
    const dispatcher = new Agent();
    const address = HttpServer.formatAddress((yield* HttpServer.HttpServer).address);
    const threadId = ThreadId.make("thread-live-notify");
    const peerThreadId = ThreadId.make("thread-live-peer");
    const providerInstanceId = ProviderInstanceId.make("claudeAgent");
    const credential = yield* McpSessionRegistry.__testing.issue({
      threadId,
      providerInstanceId,
      capabilities: new Set(["device"]),
    });
    expect(credential).toBeDefined();
    const authorization = credential!.config.authorizationHeader;
    const listedAuthorization: Array<string> = [];
    const listedSessions: Array<string> = [];
    const getReady = Deferred.makeUnsafe<void>();
    const fetchWithMarker: FetchLike = async (input, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : "";
      const liveClient = headers.get("authorization") === authorization;
      if (method === "POST" && liveClient && body.includes("tools/list")) {
        listedAuthorization.push(headers.get("authorization") ?? "");
        listedSessions.push(headers.get("mcp-session-id") ?? "");
      }
      // The startup-only fixture uses the same POST transport as Pi, which
      // never opens the idle SSE connection.
      if (method === "GET" && !liveClient) return new Response(null, { status: 405 });
      // DOM RequestInit marks every field optional, which exactOptionalPropertyTypes
      // will not pass through to undici. The SDK only sets method, headers, body, and signal.
      const response = await undiciFetch(input, {
        ...(init?.method !== undefined ? { method: init.method } : {}),
        ...(init?.headers !== undefined ? { headers: init.headers } : {}),
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
        ...(init?.signal != null ? { signal: init.signal } : {}),
        dispatcher,
      } as UndiciRequestInit);
      if (method === "GET") {
        Deferred.doneUnsafe(
          getReady,
          response.ok ? Effect.void : Effect.die(`GET /mcp failed with ${response.status}`),
        );
      }
      return response;
    };

    let changed = Deferred.makeUnsafe<ReadonlyArray<string>>();
    const awaitChanged = Effect.gen(function* () {
      const names = yield* Deferred.await(changed);
      changed = Deferred.makeUnsafe();
      return names;
    });
    const client = new Client(
      { name: "live-notifications", version: "1.0.0" },
      {
        listChanged: {
          tools: {
            autoRefresh: true,
            debounceMs: 0,
            onChanged: (error, tools) => {
              Deferred.doneUnsafe(
                changed,
                error ? Effect.die(error) : Effect.succeed(tools?.map((tool) => tool.name) ?? []),
              );
            },
          },
        },
      },
    );
    const transport = new StreamableHTTPClientTransport(new URL(`${address}/mcp`), {
      requestInit: { headers: { authorization } },
      fetch: fetchWithMarker,
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 1_000,
        maxReconnectionDelay: 1_000,
        reconnectionDelayGrowFactor: 1,
      },
    });
    const transportErrors: Array<string> = [];
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- The SDK transport exposes a callback, not EventTarget.
    transport.onerror = (error) => {
      transportErrors.push(error instanceof Error ? error.message : String(error));
    };
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await client.close().catch(() => undefined);
        await dispatcher.destroy();
      }),
    );
    yield* Effect.promise(() => client.connect(transport as Transport));
    expect(client.getServerCapabilities()?.tools?.listChanged).toBe(true);
    const sessionId = transport.sessionId;
    expect(sessionId).toBeDefined();
    yield* Deferred.await(getReady);
    yield* Deferred.await(publishing.subscribed);

    const namesOf = (tools: ReadonlyArray<{ readonly name: string }>) =>
      tools.map((tool) => tool.name);
    const initial = namesOf((yield* Effect.promise(() => client.listTools())).tools);
    expect(initial).toContain("device_screenshot");
    expect(initial).toContain("device_list");
    expect(initial).not.toContain("t3_link_files");
    const discovery = credential!.config.toolDiscoveryCatalog!;
    expect(yield* discovery).not.toContain("t3_link_files");

    const pi = ProviderInstanceId.make("pi");
    const cachedCredential = yield* registry.issue({
      threadId: peerThreadId,
      providerInstanceId: pi,
    });
    const connectCached = () =>
      Effect.gen(function* () {
        const transport = new StreamableHTTPClientTransport(new URL(`${address}/mcp`), {
          requestInit: {
            headers: { authorization: cachedCredential.config.authorizationHeader },
          },
          fetch: fetchWithMarker,
        });
        const cached = yield* Effect.acquireRelease(
          Effect.sync(() => new Client({ name: "startup-catalog", version: "1.0.0" })),
          (client) => Effect.promise(() => client.close()),
        );
        yield* Effect.promise(() => cached.connect(transport as Transport));
        return { cached, transport };
      });
    const { cached } = yield* connectCached();
    expect(namesOf((yield* Effect.promise(() => cached.listTools())).tools)).not.toContain(
      "t3_link_files",
    );

    yield* publishing.service.updateSettings({
      agentToolPolicy: {
        enabled: true,
        tools: { device_screenshot: false },
        providers: {},
      },
    });
    const hidden = yield* awaitChanged;
    expect(hidden).not.toContain("device_screenshot");
    expect(hidden).toContain("device_list");
    expect(namesOf((yield* Effect.promise(() => client.listTools())).tools)).not.toContain(
      "device_screenshot",
    );

    yield* publishing.service.updateSettings({
      agentToolPolicy: { enabled: true, tools: {}, providers: {} },
    });
    const shown = yield* awaitChanged;
    expect(shown).toContain("device_screenshot");
    expect(namesOf((yield* Effect.promise(() => client.listTools())).tools)).toContain(
      "device_screenshot",
    );

    // Settings' switch for workflows decides about tools too.
    yield* Effect.addFinalizer(() => Effect.sync(() => setWorkflowsBetaEnabled(false)));
    setWorkflowsBetaEnabled(true);
    yield* awaitChanged;

    const sink = yield* EventSink.EventSinkV2;
    const files = yield* ThreadLinkFiles.ThreadLinkFiles;
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [threadId, peerThreadId].map((id) => ({
        id: EventId.make(`create:${id}`),
        type: "thread.created",
        threadId: id,
        occurredAt: now,
        payload: {
          id,
          projectId: ProjectId.make("link-notification-test"),
          title: id,
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "fixture" },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "web",
          branch: null,
          worktreePath: process.cwd(),
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      })),
    });
    yield* sink.commandThreadLink({
      action: "link",
      commandId: CommandId.make("live-notify-link"),
      threadId,
      peerThreadId,
      workspaceThreadId: peerThreadId,
    });
    expect(yield* awaitChanged).toContain("t3_link_files");
    expect(files.toolListed(peerThreadId)).toBe(true);
    expect(yield* discovery).toContain("t3_link_files —");
    expect(namesOf((yield* Effect.promise(() => cached.listTools())).tools)).not.toContain(
      "t3_link_files",
    );
    expect(yield* cachedCredential.config.toolDiscoveryCatalog!).not.toContain("t3_link_files");

    yield* publishing.service.updateSettings({ agentBehavior: { tokens: "low" } });
    expect(yield* awaitChanged).toContain("t3_tool");
    const deferredIndex = () =>
      Effect.promise(
        async () =>
          (await client.listTools()).tools.find((tool) => tool.name === "t3_tool")?.description,
      );
    const lookup = () =>
      Effect.promise(() =>
        client.callTool({
          name: "t3_tool",
          arguments: { name: "t3_link_files" },
        }),
      );
    expect(yield* deferredIndex()).toContain("t3_link_files");
    expect((yield* lookup()).isError).not.toBe(true);

    const linkId = linksOf(yield* sink.readLinkThread(threadId))[0]!.id;
    expect(linkById(yield* sink.readLinkThread(peerThreadId), linkId)).toBeDefined();
    yield* sink.commandThreadLink({
      action: "unlink",
      commandId: CommandId.make("live-notify-unlink"),
      threadId: peerThreadId,
      linkId,
    });
    expect(yield* awaitChanged).toContain("t3_tool");
    expect(yield* deferredIndex()).not.toContain("t3_link_files");
    expect((yield* lookup()).isError).toBe(true);
    expect(files.toolListed(peerThreadId)).toBe(false);
    const remoteLink: ThreadLink = {
      id: CommandId.make("remote-folder"),
      anchorThreadId: peerThreadId,
      memberIds: [peerThreadId],
      workspace: { ownerThreadId: null, directory: null },
      waking: "unlimited",
      remote: {
        role: "host",
        audience: "own",
        peerName: "Remote peer",
        peerWorking: false,
        peerFolder: { label: "remote", access: "read" },
        policy: { incoming: "deliver", folder: "off", showModel: false },
        state: "active",
      },
    };
    const thread = withThreadLinks((yield* sink.readLinkThread(peerThreadId))!, [remoteLink]);
    yield* files.setRemoteAvailable(true);
    yield* files.remember([thread]);

    const linkNote = Effect.gen(function* () {
      const access = yield* AgentToolPolicy.remoteLinkFileAccessForThread(peerThreadId, pi);
      const notes = yield* prepareThreadLinkAwareness(
        thread,
        { getThread: () => Effect.die("remote peers do not have a local thread") },
        ProviderThreadId.make("pi-provider-thread"),
        access,
      );
      return notes[0]?.text;
    }).pipe(
      Effect.provideService(McpSessionRegistry.McpSessionRegistry, registry),
      Effect.provideService(ServerSettings.ServerSettingsService, publishing.service),
    );
    expect(yield* linkNote).toContain("t3_thread_send");
    expect(yield* linkNote).not.toContain("t3_link_files");
    const { cached: fresh, transport: freshTransport } = yield* connectCached();
    expect(yield* linkNote).not.toContain("t3_link_files");
    const cachedIndex = (session: Client) =>
      Effect.promise(
        async () =>
          (await session.listTools()).tools.find((tool) => tool.name === "t3_tool")?.description,
      );
    expect(yield* cachedIndex(cached)).not.toContain("t3_link_files");
    expect(yield* cachedIndex(fresh)).toContain("t3_link_files");
    expect(yield* linkNote).toContain("t3_link_files");
    yield* files.setRemoteAvailable(false);
    expect(yield* cachedIndex(fresh)).not.toContain("t3_link_files");
    yield* files.setRemoteAvailable(true);
    expect(yield* linkNote).not.toContain("t3_link_files");
    expect(yield* cachedIndex(fresh)).toContain("t3_link_files");
    // Short-lived discovery transports can close while the provider keeps the catalog.
    yield* Effect.promise(() => freshTransport.terminateSession());
    expect(yield* linkNote).toContain("t3_link_files");
    expect(transport.sessionId).toBe(sessionId);
    expect(listedAuthorization.length).toBeGreaterThan(0);
    expect(listedAuthorization.every((header) => header === authorization)).toBe(true);
    expect(listedSessions.every((header) => header === sessionId)).toBe(true);
    expect(transportErrors).toEqual([]);
    yield* Effect.promise(async () => {
      await client.close();
      await dispatcher.destroy();
    });
    expect(yield* live.awaitListenerReleased).toBe(sessionId);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        layerTestHttp,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-live-notifications-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        NodeServices.layer,
        Layer.succeed(HostProcess.Platform, "darwin"),
        EventSink.layer.pipe(
          Layer.provide(Layer.merge(EventStore.layer, ProjectionStore.layer)),
          Layer.provide(SqlitePersistence.layerMemory),
        ),
      ).pipe(Layer.provideMerge(ThreadLinkFiles.layer)),
    ),
  ),
);

it.effect("scopes per-chat subagent switch tool-list notifications to that thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const publishing = yield* makePublishingSettings;
      const controls = yield* ChatControls.ChatControls;
      const layerRoutes = McpHttpServer.layer.pipe(
        Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, publishing.service)),
        Layer.provide(Layer.mock(DeviceService.DeviceService)({})),
        Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({})),
        Layer.provide(Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({})),
        Layer.provide(
          Layer.mock(MonitorService.MonitorService)({
            canDeliver: () => true,
            ownsCwd: () => false,
            hasOpenWork: () => false,
          }),
        ),
        Layer.provideMerge(
          McpSessionRegistry.layer.pipe(
            Layer.provide(AgentToolPolicy.layerDiscovery),
            Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, publishing.service)),
          ),
        ),
      );
      yield* HttpRouter.serve(layerRoutes, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed("environment-subagents" as never),
          }),
        ),
        Layer.provide(PreviewAutomationBroker.layer),
        Layer.provide(Layer.mock(QaSandbox)({ touch: () => Effect.void })),
        Layer.provide(PreviewBrowser.layer),
        Layer.provide(layerStubServices),
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const providerInstanceId = ProviderInstanceId.make("claudeAgent");
      const threadA = ThreadId.make("thread-subagents-a");
      const threadB = ThreadId.make("thread-subagents-b");
      const readers: Array<Fiber.Fiber<void, unknown>> = [];
      yield* Effect.addFinalizer(() =>
        Effect.forEach(readers, (fiber) => Fiber.interrupt(fiber), { discard: true }),
      );

      const openSession = (threadId: ThreadId) =>
        Effect.gen(function* () {
          const credential = yield* McpSessionRegistry.__testing.issue({
            threadId,
            providerInstanceId,
          });
          const authorization = credential!.config.authorizationHeader;
          const init = yield* httpClient.post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization,
            },
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"${threadId}","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          expect(init.status).toBe(200);
          const sessionId = init.headers["mcp-session-id"]!;
          yield* init.text;
          yield* Effect.addFinalizer(() =>
            httpClient
              .del("/mcp", { headers: { authorization, "mcp-session-id": sessionId } })
              .pipe(
                Effect.flatMap((res) => res.text),
                Effect.ignore,
              ),
          );

          const stream = yield* httpClient.get("/mcp", {
            headers: {
              accept: "text/event-stream",
              authorization,
              "mcp-session-id": sessionId,
              "mcp-protocol-version": "2025-06-18",
            },
          });
          expect(stream.status).toBe(200);
          const frames = yield* Queue.unbounded<string>();
          readers.push(
            yield* stream.stream.pipe(
              Stream.runForEach((chunk) => {
                const text = decodeChunk(chunk);
                return text.includes("notifications/tools/list_changed")
                  ? Queue.offer(frames, text).pipe(Effect.asVoid)
                  : Effect.void;
              }),
              Effect.forkChild,
            ),
          );
          return { authorization, sessionId, frames };
        });

      const sessionA = yield* openSession(threadA);
      const sessionB = yield* openSession(threadB);
      yield* Deferred.await(publishing.subscribed);

      // Turning subagents off then back on in thread A notifies thread A only.
      yield* controls.command({ action: "subagents", threadId: threadA, enabled: false });
      expect(yield* Queue.take(sessionA.frames)).toContain("notifications/tools/list_changed");
      yield* controls.command({ action: "subagents", threadId: threadA, enabled: true });
      expect(yield* Queue.take(sessionA.frames)).toContain("notifications/tools/list_changed");
      expect(yield* Queue.size(sessionB.frames)).toBe(0);

      // Turning subagents off in thread B notifies thread B without waking thread A.
      yield* controls.command({ action: "subagents", threadId: threadB, enabled: false });
      expect(yield* Queue.take(sessionB.frames)).toContain("notifications/tools/list_changed");
      expect(yield* Queue.size(sessionA.frames)).toBe(0);
    }),
  ).pipe(
    Effect.provide(
      Layer.merge(ThreadLinkFiles.layer, ChatControls.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerTestHttp,
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-subagents-scope-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            NodeServices.layer,
            Layer.succeed(HostProcess.Platform, "darwin"),
            EventSink.layer.pipe(
              Layer.provide(Layer.merge(EventStore.layer, ProjectionStore.layer)),
              Layer.provide(SqlitePersistence.layerMemory),
            ),
          ),
        ),
      ),
    ),
  ),
);

it.effect.each(["no-listener", "unread-listener", "evicted-session"] as const)(
  "delivers subagent-switch list_changed to an in-flight POST (%s) without waking other chats' idle GET listeners",
  (mode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const publishing = yield* makePublishingSettings;
        const controls = yield* ChatControls.ChatControls;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const layerRoutes = McpHttpServer.layer.pipe(
          Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, publishing.service)),
          Layer.provide(
            Layer.mock(DeviceService.DeviceService)({
              listSoon: Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as({
                  onboardingCompleted: true,
                  agentAccessEnabled: true,
                  hubBasePath: "/unused",
                  revision: 0,
                  hostStatus: "ready" as const,
                  hostStatuses: {},
                  hosts: [],
                  devices: [],
                  sessions: [],
                }),
              ),
            }),
          ),
          Layer.provide(Layer.mock(ApiKeyStore.ApiKeyStore)({})),
          Layer.provide(Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({})),
          Layer.provide(
            Layer.mock(MonitorService.MonitorService)({
              canDeliver: () => true,
              ownsCwd: () => false,
              hasOpenWork: () => false,
            }),
          ),
          Layer.provideMerge(
            McpSessionRegistry.layer.pipe(
              Layer.provide(AgentToolPolicy.layerDiscovery),
              Layer.provide(
                Layer.succeed(ServerSettings.ServerSettingsService, publishing.service),
              ),
              // Both chats' sessions live on.
              Layer.tap((context) =>
                Context.get(context, McpSessionRegistry.McpSessionRegistry).askWhetherHeld(
                  () => true,
                ),
              ),
            ),
          ),
        );
        yield* HttpRouter.serve(layerRoutes, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(
          Layer.provide(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(`environment-subagents-${mode}` as never),
            }),
          ),
          Layer.provide(PreviewAutomationBroker.layer),
          Layer.provide(Layer.mock(QaSandbox)({ touch: () => Effect.void })),
          Layer.provide(PreviewBrowser.layer),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(layerStubServices),
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const providerInstanceId = ProviderInstanceId.make("claudeAgent");
        const threadA = ThreadId.make(`thread-inflight-${mode}-a`);
        const threadB = ThreadId.make(`thread-inflight-${mode}-b`);
        const readers: Array<Fiber.Fiber<void, unknown>> = [];
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* Deferred.succeed(release, undefined).pipe(Effect.ignore);
            yield* Effect.forEach(readers, (fiber) => Fiber.interrupt(fiber), { discard: true });
          }),
        );

        const initSession = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const credential = yield* McpSessionRegistry.__testing.issue({
              threadId,
              providerInstanceId,
              capabilities: new Set(["device"]),
            });
            const authorization = credential!.config.authorizationHeader;
            const init = yield* httpClient.post("/mcp", {
              headers: {
                accept: "application/json, text/event-stream",
                authorization,
              },
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"${threadId}","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            // The test server must own the exact address the client used.
            expect(new URL(init.request.url).origin).toBe(
              HttpServer.formatAddress((yield* HttpServer.HttpServer).address),
            );
            expect(init.status).toBe(200);
            const sessionId = init.headers["mcp-session-id"]!;
            yield* init.text;
            yield* Effect.addFinalizer(() =>
              httpClient
                .del("/mcp", { headers: { authorization, "mcp-session-id": sessionId } })
                .pipe(
                  Effect.flatMap((res) => res.text),
                  Effect.ignore,
                ),
            );
            return { authorization, sessionId };
          });

        const sessionA = yield* initSession(threadA);
        if (mode === "unread-listener") {
          // A registered but dead/unread GET listener on thread A must not suppress open-POST delivery.
          const deadStream = yield* httpClient.get("/mcp", {
            headers: {
              accept: "text/event-stream",
              authorization: sessionA.authorization,
              "mcp-session-id": sessionA.sessionId,
              "mcp-protocol-version": "2025-06-18",
            },
          });
          expect(deadStream.status).toBe(200);
        } else if (mode === "evicted-session") {
          // Session A drops out of McpLiveNotifications' 24h idle map while its credential lives on.
          yield* TestClock.adjust("25 hours");
        }

        // Thread B initializes WITH a live idle GET listener.
        const sessionB = yield* initSession(threadB);
        const streamB = yield* httpClient.get("/mcp", {
          headers: {
            accept: "text/event-stream",
            authorization: sessionB.authorization,
            "mcp-session-id": sessionB.sessionId,
            "mcp-protocol-version": "2025-06-18",
          },
        });
        expect(streamB.status).toBe(200);
        const framesB = yield* Queue.unbounded<string>();
        const sawKeepaliveB = yield* Deferred.make<string>();
        readers.push(
          yield* streamB.stream.pipe(
            Stream.runForEach((chunk) => {
              const text = decodeChunk(chunk);
              if (text.includes("notifications/tools/list_changed")) {
                return Queue.offer(framesB, text).pipe(Effect.asVoid);
              }
              if (text.includes(": keepalive")) {
                return Deferred.succeed(sawKeepaliveB, text).pipe(Effect.asVoid);
              }
              return Effect.void;
            }),
            Effect.forkChild,
          ),
        );
        yield* Deferred.await(publishing.subscribed);

        // Start an in-flight POST on thread A that blocks inside device_list.
        const sawInFlight = yield* Deferred.make<string>();
        const postFiber = yield* httpClient
          .post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization: sessionA.authorization,
              "mcp-session-id": sessionA.sessionId,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"device_list","arguments":{}}}`,
              "application/json",
            ),
          })
          .pipe(
            Effect.flatMap((response) => {
              expect(response.status).toBe(200);
              return response.stream.pipe(
                Stream.runForEach((chunk) => {
                  const text = decodeChunk(chunk);
                  return text.includes("notifications/tools/list_changed")
                    ? Deferred.succeed(sawInFlight, text).pipe(Effect.ignore)
                    : Effect.void;
                }),
              );
            }),
            Effect.forkChild,
          );
        readers.push(postFiber);

        yield* Deferred.await(entered);
        yield* controls.command({ action: "subagents", threadId: threadA, enabled: false });
        expect(yield* Deferred.await(sawInFlight)).toContain("notifications/tools/list_changed");

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(postFiber);
        // Flush B's FIFO SSE stream with a keepalive frame so any list_changed
        // frame emitted for B during A's toggle must arrive before the check.
        yield* TestClock.adjust(McpLiveNotifications.MCP_SSE_KEEPALIVE);
        expect(yield* Deferred.await(sawKeepaliveB)).toContain(": keepalive");
        expect(yield* Queue.size(framesB)).toBe(0);
      }),
    ).pipe(
      Effect.provide(
        Layer.merge(ThreadLinkFiles.layer, ChatControls.layer).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              layerTestHttp,
              ServerConfig.layerTest(process.cwd(), {
                prefix: `t3-mcp-subagents-${mode}-`,
              }).pipe(Layer.provide(NodeServices.layer)),
              NodeServices.layer,
              Layer.succeed(HostProcess.Platform, "darwin"),
              EventSink.layer.pipe(
                Layer.provide(Layer.merge(EventStore.layer, ProjectionStore.layer)),
                Layer.provide(SqlitePersistence.layerMemory),
              ),
            ),
          ),
        ),
      ),
    ),
);
