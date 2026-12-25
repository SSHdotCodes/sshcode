/**
 * Mounts `GET /api/e2e/ws` unless the `e2eSocket` server setting is `false`
 * (read once at start). Off, this layer adds nothing to the router, so the
 * path answers exactly what it answered before the socket existed.
 *
 * An open main session runs the same RPC server, handlers and per-socket
 * services as `/ws` (`ws.ts`), with the E2E context in place of the
 * authenticated session: plain JSON serialization (compression lives in the
 * record layer, §5.4), no `auth_sessions` bookkeeping for a device (§4.6),
 * never a local terminal client, and no outer request headers reach the
 * handlers. A session-mode socket runs as its login (`E2eSessionLogin.ts`)
 * and is marked connected like that login's `/ws` socket would be.
 * `E2eSocketRoute.test.ts` fails when the `/ws` composition changes without
 * this copy.
 *
 * @module E2eSocketRoute
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest } from "effect/http";
import { RpcServer } from "effect/rpc";
import * as SqlClient from "effect/sql/SqlClient";

import * as OwnerSession from "../auth/OwnerSession.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import { registerRoute, ROUTER_CONFIG, RouteGate } from "../http/routeRegistry.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as DefectReporter from "../observability/DefectReporter.ts";
import * as OtlpEndpointCheck from "../observability/OtlpEndpointCheck.ts";
import { rpcInstrumentationLayer } from "../observability/RpcInstrumentation.ts";
import { canManageApiKeys } from "../secrets/ApiKeyAccess.ts";
import { httpRequestProvenance } from "../requestProvenance.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import { servePreviewChannel } from "../preview/ServerBrowserStream.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import * as AcpRegistrySessions from "../provider/AcpRegistrySessions.ts";
import * as AgentTokenCost from "../provider/AgentTokenCost.ts";
import * as ProviderMaintenanceRunner from "../provider/providerMaintenanceRunner.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as SourceControlDiscovery from "../sourceControl/SourceControlDiscovery.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import { withTerminalOutputWindow } from "../terminal/OutputProtocol.ts";
import * as ThreadUsageService from "../usage/ThreadUsageService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import {
  AllWsRpcGroup,
  layerModelRoutingExtensionRpc,
  layerWsRpc,
  WS_RPC_SERVER_OPTIONS,
} from "../ws.ts";
import { layerSharedUpdatesJson } from "../wsSharedEncoding.ts";
import * as E2eChannels from "./E2eChannels.ts";
import * as E2eRequire from "./E2eRequire.ts";
import * as E2eSessionLogin from "./E2eSessionLogin.ts";
import {
  clientAnalyticsPropsOf,
  clientOriginOf,
  E2E_SOCKET_PATH,
  HalfOpenTables,
  serveE2eSocket,
  toRpcSession,
} from "./E2eSocket.ts";

/**
 * While the socket is mounted, the main routes are assembled behind the route
 * guard in `require` mode backed live by `E2eRequire`: while require is off
 * (the default), every plaintext request is allowed untouched; once require is
 * turned on, denied and encrypted-only routes are refused before their handlers
 * on plaintext while inner requests are still checked against the matched
 * registry entry (E6, review R1-M2). Off (`e2eSocket: false`): nothing.
 */
export const layerRouteGate = Layer.unwrap(
  Effect.gen(function* () {
    const current = yield* RouteGate;
    if (current.mode !== "off" || !(yield* E2eRequire.e2eSocketEnabled)) return Layer.empty;
    const requireService = Option.getOrUndefined(
      yield* Effect.serviceOption(E2eRequire.E2eRequire),
    );
    return Layer.succeed(RouteGate, {
      mode: "require" as const,
      isEnforced: () => E2eRequire.currentOf(requireService).enforced,
    });
  }),
);

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    if (!(yield* E2eRequire.e2eSocketEnabled)) return Layer.empty;
    const serverScope = yield* Effect.scope;
    const previewAutomationBroker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const serverBrowser = yield* ServerBrowser.ServerBrowser;
    const serverSelfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
    const maintenance = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
    const pullRequests = yield* PullRequestService.PullRequestService;
    const reviewGuides = yield* PullRequestReviewGuideService.PullRequestReviewGuideService;
    const sql = yield* SqlClient.SqlClient;
    const threadUsage = yield* ThreadUsageService.ThreadUsageService;
    const agentTokenCost = yield* AgentTokenCost.AgentTokenCost;
    const tables = new HalfOpenTables();
    // Inner HTTP requests (§8) run through this same router.
    const router = yield* HttpRouter.HttpRouter;
    const route = registerRoute(
      "e2eSocket",
      "GET",
      E2E_SOCKET_PATH,
      serveE2eSocket({
        tables,
        router,
        routerConfig: ROUTER_CONFIG,
        authenticateSession: E2eSessionLogin.authenticate,
        servePreview: (channel) => servePreviewChannel(serverBrowser, channel),
        serveRpc: (context, socket) =>
          Effect.flatMap(HttpServerRequest.HttpServerRequest, (outer) => {
            // The RPC protocol copies request headers into every request's
            // metadata; outer headers are relay-controlled, so pass none. The
            // whole session sees only this request, the RPC server included.
            const inner = Object.create(outer, {
              upgrade: { get: () => Effect.succeed(socket) },
              headers: { value: {} },
            }) as HttpServerRequest.HttpServerRequest;
            return Effect.gen(function* () {
              const session = toRpcSession(context);
              const clientOrigin = clientOriginOf(context.client);
              const clientAnalyticsProps = clientAnalyticsPropsOf(context.client);
              const analytics = yield* AnalyticsService.AnalyticsService;
              yield* analytics.record("client.connected", clientAnalyticsProps);
              // A login shows as connected, with this client's details, as on `/ws`.
              const login = context.session;
              if (login) {
                const sessions = yield* SessionStore.SessionStore;
                yield* sessions.recordClientConnection(login.sessionId, clientOrigin);
                yield* Effect.acquireRelease(sessions.markConnected(login.sessionId), () =>
                  sessions.markDisconnected(login.sessionId),
                );
              }
              // Inside the encrypted socket the owner's approved phone key is the proof. One
              // added after this login was checked counts from the phone's next connection.
              const directOwner =
                context.trustedOwnerPhone === false
                  ? false
                  : canManageApiKeys(session, httpRequestProvenance(outer), {
                      encrypted: true,
                    });
              const rpcHttpEffect = yield* Effect.gen(function* () {
                const { protocol, httpEffect } =
                  yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
                yield* RpcServer.make(AllWsRpcGroup, WS_RPC_SERVER_OPTIONS).pipe(
                  Effect.provide(
                    Layer.mergeAll(
                      layerModelRoutingExtensionRpc(session),
                      RpcAuthorization.layer(context.scopes, directOwner),
                      rpcInstrumentationLayer,
                    ),
                  ),
                  OwnerSession.withAuthenticatedSession(session, "e2e"),
                  Effect.provideService(RpcServer.Protocol, withTerminalOutputWindow(protocol)),
                  Effect.forkScoped,
                );
                // @effect-diagnostics-next-line returnEffectInGen:off
                return httpEffect.pipe(
                  Effect.provideService(HttpServerRequest.HttpServerRequest, inner),
                );
              }).pipe(
                Effect.provide(
                  layerWsRpc(
                    session,
                    clientOrigin,
                    clientAnalyticsProps,
                    previewAutomationBroker,
                    serverBrowser,
                    false,
                    directOwner,
                    serverScope,
                    undefined,
                    yield* Effect.scope,
                  ).pipe(
                    Layer.provide(
                      Layer.succeed(ThreadUsageService.ThreadUsageService, threadUsage),
                    ),
                    Layer.provide(Layer.succeed(AgentTokenCost.AgentTokenCost, agentTokenCost)),
                    Layer.provideMerge(layerSharedUpdatesJson),
                    Layer.provide(DefectReporter.layer),
                    Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
                    Layer.provide(AgentSessionScanner.layer),
                    Layer.provide(AcpRegistrySessions.layer),
                    Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
                    Layer.provide(
                      Layer.succeed(
                        ProviderMaintenanceRunner.ProviderMaintenanceRunner,
                        maintenance,
                      ),
                    ),
                    Layer.provide(
                      Layer.succeed(ServerSelfUpdate.ServerSelfUpdate, serverSelfUpdate),
                    ),
                    Layer.provide(
                      Layer.succeed(PullRequestService.PullRequestService, pullRequests),
                    ),
                    Layer.provide(OtlpEndpointCheck.layer),
                    Layer.provide(
                      Layer.succeed(
                        PullRequestReviewGuideService.PullRequestReviewGuideService,
                        reviewGuides,
                      ),
                    ),
                    Layer.provide(
                      SourceControlDiscovery.layer.pipe(
                        Layer.provide(
                          SourceControlProviderRegistry.layer.pipe(
                            Layer.provide(SourceControlBuiltInDrivers.layer),
                            Layer.provideMerge(GitVcsDriver.layer),
                            Layer.provide(
                              VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer)),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              );
              yield* rpcHttpEffect;
            }).pipe(
              Effect.scoped,
              // Causes can carry request data; log only that it happened.
              Effect.catchCause(() => Effect.logWarning("An end-to-end RPC session failed.")),
              Effect.provideService(HttpServerRequest.HttpServerRequest, inner),
            );
          }),
      }),
    );
    // View grants for channel sockets (A-E15a), in memory for this server's life.
    return route.pipe(Layer.provide(E2eChannels.layer));
  }),
);
