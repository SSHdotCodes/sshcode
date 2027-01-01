import * as ProjectService from "../project/ProjectService.ts";
import * as XPostReader from "../xPost/XPostReader.ts";
import * as XSearch from "../xPost/XSearch.ts";
import { XPostToolkit } from "./toolkits/xPost/tools.ts";
import * as XPostHandlers from "./toolkits/xPost/handlers.ts";
import { presentXPost } from "./toolkits/xPost/result.ts";
import { CardToolkit, registerEagerCardsCheck } from "./toolkits/cards/tools.ts";
import * as CardHandlers from "./toolkits/cards/handlers.ts";
import { DebugToolkit } from "./toolkits/debug/tools.ts";
import { WorkflowToolkit } from "./toolkits/workflows/tools.ts";
import * as WorkflowHandlers from "./toolkits/workflows/handlers.ts";
import * as DebugHandlers from "./toolkits/debug/handlers.ts";
import { ModelPreferencesToolkit } from "./toolkits/modelPreferences/tools.ts";
import * as ModelRoutingHook from "../modelRouting/ModelRoutingHook.ts";
import * as ModelPreferencesHandlers from "./toolkits/modelPreferences/handlers.ts";
import { ModelRoutingExtensionToolkit } from "./toolkits/modelRoutingExtension/tools.ts";
import * as ModelRoutingExtensionHandlers from "./toolkits/modelRoutingExtension/handlers.ts";
import * as ModelPreferences from "../provider/ModelPreferences.ts";
import * as LiveProgress from "../liveProgress/LiveProgress.ts";
import { ProgressToolkit } from "./toolkits/progress/tools.ts";
import * as ProgressHandlers from "./toolkits/progress/handlers.ts";
import * as ComputerUseService from "../computer/ComputerUseService.ts";
import * as ComputerHandlers from "./toolkits/computer/handlers.ts";
import {
  ComputerScreenshotTool,
  ComputerScreenshotToolkit,
  ComputerStandardToolkit,
} from "./toolkits/computer/tools.ts";
import {
  advertisedJsonSchema,
  advertisedOutputSchema,
  advertisedToolOutputSchema,
} from "./advertisedJsonSchema.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import { AiError, McpProtocol, McpSchema, McpServer, Tool, type Toolkit } from "effect/ai";
import { HttpBody, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpEffect from "effect/http/HttpEffect";
import {
  agentBehaviorLevels,
  ComputerUseError,
  DeviceToolError,
  OrchestratorMcpFailure,
  OrchestratorMcpSubagentTarget,
  PreviewAutomationError,
  type PreviewAutomationSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import { routerActive } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as BrowserObservations from "../preview/BrowserObservations.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ChatControls from "../sessionBoxes/chatControls.ts";
import * as AgentToolPolicy from "./AgentToolPolicy.ts";
import { attachBoardToolResults, settleBoardReads } from "./teamBoardToolResults.ts";
import { type ToolInput, toolInputReader } from "./repairToolInput.ts";
import { toolInputAdvice } from "./toolInputAdvice.ts";
import { withoutDeleteBytes } from "../utils/deleteCharacters.ts";
import {
  agentToolListForScope,
  agentToolNames,
  callerIsClaudeBot,
  callerReadsGeminiSchemas,
  rewriteToolsListBody,
  type ToolsListTransform,
  withGeminiSafeEnums,
  withBotAlwaysLoad,
  withToolMeta,
  withTeamBoardToolMeta,
  withTeamBoardHandOffs,
  withoutGrades,
  withAutoTarget,
  toolsListRequestIds,
} from "./AgentToolCatalog.ts";
import {
  callerIgnoresOutputSchema,
  callerReadsShortTexts,
  callerShowsStructuredContent,
  resolveMcpProviderInstance,
  withCompactAgentCatalog,
  withoutOutputSchema,
} from "./EagerAgentToolCatalog.ts";
import { deferMcpCatalogFor, layerDeferredMcpDispatcher } from "./DeferredMcpCatalog.ts";

import * as DeviceService from "../device/DeviceService.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { LINK_FILES_TOOL } from "../orchestration-v2/ThreadLinks.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { refreshesLinkFilesCatalog } from "./LinkFilesCatalog.ts";
import { httpRequestProvenance } from "../requestProvenance.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpLiveNotifications from "./McpLiveNotifications.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as LocalFiles from "../assets/LocalFileAttachments.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { presentBrowserAnswer } from "./toolkits/preview/answerText.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import * as PreviewControlsHandlers from "./toolkits/previewControls/handlers.ts";
import { EnvironmentToolkit, McpServerManagementToolkit } from "./toolkits/environment/tools.ts";
import * as EnvironmentHandlers from "./toolkits/environment/handlers.ts";
import { ProjectListToolkit, ProjectToolkit } from "./toolkits/project/tools.ts";
import * as ProjectHandlers from "./toolkits/project/handlers.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import * as AttachmentHandlers from "./toolkits/attachment/handlers.ts";
import {
  PendingRequestToolkit,
  ThreadSearchToolkit,
  ThreadToolkit,
} from "./toolkits/thread/tools.ts";
import * as ThreadHandlers from "./toolkits/thread/handlers.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as QaSandbox from "../preview/QaSandbox.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import * as MonitorMcpService from "./MonitorMcpService.ts";
import { MergeTaskToolkit, OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import * as PreviewHandlers from "./toolkits/preview/handlers.ts";
import {
  PreviewSnapshotTool,
  PreviewSnapshotToolkit,
  PreviewStandardToolkit,
} from "./toolkits/preview/tools.ts";
import * as WorktreeHandlers from "./toolkits/worktree/handlers.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";
import * as WorktreeMcpService from "./WorktreeMcpService.ts";
import * as PullRequestsHandlers from "./toolkits/pullRequests/handlers.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import * as DeviceHandlers from "./toolkits/device/handlers.ts";
import {
  DeviceScreenshotTool,
  DeviceScreenshotToolkit,
  DeviceStandardToolkit,
} from "./toolkits/device/tools.ts";
import * as HtmlHandlers from "./toolkits/html/handlers.ts";
import { HtmlPreviewTool, HtmlPreviewToolkit, HtmlRenderToolkit } from "./toolkits/html/tools.ts";
import { MCP_HTTP_PATH } from "../httpCors.ts";
import { requestOriginUrl } from "../requestOriginUrl.ts";
import { registerMcpHttp } from "../http/routeRegistry.ts";
import * as TeamBoard from "../teamBoard/TeamBoard.ts";
import * as ThreadLinkFiles from "../orchestration-v2/ThreadLinkFiles.ts";
import { TEAM_BOARD_TOOL } from "../teamBoard/model.ts";
import * as BotHandlers from "./toolkits/bots/handlers.ts";
import { BotToolkit } from "./toolkits/bots/tools.ts";
import { guardBotToolCall, setShowCardAvailable } from "../bots/botsRuntime.ts";
import { registerListedAgentTools } from "./listedAgentTools.ts";
import { onToolSwitched } from "./toolSwitch.ts";

/** Where an MCP client discovers how to sign in (RFC 9728), at this request's own origin. */
export const mcpResourceMetadataUrl = (request: HttpServerRequest.HttpServerRequest) =>
  requestOriginUrl(request).pipe(
    Option.map((url) => `${url.origin}/.well-known/oauth-protected-resource/mcp`),
  );

/**
 * Agents SSHCode launched carry a registry token and must never be sent into
 * an OAuth flow when it dies: they cannot open a browser, and a sign-in
 * would mint a credential that outlives their session. Only a request that
 * does not look like a provider token is pointed at the OAuth metadata.
 */
const unauthorized = (input: {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly presentedToken: boolean;
  readonly offerOAuth: boolean;
}) => {
  const metadataUrl = input.offerOAuth
    ? Option.getOrUndefined(mcpResourceMetadataUrl(input.request))
    : undefined;
  const challenge = [
    "Bearer",
    [
      ...(metadataUrl === undefined ? [] : [`resource_metadata="${metadataUrl}"`]),
      ...(input.presentedToken ? ['error="invalid_token"'] : []),
    ].join(", "),
  ]
    .filter((part) => part.length > 0)
    .join(" ");
  return HttpServerResponse.jsonUnsafe(
    {
      error: "invalid_mcp_credential",
      message: "A valid SSHCode MCP credential is required.",
    },
    {
      status: 401,
      headers: {
        "cache-control": "no-store",
        "www-authenticate": challenge,
      },
    },
  );
};

/**
 * Resolves a bearer token that is not a provider-session token: an OAuth
 * client signed in from outside T3. Undefined when the token is not one.
 */
export class McpClientAuthenticator extends Context.Service<
  McpClientAuthenticator,
  {
    readonly authenticate: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<McpInvocationContext.McpInvocationScope | undefined>;
  }
>()("t3/mcp/McpHttpServer/McpClientAuthenticator") {}

type AuthenticatedHttpEffect = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  McpInvocationContext.McpInvocationContext
>;

type McpAuthMiddleware = (
  httpEffect: AuthenticatedHttpEffect,
) => Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  HttpServerRequest.HttpServerRequest
>;

/**
 * Text that was cut to a length can end in half an emoji, which JSON writes as an escape of its own.
 * Codex cannot read an answer with one: the call fails there although the tool did its work. The
 * escape of U+FFFD has the same length.
 */
const withoutHalfCharacterBytes = (bytes: Uint8Array): Uint8Array => {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!buffer.includes("\\ud")) return bytes;
  // Latin-1 keeps every byte as it is.
  const text = buffer
    .toString("latin1")
    .replace(/\\(?:\\|ud[89a-f][0-9a-f]{2})/g, (escape) =>
      escape === "\\\\" ? escape : "\\ufffd",
    );
  return Buffer.from(text, "latin1");
};

const readableBytes = (bytes: Uint8Array): Uint8Array =>
  withoutHalfCharacterBytes(withoutDeleteBytes(bytes));

const withReadableTextInBody = (
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse => {
  const body = response.body;
  if (body._tag === "Uint8Array") {
    const bytes = readableBytes(body.body);
    return bytes === body.body
      ? response
      : HttpServerResponse.setBody(response, HttpBody.uint8Array(bytes, body.contentType));
  }
  if (body._tag === "Stream") {
    return HttpServerResponse.setBody(
      response,
      HttpBody.stream(Stream.map(body.stream, readableBytes), body.contentType, body.contentLength),
    );
  }
  return response;
};

export const normalizeMcpHttpResponse = (
  sent: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse => {
  // Tool results carry command output and other chats' text into an agent's context.
  const response = withReadableTextInBody(sent);
  const bodyIsEmpty =
    response.body._tag === "Empty" ||
    (response.body._tag === "Uint8Array" && response.body.contentLength === 0) ||
    (response.body._tag === "Raw" && response.body.contentLength === 0);
  return response.status === 200 && bodyIsEmpty
    ? HttpServerResponse.setStatus(response, 202)
    : response;
};

/**
 * Hide tools the caller's policy and credential cannot use. Effect's own
 * `tools/list` does not see the HTTP caller, so the filter runs on the
 * response. A client that cached an older list is still refused at `tools/call`.
 */
/** Claude Code 2.1+ honors `anthropic/alwaysLoad` so High's live progress tool isn't deferred. */
/** Eager cards (Token use High or a bot chat) must not be deferred by Claude Code either. */
const withEagerCardToolMeta = withToolMeta({ show_card: { "anthropic/alwaysLoad": true } });
const withHighTokenToolMeta = withToolMeta({
  report_progress: { "anthropic/alwaysLoad": true },
});

/**
 * How one caller's `tools/list` is filtered and rewritten: which tools it sees, the per-tool
 * transform and the catalog transform. Settings > Agents measures its token cost line with it.
 */
export const agentToolsListRewrite = (
  current: Pick<
    Effect.Success<typeof AgentToolPolicy.currentAgentToolPolicyState>,
    "policy" | "agentBehavior" | "providerInstances" | "grading" | "teamBoardHandOffs"
  > & { readonly hostPlatform?: NodeJS.Platform },
  scope: McpInvocationContext.McpInvocationScope,
  chatControls: Pick<ChatControls.ChatControls["Service"], "subagentsEnabled">,
  board?: Pick<TeamBoard.TeamBoard["Service"], "toolListed" | "isSubagent">,
  linkFilesListed?: ThreadLinkFiles.ThreadLinkFiles["Service"]["toolListed"],
) => {
  const lowTokens = current.agentBehavior.tokens === "low";
  const instanceId = scope.thread?.providerInstanceId;
  const instances: Readonly<Record<string, { readonly driver: string } | undefined>> =
    current.providerInstances;
  const claude =
    instanceId !== undefined &&
    (resolveMcpProviderInstance(instances, instanceId)?.driver ?? instanceId) === "claudeAgent";
  const { compact, deferred, eagerCards, visible } = agentToolListForScope(
    current,
    scope,
    chatControls,
    board?.toolListed,
    linkFilesListed,
  );
  const child = scope.thread !== undefined && board?.isSubagent(scope.thread.threadId) === true;
  // Settings' grading switch: off removes the `grades` input, so it costs nothing.
  const transforms = [
    ...(claude && child ? [withTeamBoardToolMeta] : []),
    ...(current.grading ? [] : [withoutGrades]),
    ...(current.agentBehavior.tokens === "high" ? [withHighTokenToolMeta] : []),
    ...(lowTokens ||
    deferred ||
    compact ||
    callerReadsShortTexts(current.providerInstances, instanceId)
      ? [withCompactAgentCatalog]
      : []),
    ...(callerIgnoresOutputSchema(current.providerInstances, instanceId)
      ? [withoutOutputSchema]
      : []),
    ...(callerReadsGeminiSchemas(current.providerInstances, scope.thread?.providerInstanceId)
      ? [withGeminiSafeEnums]
      : []),
    ...(eagerCards ? [withEagerCardToolMeta] : []),
    // Claude Code otherwise defers a bot's everyday tools behind ToolSearch.
    ...(callerIsClaudeBot(current.providerInstances, scope) ? [withBotAlwaysLoad] : []),
    withTeamBoardHandOffs(current.teamBoardHandOffs),
    // Last, so compaction cannot restore the wording.
    withAutoTarget(routerActive()),
  ];
  const transform: ToolsListTransform | undefined =
    transforms.length === 0
      ? undefined
      : (tool) => transforms.reduce((next, apply) => apply(next), tool);
  const catalogTransform =
    lowTokens || deferred
      ? deferMcpCatalogFor({
          low: lowTokens,
          eagerCards,
          eagerTeamBoard: lowTokens && child && visible(TEAM_BOARD_TOOL),
        })
      : undefined;
  return { visible, transform, catalogTransform };
};

const filterToolsListResponse = (
  response: HttpServerResponse.HttpServerResponse,
  scope: McpInvocationContext.McpInvocationScope,
  live: McpLiveNotifications.McpLiveNotifications["Service"],
) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const raw = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
    const ids = toolsListRequestIds(raw);
    if (ids === undefined) return response;
    const current = yield* AgentToolPolicy.currentAgentToolPolicyState;
    if (!current.available) {
      // An error must not replace a client's cached catalog with an empty list.
      return HttpServerResponse.text("SSHCode tool settings are temporarily unavailable.", {
        status: 503,
        headers: { "cache-control": "no-store" },
      });
    }
    const board = Option.getOrUndefined(yield* Effect.serviceOption(TeamBoard.TeamBoard));
    const files = Option.getOrUndefined(
      yield* Effect.serviceOption(ThreadLinkFiles.ThreadLinkFiles),
    );
    const chatControls = Option.getOrElse(
      yield* Effect.serviceOption(ChatControls.ChatControls),
      () => ChatControls.make().store,
    );
    const refreshes = refreshesLinkFilesCatalog(
      current.providerInstances,
      scope.thread?.providerInstanceId,
    );
    const sessionId = request.headers["mcp-session-id"];
    const snapshot = sessionId === undefined ? undefined : live.linkFilesCatalog(sessionId, scope);
    const providerCatalog = scope.linkFilesCatalog;
    const { visible, transform, catalogTransform } = agentToolsListRewrite(
      current,
      scope,
      chatControls,
      board,
      (threadId) =>
        (refreshes || (snapshot !== undefined && snapshot.inFirstList !== false)) &&
        files?.toolListed(threadId) === true,
    );
    // Start with the usable links at the first successful list. A harness that
    // caches that catalog cannot acquire the tool later in the same session.
    const observeCatalog =
      refreshes || snapshot === undefined || providerCatalog === undefined
        ? catalogTransform
        : (tools: ReadonlyArray<unknown>) => {
            const listed = tools.some(
              (tool) =>
                typeof tool === "object" &&
                tool !== null &&
                "name" in tool &&
                tool.name === LINK_FILES_TOOL,
            );
            snapshot.inFirstList ??= listed;
            snapshot.inLastList = listed;
            providerCatalog.latest = snapshot;
            return catalogTransform?.(tools) ?? tools;
          };
    const rewrite = (text: string) =>
      rewriteToolsListBody(text, ids, visible, transform, observeCatalog);
    const body = response.body;
    if (body._tag === "Uint8Array") {
      const text = body.text ?? new TextDecoder().decode(body.body);
      const next = rewrite(text);
      if (next === text) return response;
      return HttpServerResponse.setBody(response, HttpBody.text(next, body.contentType));
    }
    if (body._tag === "Stream") {
      // Each chunk is one frame. A JSON message split across chunks is left intact.
      const decoder = new TextDecoder();
      return HttpServerResponse.setBody(
        response,
        HttpBody.stream(
          Stream.map(body.stream, (chunk) => {
            const text = decoder.decode(chunk);
            const next = rewrite(text);
            return next === text ? chunk : Buffer.from(next);
          }),
          body.contentType,
        ),
      );
    }
    return response;
  });

// Session tokens are `<payload>.<signature>`; registry tokens are a bare base64url secret.
const looksLikeProviderToken = (token: string) => token.length > 0 && !token.includes(".");

/**
 * GET SSE needs `text/event-stream`. POST still requires JSON as well; the
 * official client asks for only the event stream on the idle GET.
 * A `q=0` parameter rejects that type, matching Effect's POST media-type check.
 */
const acceptsEventStream = (header: string | undefined): boolean => {
  if (header === undefined) return false;
  return header.split(",").some((part) => {
    const [mediaType, ...parameters] = part.split(";");
    if (mediaType?.trim().toLowerCase() !== "text/event-stream") return false;
    const quality = parameters
      .map((parameter) => parameter.trim().toLowerCase())
      .find((parameter) => parameter.startsWith("q="));
    if (quality === undefined) return true;
    const value = Number(quality.slice(2));
    return Number.isFinite(value) && value > 0 && value <= 1;
  });
};

const makeMcpAuthMiddleware = Effect.gen(function* () {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const live = yield* McpLiveNotifications.McpLiveNotifications;
  const clients = yield* Effect.serviceOption(McpClientAuthenticator);
  const settings = yield* ServerSettings.ServerSettingsService;
  return Effect.fn("McpHttpServer.authenticateRequest")(function* (httpEffect) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // The transport allows no browser Origin; refuse it before credentials, as the MCP spec requires.
    if (request.headers.origin !== undefined) return HttpServerResponse.empty({ status: 403 });
    const authorization = request.headers.authorization;
    const token =
      authorization?.startsWith("Bearer ") === true
        ? authorization.slice("Bearer ".length).trim()
        : "";
    const invocation =
      (yield* registry.resolve(token)) ??
      (Option.isSome(clients) && token.length > 0
        ? yield* clients.value.authenticate(request)
        : undefined);
    if (!invocation) {
      // Without this the only symptom of a dead credential is the agent
      // quietly losing the whole `t3-code` toolkit for the rest of its
      // session, with nothing on the server to explain why. A teardown DELETE
      // with a revoked token is normal client shutdown (e.g. Codex closing its
      // MCP client after thread unload), not an active agent losing tools.
      const reason = token.length === 0 ? "missing_bearer_token" : "unknown_or_expired_token";
      if (request.method === "DELETE" && token.length > 0) {
        yield* Effect.logDebug("rejected MCP request with an unusable credential", { reason });
      } else {
        yield* Effect.logWarning("rejected MCP request with an unusable credential", { reason });
      }
      return unauthorized({
        request,
        presentedToken: token.length > 0,
        offerOAuth: Option.isSome(clients) && !looksLikeProviderToken(token),
      });
    }
    // FindMyWay rejects a second GET /mcp, and Effect already registered one
    // that returns 405. Auth runs before that handler, so the idle stream
    // replaces it here. PUT, PATCH, and OPTIONS stay on Effect's 405, whose
    // Allow header remains "POST, DELETE".
    if (request.method === "GET") {
      if (!acceptsEventStream(request.headers.accept)) {
        return HttpServerResponse.empty({ status: 406 });
      }
      return yield* live
        .listen({
          sessionId: request.headers["mcp-session-id"],
          protocolVersion: request.headers["mcp-protocol-version"],
          scope: invocation,
        })
        .pipe(
          Effect.map((stream) =>
            HttpServerResponse.stream(stream.events, {
              contentType: "text/event-stream",
              headers: {
                "cache-control": "no-cache, no-transform",
                connection: "keep-alive",
                "mcp-session-id": stream.sessionId,
                "mcp-protocol-version": stream.protocolVersion,
              },
            }),
          ),
          Effect.catchTags({
            McpListenMissingSession: () =>
              Effect.succeed(HttpServerResponse.empty({ status: 400 })),
            McpListenUnknownSession: () =>
              Effect.succeed(HttpServerResponse.empty({ status: 404 })),
            McpListenAlreadyAttached: () =>
              Effect.succeed(HttpServerResponse.empty({ status: 409 })),
            McpListenProtocolMismatch: () =>
              Effect.succeed(
                HttpServerResponse.jsonUnsafe(
                  {
                    jsonrpc: "2.0",
                    id: null,
                    error: {
                      code: McpSchema.HEADER_MISMATCH_ERROR_CODE,
                      message:
                        "MCP-Protocol-Version header does not match negotiated protocol version",
                    },
                  },
                  { status: 400 },
                ),
              ),
          }),
        );
    }

    // Effect does not bind a session id to the credential that initialized it.
    // Refuse a foreign namespace or environment before POST or DELETE reaches
    // that handler, so it cannot drop the owner's idle listener.
    const presentedSession = request.headers["mcp-session-id"];
    if (
      (request.method === "POST" || request.method === "DELETE") &&
      presentedSession !== undefined &&
      presentedSession.length > 0
    ) {
      const access = yield* live.authorizeExistingSession({
        sessionId: presentedSession,
        scope: invocation,
      });
      if (access === "foreign") {
        return HttpServerResponse.empty({ status: 404 });
      }
    }

    // Settings are captured when this middleware is built and supplied to the
    // request. A failed read must stay inside `filterToolsListResponse` so
    // tools/list returns 503 instead of an empty catalog.
    const authenticated = Effect.suspend(() => {
      const boardReads: Array<TeamBoard.BoardReadSettlement> = [];
      return Effect.gen(function* () {
        const response = yield* httpEffect.pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...invocation,
            arrivedThroughProxy: httpRequestProvenance(request).proxied,
            acknowledgeBoardRead: (settle) => boardReads.push(settle),
          }),
        );
        // Effect adds mcp-session-id inside initialize, after this effect returns,
        // via appendPreResponseHandlerUnsafe. Appending ours now runs second and
        // sees that header. Headers are lowercase.
        yield* HttpEffect.appendPreResponseHandler((_request, next) => {
          if (next.status < 200 || next.status >= 300) return Effect.succeed(next);
          const sessionId = next.headers["mcp-session-id"];
          if (sessionId === undefined || sessionId.length === 0) return Effect.succeed(next);
          return live
            .bindInitializedSession({
              sessionId,
              protocolVersion: next.headers["mcp-protocol-version"] ?? "2025-06-18",
              scope: invocation,
            })
            .pipe(Effect.as(next));
        });
        if (request.method === "DELETE" && response.status === 204) {
          const sessionId = request.headers["mcp-session-id"];
          if (sessionId !== undefined && sessionId.length > 0) {
            yield* live.endSession(sessionId);
          }
        }
        const board = Option.getOrUndefined(yield* Effect.serviceOption(TeamBoard.TeamBoard));
        return yield* filterToolsListResponse(response, invocation, live).pipe(
          Effect.flatMap((filtered) =>
            attachBoardToolResults(filtered, invocation, board, boardReads),
          ),
          Effect.map(normalizeMcpHttpResponse),
        );
      }).pipe(
        Effect.onExit((exit) =>
          exit._tag === "Success" ? Effect.void : settleBoardReads(boardReads, false),
        ),
      );
    });
    return yield* authenticated.pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, settings),
    );
  }) satisfies McpAuthMiddleware;
}).pipe(Effect.withSpan("McpHttpServer.makeAuthMiddleware"));

const layerMcpAuthMiddleware = HttpRouter.middleware<{
  provides: McpInvocationContext.McpInvocationContext;
}>()(makeMcpAuthMiddleware).layer;

/**
 * Claude Code moves an MCP result above its output limit to a file and hands
 * the agent a notice instead, so a snapshot that carries the full
 * accessibility tree and page text loses its locators too. Keep it near
 * 20 KB and tell the agent what was cut. The short `omitted` notes may go a
 * little over; the provider limit is far above this.
 */
export const MAX_SNAPSHOT_TEXT_BYTES = 20_000;
const MAX_SNAPSHOT_IDENTIFIER_CHARS = 2_048;
const isInvalidParams = Schema.is(McpSchema.InvalidParams);
const encodeJsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const cutText = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}…` : text;

export class PreviewScreenshotSaveError extends Schema.TaggedError<PreviewScreenshotSaveError>()(
  "PreviewScreenshotSaveError",
  { screenshotPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not save the screenshot to ${this.screenshotPath}. Without \`save\` you still get the picture.`;
  }
}
const isPreviewScreenshotSaveError = Schema.is(PreviewScreenshotSaveError);

const MAX_SCREENSHOT_SITE_SLUG_LENGTH = 40;

/**
 * Clicks use the page's own pixels. A wide page's picture is made smaller and a
 * narrow one's is sharper, so a place read off it would land beside the button.
 */
const pictureToPage = (screenshot: PreviewAutomationSnapshot["screenshot"]) => {
  const ratio = (screenshot.pageWidth ?? screenshot.width) / screenshot.width;
  return Math.abs(ratio - 1) < 0.002
    ? {}
    : { clickAt: `picture x/y × ${Number(ratio.toFixed(4))}` };
};

/** Hostname reduced to a filename-safe slug, matching the desktop's own screenshot names. */
const screenshotSiteSlug = (rawUrl: string): string => {
  try {
    const slug = new URL(rawUrl).hostname
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_SCREENSHOT_SITE_SLUG_LENGTH)
      .replace(/-+$/g, "");
    return slug || "site";
  } catch {
    return "site";
  }
};

/** Writes the snapshot PNG under the browser artifacts directory and returns its path. */
const saveScreenshot = Effect.fn("McpHttpServer.saveScreenshot")(function* (
  pageUrl: string,
  data: Uint8Array,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const millis = yield* Clock.currentTimeMillis;
  const crypto = yield* Crypto.Crypto;
  // Two saves in the same millisecond must not overwrite each other.
  const unique = (yield* crypto.randomUUIDv4().pipe(Effect.orDie)).slice(0, 8);
  const fileName = `browser-screenshot-${screenshotSiteSlug(pageUrl)}-${millis.toString(36)}-${unique}.png`;
  const screenshotPath = path.join(config.browserArtifactsDir, fileName);
  yield* fileSystem.makeDirectory(config.browserArtifactsDir, { recursive: true }).pipe(
    Effect.andThen(fileSystem.writeFile(screenshotPath, data)),
    Effect.mapError((cause) => new PreviewScreenshotSaveError({ screenshotPath, cause })),
  );
  return screenshotPath;
});

const isPreviewAutomationError = Schema.is(PreviewAutomationError);

const imageInputAdvice = (failure: unknown) =>
  AiError.isAiError(failure) && failure.reason._tag === "ToolParameterValidationError"
    ? toolInputAdvice(failure.reason.toolName, failure.reason.description)
    : undefined;

const previewSnapshotFailure = <E>(cause: Cause.Cause<E>) => {
  if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
    return Effect.failCause(cause).pipe(Effect.orDie);
  }
  const failures = cause.reasons.filter(Cause.isFailReason);
  const firstFailure = failures[0]?.error;
  const errorTag =
    typeof firstFailure === "object" &&
    firstFailure !== null &&
    "_tag" in firstFailure &&
    typeof firstFailure._tag === "string"
      ? firstFailure._tag
      : "PreviewSnapshotError";
  // Preview errors build their message on the server, never from page output,
  // and it tells the agent what to do next, such as falling back to a shell browser.
  // Parameter errors describe the agent's own input, such as an invalid includeImage.
  const message =
    imageInputAdvice(firstFailure) ??
    (isPreviewAutomationError(firstFailure) ||
    isPreviewScreenshotSaveError(firstFailure) ||
    AiError.isAiError(firstFailure)
      ? firstFailure.message
      : undefined);
  const result = new McpSchema.CallToolResult({
    isError: true,
    structuredContent: {
      error: {
        _tag: errorTag,
        operation: "snapshot",
        failureCount: failures.length,
        ...(message === undefined ? {} : { message }),
      },
    },
    // Some clients show only the text content and others only structuredContent, so both carry it.
    content: [{ type: "text", text: `Preview snapshot failed: ${message ?? `${errorTag}.`}` }],
  });
  return Effect.logWarning("preview snapshot failed", {
    operation: "snapshot",
    errorTag,
    failureCount: failures.length,
  }).pipe(Effect.as(result));
};

const isCallToolResult = Schema.is(McpSchema.CallToolResult);
const MAX_RECORDED_MCP_OUTPUT_BYTES = 16_384;

function truncateRecordedText(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const cut = Buffer.from(text, "utf8")
    .subarray(0, maxBytes)
    .toString("utf8")
    .replace(/\uFFFD$/u, "");
  return `${cut}…`;
}

function boundRecordedJson(value: unknown, maxBytes: number): unknown {
  if (value === undefined) return undefined;
  let json: string;
  try {
    json = JSON.stringify(value) ?? String(value);
  } catch {
    return undefined;
  }
  if (Buffer.byteLength(json, "utf8") <= maxBytes) return value;
  return truncateRecordedText(json, maxBytes);
}

/**
 * Produces a bounded, image-free copy of an MCP `CallToolResult` so ACP
 * harnesses that omit MCP outputs on `tool_call_update` (such as `agy acp`)
 * still retain delegation IDs, MCP error flags, and readable output.
 */
function recordedMcpToolOutput(result: McpSchema.CallToolResult): unknown | undefined {
  const textBlocks: Array<{ readonly type: "text"; readonly text: string }> = [];
  let remainingTextBytes = MAX_RECORDED_MCP_OUTPUT_BYTES;
  for (const block of result.content) {
    if (block.type !== "text" || block.text.length === 0 || remainingTextBytes <= 0) continue;
    const text = truncateRecordedText(block.text, remainingTextBytes);
    remainingTextBytes -= Buffer.byteLength(text, "utf8");
    textBlocks.push({ type: "text", text });
  }
  if (result.isError === true) {
    const structured =
      result.structuredContent === undefined
        ? undefined
        : boundRecordedJson(result.structuredContent, MAX_RECORDED_MCP_OUTPUT_BYTES);
    return {
      isError: true,
      ...(structured === undefined ? {} : { structuredContent: structured }),
      ...(textBlocks.length > 0 ? { content: textBlocks } : {}),
    };
  }
  if (result.structuredContent !== undefined) {
    const bounded = boundRecordedJson(result.structuredContent, MAX_RECORDED_MCP_OUTPUT_BYTES);
    if (typeof bounded !== "string") return bounded;
    const compact = compactDynamicToolOutput(result);
    return compact !== undefined ? compact : bounded;
  }
  if (textBlocks.length === 0) return undefined;
  if (textBlocks.length === 1) {
    const only = textBlocks[0]!.text;
    try {
      const parsed: unknown = JSON.parse(only);
      if (parsed !== null && typeof parsed === "object") return parsed;
    } catch {
      // Non-JSON text result: keep the bounded content block.
    }
  }
  return textBlocks;
}

/** `payload` is what the program sent, unrepaired: its adapter finds the result by that. */
const recordMcpToolCallResult = (
  mcpSessions: McpProviderSessions.McpProviderSessions["Service"] | undefined,
  toolName: string,
  payload: unknown,
  result: unknown,
): Effect.Effect<void> => {
  if (mcpSessions === undefined || !isCallToolResult(result)) return Effect.void;
  return Effect.serviceOption(McpInvocationContext.McpInvocationContext).pipe(
    Effect.flatMap((invocation) => {
      const threadId = Option.isSome(invocation) ? invocation.value.thread?.threadId : undefined;
      if (threadId === undefined) return Effect.void;
      const output = recordedMcpToolOutput(result);
      if (output === undefined) return Effect.void;
      return mcpSessions.recordToolResult(threadId, toolName, payload, output);
    }),
  );
};

/** Whether the calling chat's program shows its model an answer's data instead of its text. */
const showsStructuredContent = Effect.gen(function* () {
  const scope = Option.getOrUndefined(
    yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
  );
  const { providerInstances } = yield* AgentToolPolicy.currentAgentToolPolicyState;
  return callerShowsStructuredContent(providerInstances, scope?.thread?.providerInstanceId);
});

/** Presents a browser answer to the programs that would otherwise show its model escaped JSON. */
const inPlainText = (result: McpSchema.CallToolResult) => {
  const text = result.isError ? undefined : presentBrowserAnswer(result);
  return text === undefined
    ? Effect.succeed(result)
    : Effect.map(showsStructuredContent, (shows) => (shows ? text : result));
};

/** Adds to an answer which arguments the call sent in vain, so nobody trusts a filter that never ran. */
const tellIgnored =
  (note: string | undefined) =>
  <A, E, R>(answer: Effect.Effect<A, E, R>) => {
    if (note === undefined) return answer;
    return answer.pipe(
      Effect.mapError((error) =>
        isInvalidParams(error)
          ? new McpSchema.InvalidParams({ ...error, message: `${error.message}\n${note}` })
          : error,
      ),
      Effect.map((result) =>
        isCallToolResult(result)
          ? new McpSchema.CallToolResult({
              ...result,
              content: [...result.content, { type: "text", text: note }],
              // Claude Code shows its model structuredContent in place of the text.
              ...(Predicate.isObject(result.structuredContent)
                ? {
                    structuredContent: Object.assign({}, result.structuredContent, { _note: note }),
                  }
                : {}),
            })
          : result,
      ),
    );
  };

const inputFailure = (text: string) =>
  new McpSchema.CallToolResult({ isError: true, content: [{ type: "text", text }] });

const registerPreviewSnapshot = Effect.fn("McpHttpServer.registerPreviewSnapshot")(function* () {
  const server = yield* McpServer.McpServer;
  const mcpSessions = Option.getOrUndefined(
    yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions),
  );
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const qa = yield* QaSandbox.QaSandbox;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  // The MCP tool runner only supplies the client, so hand the save path its services here.
  const saveServices = yield* Effect.context<
    ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path | Crypto.Crypto
  >();
  const built = yield* PreviewSnapshotToolkit;
  const observations = yield* BrowserObservations.BrowserObservations;
  const tool = PreviewSnapshotTool;
  const readInput = toolInputReader(tool);
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: advertisedJsonSchema(tool),
      annotations: {
        ...Context.getOption(tool.annotations, Tool.Title).pipe(
          Option.map((title) => ({ title })),
          Option.getOrUndefined,
        ),
        readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
        destructiveHint: Context.get(tool.annotations, Tool.Destructive),
        idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
        openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
      },
    }),
    annotations: tool.annotations,
    // preview_snapshot is registered by hand, so the policy gate has to sit here
    // rather than in registerImageTool. A denial returns before the broker.
    handle: (sent) => {
      const { input, problem } = readInput(sent);
      const payload = input as Tool.Parameters<typeof tool>;
      return AgentToolPolicy.refuseUnavailableAgentTool(tool.name).pipe(
        Effect.flatMap((denied) => {
          if (denied !== undefined) return Effect.succeed(denied);
          if (problem !== undefined) return Effect.succeed(inputFailure(problem));
          return Effect.withFiber((fiber) => {
            const invocation = Context.getUnsafe(
              fiber.context,
              McpInvocationContext.McpInvocationContext,
            );
            return built.handle("preview_snapshot", payload).pipe(
              Stream.unwrap,
              Stream.run(Sink.last()),
              Effect.flatMap(Effect.fromOption),
              Effect.provideService(PreviewAutomationBroker.PreviewAutomationBroker, broker),
              Effect.provideService(QaSandbox.QaSandbox, qa),
              Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.flatMap(({ encodedResult }) =>
                Effect.gen(function* () {
                  const snapshot = encodedResult as PreviewAutomationSnapshot;
                  const { screenshot } = snapshot;
                  const reload = snapshot.notice ? { notice: snapshot.notice } : {};
                  const png =
                    screenshot.data.length > 0
                      ? new Uint8Array(Buffer.from(screenshot.data, "base64"))
                      : undefined;
                  const screenshotPath =
                    payload?.save === true && png !== undefined
                      ? yield* saveScreenshot(snapshot.url, png)
                      : undefined;
                  // Images stay out of tool history unless asked for: providers replay them on every
                  // later request, and some reject inline images outright.
                  const includeImage = payload?.includeImage === true && png !== undefined;
                  if (screenshotPath !== undefined && !includeImage) {
                    // The agent only wants a file to show the user. The url keeps the site icon on the tool row.
                    const saved = {
                      ...reload,
                      url: cutText(snapshot.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
                      screenshotPath,
                      ...pictureToPage(screenshot),
                    };
                    return new McpSchema.CallToolResult({
                      isError: false,
                      structuredContent: saved,
                      content: [{ type: "text", text: encodeJsonText(saved) }],
                    });
                  }
                  const observation = yield* observations.observe(
                    invocation.requestNamespace,
                    snapshot,
                    payload ?? {},
                  );
                  const metadata = {
                    // The one tab it could mean, for an agent that did not say which.
                    ...(payload?.tabId === undefined && snapshot.tabId !== undefined
                      ? { tabId: snapshot.tabId }
                      : {}),
                    ...observation,
                    ...reload,
                    ...(screenshotPath === undefined ? {} : { screenshotPath }),
                    ...(png === undefined && (payload?.includeImage || payload?.save)
                      ? { noScreenshot: "It might show a password. Take another snapshot." }
                      : {}),
                    ...(includeImage
                      ? {
                          screenshot: {
                            mimeType: screenshot.mimeType,
                            width: screenshot.width,
                            height: screenshot.height,
                            ...pictureToPage(screenshot),
                          },
                        }
                      : {}),
                  };
                  return yield* inPlainText(
                    new McpSchema.CallToolResult({
                      isError: false,
                      structuredContent: metadata,
                      content: [
                        { type: "text", text: encodeJsonText(metadata) },
                        ...(includeImage
                          ? [{ type: "image" as const, data: png, mimeType: screenshot.mimeType }]
                          : []),
                      ],
                    }),
                  );
                }),
              ),
              Effect.provide(saveServices),
              Effect.matchCauseEffect({
                onFailure: previewSnapshotFailure,
                onSuccess: Effect.succeed,
              }),
            );
          });
        }),
        Effect.tap((result) => recordMcpToolCallResult(mcpSessions, tool.name, sent, result)),
      );
    },
  });
});

interface ImageToolResult {
  readonly screenshot: {
    readonly mimeType: "image/png" | "image/jpeg";
    readonly data: string;
    readonly width: number;
    readonly height: number;
  };
  readonly [key: string]: unknown;
}

/**
 * Failures surface only their tag unless the tool describes them: the remote
 * message may carry renderer or device output the agent should not see, and
 * the tag is what it can act on. A describer returns a server-built message.
 */
const imageToolFailure =
  <E>(toolName: string, operation: string, failureText: string | ((error: E) => string)) =>
  (cause: Cause.Cause<E>) => {
    if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
      return Effect.failCause(cause).pipe(Effect.orDie);
    }
    const failures = cause.reasons.filter(Cause.isFailReason);
    const firstFailure = failures[0]?.error;
    const errorTag =
      typeof firstFailure === "object" &&
      firstFailure !== null &&
      "_tag" in firstFailure &&
      typeof firstFailure._tag === "string"
        ? firstFailure._tag
        : `${toolName}Error`;
    const message =
      imageInputAdvice(firstFailure) ??
      (typeof failureText === "string" || failures[0] === undefined
        ? undefined
        : failureText(failures[0].error));
    const result = new McpSchema.CallToolResult({
      isError: true,
      structuredContent: {
        error: {
          _tag: errorTag,
          operation,
          failureCount: failures.length,
          ...(message === undefined ? {} : { message }),
        },
      },
      // Some clients show only the text content and others only structuredContent, so both carry it.
      content: [
        {
          type: "text",
          text: typeof failureText === "string" ? failureText : (message ?? `${toolName} failed.`),
        },
      ],
    });
    return Effect.logWarning(`${toolName} failed`, {
      operation,
      errorTag,
      failureCount: failures.length,
    }).pipe(Effect.as(result));
  };

/**
 * `McpServer.toolkit` serializes every result as JSON text, which is the
 * wrong shape for a screenshot: the model needs image content. Tools whose
 * result carries a `screenshot` field are registered by hand so the PNG goes
 * out as an image block and the rest of the payload as JSON metadata.
 */
const registerImageTool = <T extends Tool.Any, E, R>(
  tool: T,
  handle: (payload: Tool.Parameters<T>) => Effect.Effect<{ readonly encodedResult: unknown }, E, R>,
  provide: (
    effect: Effect.Effect<{ readonly encodedResult: unknown }, E, R>,
  ) => Effect.Effect<
    { readonly encodedResult: unknown },
    E,
    McpInvocationContext.McpInvocationContext
  >,
  operation: string,
  failureText: string | ((error: E) => string),
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const mcpSessions = Option.getOrUndefined(
      yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions),
    );
    const readInput = toolInputReader(tool);
    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: tool.name,
        description: Tool.getDescription(tool),
        inputSchema: advertisedJsonSchema(tool),
        annotations: {
          ...Context.getOption(tool.annotations, Tool.Title).pipe(
            Option.map((title) => ({ title })),
            Option.getOrUndefined,
          ),
          readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
          destructiveHint: Context.get(tool.annotations, Tool.Destructive),
          idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
          openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
        },
      }),
      annotations: tool.annotations,
      handle: (sent) => {
        const { input: payload, note } = readInput(sent);
        return AgentToolPolicy.refuseUnavailableAgentTool(tool.name).pipe(
          Effect.flatMap((denied) => {
            if (denied !== undefined) return Effect.succeed(denied);
            return Effect.withFiber((fiber) => {
              const invocation = Context.getUnsafe(
                fiber.context,
                McpInvocationContext.McpInvocationContext,
              );
              return provide(handle(payload as Tool.Parameters<T>)).pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
                Effect.matchCauseEffect({
                  onFailure: imageToolFailure(tool.name, operation, failureText),
                  onSuccess: ({ encodedResult }) => {
                    const { screenshot, ...rest } = encodedResult as ImageToolResult;
                    const includeImage =
                      (payload as { readonly includeImage?: boolean } | undefined)?.includeImage !==
                        false && screenshot.data.length > 0;
                    const metadata = {
                      ...rest,
                      screenshot: {
                        mimeType: screenshot.mimeType,
                        width: screenshot.width,
                        height: screenshot.height,
                      },
                    };
                    return Effect.succeed(
                      new McpSchema.CallToolResult({
                        isError: false,
                        structuredContent: metadata,
                        content: [
                          { type: "text", text: JSON.stringify(metadata) },
                          ...(includeImage
                            ? [
                                {
                                  type: "image" as const,
                                  data: new Uint8Array(Buffer.from(screenshot.data, "base64")),
                                  mimeType: screenshot.mimeType,
                                },
                              ]
                            : []),
                        ],
                      }),
                    );
                  },
                }),
              );
            }).pipe(tellIgnored(note));
          }),
          Effect.tap((result) => recordMcpToolCallResult(mcpSessions, tool.name, sent, result)),
        );
      },
    });
  });

const isDeviceToolError = Schema.is(DeviceToolError);

const registerDeviceScreenshot = Effect.fn("McpHttpServer.registerDeviceScreenshot")(function* () {
  const devices = yield* DeviceService.DeviceService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const built = yield* DeviceScreenshotToolkit;
  yield* registerImageTool(
    DeviceScreenshotTool,
    (payload) =>
      built
        .handle("device_screenshot", payload)
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
    (effect) =>
      effect.pipe(
        Effect.provideService(DeviceService.DeviceService, devices),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      ),
    "screenshot",
    (error) =>
      isDeviceToolError(error) || isOrchestratorMcpFailure(error) || AiError.isAiError(error)
        ? error.message
        : "Device screenshot failed.",
  );
});

const isComputerUseError = Schema.is(ComputerUseError);
const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);

const registerComputerScreenshot = Effect.fn("McpHttpServer.registerComputerScreenshot")(
  function* () {
    const computer = yield* ComputerUseService.ComputerUseService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const built = yield* ComputerScreenshotToolkit;
    yield* registerImageTool(
      ComputerScreenshotTool,
      (payload) =>
        built
          .handle("computer_screenshot", payload)
          .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
      (effect) =>
        effect.pipe(
          Effect.provideService(ComputerUseService.ComputerUseService, computer),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
        ),
      "screenshot",
      (error) =>
        isComputerUseError(error) || isOrchestratorMcpFailure(error) || AiError.isAiError(error)
          ? error.message
          : "Computer screenshot failed.",
    );
  },
);

const registerHtmlPreview = Effect.fn("McpHttpServer.registerHtmlPreview")(function* () {
  const htmlRender = yield* HtmlRender.HtmlRender;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const built = yield* HtmlPreviewToolkit;
  yield* registerImageTool(
    HtmlPreviewTool,
    (payload) =>
      built
        .handle("html_preview", payload)
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
    (effect) =>
      effect.pipe(
        Effect.provideService(HtmlRender.HtmlRender, htmlRender),
        Effect.provideService(ProjectService.ProjectService, projects),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      ),
    "preview",
    // Parameter errors and HTML render errors are both written by the server for the agent.
    (error) =>
      isOrchestratorMcpFailure(error) || AiError.isAiError(error)
        ? error.message
        : "HTML preview failed.",
  );
});

const TARGET_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  delegate_task: new Set(Object.keys(OrchestratorMcpSubagentTarget.fields)),
  create_threads: new Set(Object.keys(OrchestratorMcpSubagentTarget.fields)),
};

/**
 * Decoding drops a key it does not know, so a mistyped one inside `target` would
 * start a child on a fallback provider or model without saying so. Refuse it by name.
 */
const refuseUnknownTargetKeys = (toolName: string, payload: unknown) => {
  const accepted = TARGET_KEYS[toolName];
  if (accepted === undefined) return undefined;
  if (!Predicate.isObject(payload)) return undefined;
  const requests = Array.isArray(payload.threads) ? payload.threads : [payload];
  const unknown = requests.flatMap((request) => {
    if (!Predicate.isObject(request)) return [];
    // Some providers send the whole target object as JSON text.
    const target =
      typeof request.target === "string"
        ? Option.getOrUndefined(decodeJsonText(request.target))
        : request.target;
    return Predicate.isObject(target)
      ? Object.keys(target).filter((key) => !accepted.has(key))
      : [];
  });
  return unknown.length === 0
    ? undefined
    : new McpSchema.CallToolResult({
        isError: true,
        content: [
          {
            type: "text",
            text: `Unknown key ${unknown.map((key) => `"${key}"`).join(", ")} in target. Accepted keys: ${[...accepted].join(", ")}.`,
          },
        ],
      });
};

/**
 * Some objects may also arrive as JSON text, which no tool advertises. A plain word sent for one,
 * such as a model's name for `target`, must not be answered by asking for JSON text.
 */
const invalidToolInput = (name: string, error: McpSchema.InvalidParams, problem?: string) =>
  Effect.gen(function* () {
    const message = error.message.replaceAll("Expected a valid JSON string", "Expected object");
    const http = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
    return yield* new McpSchema.InvalidParams({
      ...error,
      message: Option.isSome(http) ? (problem ?? toolInputAdvice(name, message)) : message,
    });
  });

const decodeToolFailure = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestratorMcpFailure));

/** Effect encodes a declared refusal as JSON text. Keep the typed result for
 * local callers and external clients, and preserve any extra provider details. */
const agentToolFailure = (result: McpSchema.CallToolResult) =>
  Effect.gen(function* () {
    if (result.structuredContent !== undefined) return result;
    const first = result.content[0];
    if (first?.type !== "text" || result.content.length !== 1) return result;
    const failure = Option.getOrUndefined(decodeToolFailure(first.text));
    if (
      !failure ||
      failure.failure ||
      Option.isNone(yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest))
    )
      return result;
    const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    if (Option.isNone(scope) || !scope.value.thread) return result;
    return new McpSchema.CallToolResult({
      ...result,
      content: [
        { type: "text", text: `[${failure.code}] ${failure.message.replace(/[\r\n]+/g, " ")}` },
      ],
    });
  });

/**
 * Register handlers that declared their access (see `McpToolAccess`), using
 * Effect's normal schemas and failure serialization with optional result presentation.
 * Every toolkit on `/mcp` registers through this.
 *
 * `McpServer.toolkit` asks for every service its tools declare when it
 * registers them, but the auth middleware provides `McpInvocationContext` to
 * each request instead. Registration must not get one: the services it
 * captures would replace the request's.
 */
export const toolkitRegistration = <Tools extends Record<string, Tool.Any>, EX, RX>(
  toolkit: Toolkit.Toolkit<Tools>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>,
  presentResult?: (
    toolName: string,
    result: McpSchema.CallToolResult,
  ) => string | McpSchema.CallToolResult | Effect.Effect<McpSchema.CallToolResult> | undefined,
) => {
  const registration = Layer.effectDiscard(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const mcpSessions = Option.getOrUndefined(
        yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions),
      );
      yield* McpServer.registerToolkit(toolkit).pipe(
        Effect.provideService(McpServer.McpServer, {
          ...server,
          addTool: (entry) => {
            const source = toolkit.tools[entry.tool.name];
            const readInput: (input: unknown) => ToolInput =
              source === undefined ? (input) => ({ input }) : toolInputReader(source);
            return server.addTool({
              ...entry,
              tool: new McpSchema.Tool({
                ...entry.tool,
                inputSchema:
                  source === undefined ? entry.tool.inputSchema : advertisedJsonSchema(source),
                ...(entry.tool.outputSchema === undefined
                  ? {}
                  : {
                      outputSchema:
                        source === undefined
                          ? advertisedOutputSchema(entry.tool.outputSchema)
                          : advertisedToolOutputSchema(source),
                    }),
              }),
              handle: (sent) => {
                // Repaired first, so the guards below judge the call that runs.
                const { input: payload, note, problem } = readInput(sent);
                return AgentToolPolicy.refuseUnavailableAgentTool(entry.tool.name).pipe(
                  Effect.flatMap((denied) =>
                    denied !== undefined
                      ? Effect.succeed(denied)
                      : refuseBotToolCall(entry.tool.name, payload),
                  ),
                  Effect.flatMap((denied) => {
                    const refused = denied ?? refuseUnknownTargetKeys(entry.tool.name, payload);
                    if (refused !== undefined) return Effect.succeed(refused);
                    // Strict tools already refuse extra keys in their decoder. Never let another
                    // agent tool start work or return a page with a silently dropped argument.
                    if (
                      problem !== undefined &&
                      agentToolNames.has(entry.tool.name) &&
                      source !== undefined &&
                      !Tool.getStrictMode(source)
                    )
                      return Effect.succeed(inputFailure(problem));
                    return entry.handle(payload).pipe(
                      Effect.flatMap((result) => {
                        if ("isError" in result && result.isError) return agentToolFailure(result);
                        if (presentResult === undefined || !isCallToolResult(result))
                          return Effect.succeed(result);
                        const summary = presentResult(entry.tool.name, result);
                        if (Effect.isEffect(summary)) return summary;
                        return Effect.succeed(
                          summary === undefined
                            ? result
                            : typeof summary !== "string"
                              ? summary
                              : new McpSchema.CallToolResult({
                                  ...result,
                                  content: [...result.content, { type: "text", text: summary }],
                                }),
                        );
                      }),
                      tellIgnored(note),
                      Effect.catchTags({
                        InvalidParams: (error) => invalidToolInput(entry.tool.name, error, problem),
                      }),
                    );
                  }),
                  Effect.tap((result) =>
                    recordMcpToolCallResult(mcpSessions, entry.tool.name, sent, result),
                  ),
                );
              },
            });
          },
        }),
      );
    }),
  ).pipe(Layer.provide(McpServer.McpServer.layer));
  // @effect-diagnostics-next-line unsafeEffectTypeAssertion:off - the auth middleware provides it per request.
  const registered = registration as Layer.Layer<
    never,
    never,
    Exclude<Layer.Services<typeof registration>, McpInvocationContext.McpInvocationContext>
  >;
  return registered.pipe(Layer.provide(McpToolAccess.HandlersLayer.layer(handlers)));
};

/** A bot chat's guard on calls it may not make right now; undefined lets the call run. */
const refuseBotToolCall = (toolName: string, payload: unknown) =>
  Effect.serviceOption(McpInvocationContext.McpInvocationContext).pipe(
    Effect.flatMap((scope) => {
      const guard = Option.isNone(scope) ? null : guardBotToolCall(scope.value, toolName, payload);
      return guard === null
        ? Effect.succeed(undefined)
        : guard.pipe(
            Effect.map((message) =>
              message === undefined
                ? undefined
                : new McpSchema.CallToolResult({
                    isError: true,
                    content: [{ type: "text", text: message }],
                  }),
            ),
          );
    }),
  );

/** A hand-registered tool, also only with handlers that declared their access. */
const imageToolRegistration = <Tools extends Record<string, Tool.Any>, A, E, R, EX, RX>(
  register: Effect.Effect<A, E, R>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>,
) => Layer.effectDiscard(register).pipe(Layer.provide(McpToolAccess.HandlersLayer.layer(handlers)));

export const layerHtmlToolkit = Layer.mergeAll(
  toolkitRegistration(HtmlRenderToolkit, HtmlHandlers.layerRender),
  imageToolRegistration(registerHtmlPreview(), HtmlHandlers.layerPreview),
).pipe(Layer.provide(HtmlRender.layer));

const layerPreviewStandardToolkitRegistration = toolkitRegistration(
  PreviewStandardToolkit,
  PreviewHandlers.layerStandard,
  (_toolName, result) => inPlainText(result),
);

const layerPreviewSnapshotRegistration = imageToolRegistration(
  registerPreviewSnapshot(),
  PreviewHandlers.layerSnapshot,
);

// One set of observations, so an action diffs against the caller's latest snapshot.
export const layerPreviewToolkit = Layer.mergeAll(
  layerPreviewStandardToolkitRegistration,
  layerPreviewSnapshotRegistration,
).pipe(Layer.provide(BrowserObservations.layer));

const layerModelPreferencesToolkit = toolkitRegistration(
  ModelPreferencesToolkit,
  ModelPreferencesHandlers.layer,
).pipe(Layer.provide(ModelPreferences.layer));

const layerProgressToolkit = toolkitRegistration(ProgressToolkit, ProgressHandlers.layer).pipe(
  Layer.provide(LiveProgress.layer),
);

const layerOrchestratorMcpService = OrchestratorMcpService.layer.pipe(
  Layer.provide(OrchestratorMcpService.layerThreadCompletionWatchStore),
  Layer.provide(LocalFiles.layer),
);

const presentOrchestratorResult = (
  toolName: string,
  result: McpSchema.CallToolResult,
): McpSchema.CallToolResult | undefined => {
  if (toolName !== "t3_link_files") return undefined;
  const structured = result.structuredContent as { readonly text?: unknown } | undefined;
  if (typeof structured?.text !== "string") return undefined;
  return new McpSchema.CallToolResult({
    isError: false,
    structuredContent: structured,
    content: [{ type: "text", text: structured.text }],
  });
};

export const layerOrchestratorToolkit = toolkitRegistration(
  OrchestratorToolkit,
  OrchestratorHandlers.layer,
  presentOrchestratorResult,
).pipe(
  Layer.provide(ThreadMetadataMcpService.layer),
  Layer.provide(layerOrchestratorMcpService),
  Layer.provide(MonitorMcpService.layer.pipe(Layer.provide(ThreadCommandExecutor.layer))),
);

export const layerMergeTaskToolkit = toolkitRegistration(
  MergeTaskToolkit,
  OrchestratorHandlers.layerMergeTask,
).pipe(Layer.provide(layerOrchestratorMcpService));

export const layerThreadToolkit = toolkitRegistration(ThreadToolkit, ThreadHandlers.layer);
export const layerPendingRequestToolkit = toolkitRegistration(
  PendingRequestToolkit,
  ThreadHandlers.layerPendingRequests,
);
const layerThreadSearchToolkit = toolkitRegistration(
  ThreadSearchToolkit,
  ThreadHandlers.layerThreadSearch,
);

const layerWorktreeToolkitRegistration = toolkitRegistration(
  WorktreeToolkit,
  WorktreeHandlers.layer,
).pipe(Layer.provide(WorktreeMcpService.layer));

const layerPreviewControlsRegistration = toolkitRegistration(
  PreviewControlsToolkit,
  PreviewControlsHandlers.layer,
);

export const layerEnvironmentToolkit = toolkitRegistration(
  EnvironmentToolkit,
  EnvironmentHandlers.layer,
).pipe(Layer.provide(ThreadCommandExecutor.layer));

export const layerMcpServerManagementToolkit = toolkitRegistration(
  McpServerManagementToolkit,
  EnvironmentHandlers.layerMcpServers,
).pipe(Layer.provide(ThreadCommandExecutor.layer));

const layerProjectRegistration = toolkitRegistration(ProjectToolkit, ProjectHandlers.layer);
export const layerProjectListToolkit = toolkitRegistration(
  ProjectListToolkit,
  ProjectHandlers.layerProjectList,
);

export const layerAttachmentToolkit = toolkitRegistration(
  AttachmentToolkit,
  AttachmentHandlers.layer,
);

export const layerPullRequestsToolkit = toolkitRegistration(
  PullRequestsToolkit,
  PullRequestsHandlers.layer,
);

const layerDeviceStandardToolkitRegistration = toolkitRegistration(
  DeviceStandardToolkit,
  DeviceHandlers.layerStandard,
);

const layerDeviceScreenshotRegistration = imageToolRegistration(
  registerDeviceScreenshot(),
  DeviceHandlers.layerScreenshot,
);

export const layerDeviceToolkit = Layer.mergeAll(
  layerDeviceStandardToolkitRegistration,
  layerDeviceScreenshotRegistration,
);

const layerComputerToolkit = Layer.mergeAll(
  toolkitRegistration(ComputerStandardToolkit, ComputerHandlers.layerStandard),
  imageToolRegistration(registerComputerScreenshot(), ComputerHandlers.layerScreenshot),
);

export const layerMcpTransport = registerMcpHttp({
  name: "SSHCode",
  version: packageJson.version,
  path: MCP_HTTP_PATH,
  protocols: [McpProtocol.v2025_06_18],
  allowSessionTermination: true,
}).pipe(
  Layer.provide(layerMcpAuthMiddleware),
  // The settings watcher below must publish into the same instance the
  // middleware captured while this layer was built.
  Layer.provideMerge(McpLiveNotifications.layer),
);

export const layerXPostToolkit = toolkitRegistration(
  XPostToolkit,
  XPostHandlers.layer,
  presentXPost,
).pipe(Layer.provide(XSearch.layer), Layer.provide(XPostReader.layer));

/**
 * Optional local model-routing extension tool (present only when an extension package
 * is installed; omitted in public builds so budgets and catalogs stay unchanged).
 */
const layerModelRoutingExtensionToolkit =
  ModelRoutingExtensionToolkit === null || ModelRoutingHook.extensionMcpTools === null
    ? Layer.empty
    : toolkitRegistration(
        ModelRoutingExtensionToolkit,
        ModelRoutingExtensionHandlers.layer(
          ModelRoutingExtensionToolkit,
          ModelRoutingHook.extensionMcpTools.toolName,
        ),
      );

/**
 * Settings > Bots. Outside `layerAgentTools` on purpose: these tools are listed only while
 * Bots are on with a bot, so every chat's catalog and budget stay the same while they're off.
 */
export const layerBotToolkit = toolkitRegistration(BotToolkit, BotHandlers.layer);

const layerDebugToolkit = toolkitRegistration(DebugToolkit, DebugHandlers.layer);
const layerCardToolkit = toolkitRegistration(CardToolkit, CardHandlers.layer);
const layerWorkflowToolkit = toolkitRegistration(WorkflowToolkit, WorkflowHandlers.layer);

export { registerEagerCardsCheck };

/** Every T3 tool, including latent application toolkits. */
export const layerAllTools = Layer.mergeAll(
  layerXPostToolkit,
  layerCardToolkit,
  layerDebugToolkit,
  layerWorkflowToolkit,
  layerPreviewToolkit,
  layerOrchestratorToolkit,
  layerMergeTaskToolkit,
  layerModelPreferencesToolkit,
  layerProgressToolkit,
  layerThreadToolkit,
  layerAttachmentToolkit,
  layerProjectRegistration,
  layerEnvironmentToolkit,
  layerMcpServerManagementToolkit,
  layerPreviewControlsRegistration,
  layerWorktreeToolkitRegistration,
  layerPullRequestsToolkit,
  layerDeviceToolkit,
  layerComputerToolkit,
  layerHtmlToolkit,
);

/**
 * Share the built-in browser and native-device verification across providers,
 * which harnesses cannot provide themselves, and the question tools a parent
 * needs to answer its subagents. Device access remains gated by the
 * environment's device settings and the calling thread's grants.
 */
export const layerAgentTools = Layer.mergeAll(
  layerXPostToolkit,
  layerCardToolkit,
  layerDebugToolkit,
  layerWorkflowToolkit,
  layerPreviewToolkit,
  layerOrchestratorToolkit,
  layerModelPreferencesToolkit,
  layerProgressToolkit,
  layerPendingRequestToolkit,
  layerThreadSearchToolkit,
  layerMcpServerManagementToolkit,
  layerProjectListToolkit,
  layerDeviceToolkit,
  layerComputerToolkit,
);

/**
 * Tell open MCP sessions that the tool list changed.
 *
 * One settings watcher publishes both ways. Effect still notifies clients
 * whose POST is in flight. Idle GET listeners receive the same signal through
 * `McpLiveNotifications`. Turning a tool off is also immediate on the next
 * `tools/call`. Turning one on is visible to the next `tools/list` of the
 * same session, including after reconnect, without a new credential.
 */
const layerAgentToolListNotifications = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    // Bot instructions mention cards only when a card tool is registered.
    setShowCardAvailable(server.tools.some(({ tool }) => tool.name === "show_card"));
    registerListedAgentTools(() =>
      server.tools.map(({ tool }) => ({ ...tool }) as Record<string, unknown>),
    );
    const live = yield* McpLiveNotifications.McpLiveNotifications;
    const board = yield* Effect.serviceOption(TeamBoard.TeamBoard);
    if (Option.isSome(board)) {
      yield* board.value.toolListChanges.pipe(
        Stream.runForEach(live.publishToolsListChangedFor),
        Effect.forkScoped,
      );
    }
    const files = yield* Effect.serviceOption(ThreadLinkFiles.ThreadLinkFiles);
    if (Option.isSome(files)) {
      yield* files.value.toolListChanges.pipe(
        Stream.runForEach(live.publishToolsListChangedFor),
        Effect.forkScoped,
      );
    }
    // The HTTP middleware already requires this service. Yielding it here keeps
    // one watcher on that same instance instead of a second subscription.
    const settings = yield* ServerSettings.ServerSettingsService;
    const publishListChanged = server.notifications["notifications/tools/list_changed"]({}).pipe(
      Effect.ignoreCause({ log: true }),
      Effect.andThen(live.publishToolsListChanged),
    );
    yield* settings.streamChanges.pipe(
      Stream.map((value) =>
        JSON.stringify([
          value.agentToolPolicy ?? null,
          value.subagentGrading,
          // Bots on or off, and each bot's chat and permissions, change who lists the bot tools.
          value.bots.enabled ? value.bots.list.map((bot) => [bot.threadId, bot.permissions]) : null,
          // Low defers MCP tools behind t3_tool; High adds report_progress and eager cards.
          agentBehaviorLevels(value.agentBehavior).tokens,
          // Settings > Agents "None" hides subagent tools in every chat, like each chat's switch.
          agentBehaviorLevels(value.agentBehavior).subagents === "none",
        ]),
      ),
      Stream.changes,
      Stream.runForEach(() => publishListChanged),
      Effect.forkScoped,
    );
    const switched = yield* Queue.sliding<void>(1);
    const stopSwitches = onToolSwitched(() => void Queue.offerUnsafe(switched, undefined));
    yield* Effect.addFinalizer(() => Effect.sync(stopSwitches));
    yield* Queue.take(switched).pipe(
      Effect.andThen(publishListChanged),
      Effect.forever,
      Effect.forkScoped,
    );
    // A per-chat switch hides tools for that thread only, so wake only that
    // thread's idle GET listeners while still publishing on Effect's open-POST
    // notification path (covering sessions without a live GET listener, dead
    // listeners, or sessions evicted from the live-listener map).
    const subagentChanges = yield* Queue.unbounded<ThreadId>();
    const chatControls = Option.getOrElse(
      yield* Effect.serviceOption(ChatControls.ChatControls),
      () => ChatControls.make().store,
    );
    const stopSubagents = chatControls.subscribeSubagentsChanged((threadId) => {
      Queue.offerUnsafe(subagentChanges, threadId as ThreadId);
    });
    yield* Effect.addFinalizer(() => Effect.sync(stopSubagents));
    const publishSubagentToggle = (threadIds: ReadonlyArray<ThreadId>) =>
      server.notifications["notifications/tools/list_changed"]({}).pipe(
        Effect.ignoreCause({ log: true }),
        Effect.andThen(live.publishToolsListChangedFor(threadIds)),
      );
    yield* Queue.take(subagentChanges).pipe(
      Effect.flatMap((first) =>
        Queue.clear(subagentChanges).pipe(
          Effect.flatMap((rest) => publishSubagentToggle([first, ...rest])),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    );
  }),
);

export const layer = layerAgentToolListNotifications.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerAgentTools,
      layerMergeTaskToolkit,
      layerBotToolkit,
      layerModelRoutingExtensionToolkit,
      layerDeferredMcpDispatcher,
    ).pipe(Layer.provideMerge(layerMcpTransport)),
  ),
);
