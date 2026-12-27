/**
 * Coverage by construction (A-E0a, ruling 7): builds the production route
 * layer from server.ts behind the route guard in observe mode and checks what
 * the guard saw installed. A route or global middleware added any way at all
 * reaches the guarded router and fails here until the registry names it.
 * Services the route layers only capture are mocks; nothing is served.
 */
import { EnvironmentId } from "@t3tools/contracts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { it as effectIt } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as OutsideAgents from "../auth/OutsideAgents.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as CloudLink from "../cloud/CloudLink.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import * as ComputerUseService from "../computer/ComputerUseService.ts";
import * as ServerConfig from "../config.ts";
import * as DebugLog from "../debug/DebugLog.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as MonitorService from "../monitors/MonitorService.ts";
import * as ProjectStoreV2 from "../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { layerMakeRoutes } from "../server.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  entriesForRegistration,
  RESPONDER_ENTRIES,
  ROUTE_ENTRIES,
  ROUTE_REGISTRATIONS,
  RouteGate,
  type RouteInstall,
} from "./routeRegistry.ts";

const ENVIRONMENT_ID = EnvironmentId.make("route-assembly");

const capturedOnly = Layer.mergeAll(
  Layer.mock(ApiKeyStore.ApiKeyStore)({}),
  Layer.mock(CloudLink.CloudLink)({}),
  Layer.mock(ComputerUseService.ComputerUseService)({}),
  Layer.mock(DebugLog.DebugLog)({}),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
  Layer.mock(GitVcsDriver.GitVcsDriver)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  FetchHttpClient.layer,
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/nonexistent" }),
  Layer.mock(McpOAuth.McpOAuth)({ deny: () => "" }),
  Layer.mock(McpSessionRegistry.McpSessionRegistry)({}),
  Layer.mock(MonitorService.MonitorService)({
    hasOpenWork: () => false,
    ownsCwd: () => false,
    canDeliver: () => false,
  }),
  Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
  Layer.mock(OutsideAgents.OutsideAgents)({}),
  Layer.mock(PreviewManager.PreviewManager)({ serverSessions: Effect.succeed([]) }),
  Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(ProcessRunner.ProcessRunner)({}),
  Layer.mock(ProjectStoreV2.ProjectStoreV2)({}),
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
  Layer.mock(ProviderRegistry.ProviderRegistry)({}),
  Layer.mock(ModelManifest.ModelManifest)({}),
  ProviderLatestVersions.layer,
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
  Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(ServerEnvironment.ServerEnvironment)({
    getEnvironmentId: Effect.succeed(ENVIRONMENT_ID),
  }),
  Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
    getEnvironmentId: Effect.succeed(ENVIRONMENT_ID),
  }),
  // The channel grant service subscribes to device changes when the socket is on.
  Layer.mock(E2eDeviceStore.E2eDeviceStore)({ changes: Stream.never }),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(ServiceLauncherClient.ServiceLauncherClient)({ managed: false }),
  Layer.mock(SessionStore.SessionStore)({ cookieName: "t3", legacyCookieName: undefined }),
  Layer.mock(TextGeneration.TextGeneration)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadManagementService.ThreadManagementService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(UsageLimitSources.UsageLimitSources)({}),
  Layer.mock(UsageService.UsageService)({}),
  Layer.mock(VcsProcess.VcsProcess)({}),
);

const platform = (e2eSocket: boolean) =>
  Layer.mergeAll(
    ServerSettings.layerTest({ e2eSocket }),
    SqlitePersistence.layerMemory,
    NodeHttpServer.layerHttpServices,
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "route-assembly-" })),
    Layer.provideMerge(NodeServices.layer),
  );

/** E5's socket is mounted only while its setting is on (E2eSocketRoute.layer). */
const SWITCHED = new Set(["e2eSocket"]);

describe("the production route assembly", () => {
  effectIt.effect.each([false, true])(
    "installs only routes and middleware the registry names, and every entry is installed (e2eSocket %s)",
    (e2eSocket) =>
      Effect.gen(function* () {
        const installs: Array<RouteInstall> = [];
        const app = yield* HttpRouter.toHttpEffect(
          layerMakeRoutes.pipe(
            Layer.provide(
              Layer.succeed(RouteGate, {
                mode: "observe",
                onInstall: (install) => installs.push(install),
              }),
            ),
          ),
        );
        expect(Effect.isEffect(app)).toBe(true);
        // A layer that forks its registration (a watcher, a timer) would install
        // after assembly. The guarded router is sealed by then and refuses it as
        // `late-install`; give forked fibers a chance to try before checking.
        for (let turn = 0; turn < 100; turn++) yield* Effect.yieldNow;
        const label = (install: RouteInstall) =>
          install.kind === "route"
            ? `${install.registration} ${install.method} ${install.path}`
            : `middleware ${install.registration}`;

        expect(
          installs
            .filter((install) => install.problem !== undefined)
            .map((install) => `${label(install)}: ${install.problem}`),
        ).toEqual([]);

        // Every declared raw and library route is installed, and nothing else.
        const installedRoutes = installs.flatMap((install) =>
          install.kind === "route" && install.registration !== "environmentHttpApi"
            ? [label(install)]
            : [],
        );
        const declared = Object.values(ROUTE_REGISTRATIONS).flatMap((registration) =>
          registration.listener === "main" &&
          "routes" in registration &&
          (e2eSocket || !SWITCHED.has(registration.id))
            ? registration.routes.map((route) => `${registration.id} ${route.method} ${route.path}`)
            : [],
        );
        expect(installedRoutes.toSorted()).toEqual(declared.toSorted());

        // Every main-listener entry is served by something the guard saw.
        const reached = new Set(
          installs.flatMap((install) =>
            install.kind === "route"
              ? install.entryIds
              : install.registration === undefined
                ? []
                : entriesForRegistration(install.registration).map((entry) => entry.id),
          ),
        );
        reached.add("router.notFound");
        expect(
          [...ROUTE_ENTRIES, ...RESPONDER_ENTRIES]
            .filter((entry) => e2eSocket || !SWITCHED.has(entry.registration))
            .map((entry) => entry.id)
            .filter((id) => !reached.has(id)),
        ).toEqual([]);

        // Each typed endpoint is one installed route with its own entry.
        const typed = installs.filter(
          (install) => install.kind === "route" && install.registration === "environmentHttpApi",
        );
        expect(typed).toHaveLength(
          ROUTE_ENTRIES.filter((entry) => entry.registration === "environmentHttpApi").length,
        );

        // Every global middleware is named.
        const middleware = installs.flatMap((install) =>
          install.kind === "middleware" ? [install.registration] : [],
        );
        expect(middleware.toSorted()).toEqual(
          Object.values(ROUTE_REGISTRATIONS)
            .filter((registration) => registration.kind === "middleware")
            .map((registration) => registration.id)
            .toSorted(),
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(capturedOnly, platform(e2eSocket)))),
    60_000,
  );
});
