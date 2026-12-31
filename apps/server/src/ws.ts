import * as ThreadAppearance from "./assets/ThreadAppearance.ts";
import * as AgentMcpServers from "./mcp/AgentMcpServers.ts";
import {
  DraftSyncError,
  AgentToolsListError,
  requiredScopesForServerSettingsPatch,
  scopesGrant,
} from "@t3tools/contracts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as RemoteLinkService from "./orchestration-v2/RemoteLinkService.ts";
import * as LinkServices from "./link/LinkServices.ts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { isWorkspaceImagePreviewPath } from "@t3tools/shared/filePreview";
import * as AutoModel from "./modelRouting/AutoModel.ts";
import * as AutoModelReport from "./modelRouting/AutoModelReport.ts";
import * as ModelRoutingHook from "./modelRouting/ModelRoutingHook.ts";
import { withOutgrownCheck } from "./modelRouting/outgrown.ts";
import { withOwnerRoutingSignals } from "./modelRouting/ownerSignals.ts";
import { getBenchmarkFeed } from "./benchmarks/BenchmarkFeed.ts";
import { getXPostPreview } from "./xPost/XPostPreviews.ts";
import * as ProviderCredentials from "./provider/ProviderCredentials.ts";
import * as ComputerUseService from "./computer/ComputerUseService.ts";
import { SubagentRankingsError, TeamBoardError } from "@t3tools/contracts";
import * as OutsideAgents from "./auth/OutsideAgents.ts";
import * as TerminalHandoffService from "./orchestration-v2/TerminalHandoffService.ts";
import * as ClaudeRcService from "./project/ClaudeRcService.ts";
import * as CasualVoice from "./textGeneration/CasualVoice.ts";
import * as ModelManager from "./modelManager/ModelManager.ts";
import {
  selectedByOwner,
  personalEffort,
  sentEffort,
  sentInOwnChat,
} from "./harnessDefaults/pickerChoice.ts";
import * as MonitorService from "./monitors/MonitorService.ts";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as McpServerCheck from "./mcp/mcpServerCheck.ts";
import * as McpServerProblems from "./mcp/mcpServerProblems.ts";
import { enabledMcpServers, listAgentTools } from "./mcp/resolveAgentTools.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import { UserClientCommand } from "./orchestration-v2/userClientCommand.ts";

import * as DateTime from "effect/DateTime";
import * as EffectArray from "effect/Array";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Clock from "effect/Clock";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { rpcInitialItems, stateAfterChanges } from "./rpcInitialItems.ts";
import { ownerRpcSerializationLayerFor, withChunkedMessages } from "./wsMessageCompression.ts";
import {
  providerRefreshReply,
  serverConfigTransport,
  serverSettingsConfigUpdates,
} from "./serverConfigTransport.ts";
import { subscribeChatGptHandoff } from "./provider/CodexChatGptHandoff.ts";
import { subscribeCodexAuthCallback } from "./provider/CodexAuthCallback.ts";
import {
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthSettingsWriteScope,
  ApiKeyError,
  AcpRegistryOperationError,
  CommandId,
  authScopeResponse,
  AuthAccessStreamError,
  type AuthAccessSnapshot,
  type AuthAccessStreamEvent,
  AuthOrchestrationOperateScope,
  type AuthEnvironmentScope,
  type ScheduledTaskListResult,
  type ScheduledTaskMutationResult,
  AuthSessionId,
  ClientConnectionMethod,
  TerminalHandoffError,
  ClientDeviceType,
  ClientOs,
  ClientSurface,
  ClientWebDeployment,
  type DiscoveredLocalServerList,
  type EditorId,
  type FileManagerRevealKind,
  type OrchestrationClientOrigin,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadLaunchInput,
  type MessageId,
  NodeId,
  type AcpRegistryDeleteSessionInput,
  type AcpRegistryListProvidersInput,
  type AcpRegistryListSessionsInput,
  OrchestrationGetFullThreadDiffError,
  OrchestrationSearchThreadsError,
  OrchestrationV2SearchThreadError,
  OrchestrationV2TakeOverSubagentsError,
  OrchestrationGetTurnDiffError,
  ORCHESTRATION_V2_WS_METHODS,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  OrchestrationV2GetShellSnapshotError,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2ThreadLaunchError,
  type OrchestrationProjectShell,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2SubscribeShellInput,
  type OrchestrationV2ThreadStreamItem,
  type ProjectEntriesFailure,
  type ProjectFileFailure,
  type ProjectFileOperation,
  type ProjectListEntriesInput,
  type ProjectMutation,
  type ProjectReadFileInput,
  type ProjectSearchContentsInput,
  type ProjectSearchEntriesInput,
  type ProjectSaveFileInput,
  type ProjectChangeEntryInput,
  ProjectListEntriesError,
  ProjectReadFileError,
  ProjectSearchContentsError,
  ProjectSearchEntriesError,
  ProjectWriteFileError,
  ProjectMutationError,
  ProviderUploadFeedbackError,
  ProviderSetupError,
  RelayClientInstallFailedError,
  type RelayClientInstallProgressEvent,
  type ServerSelfUpdateError,
  type ServerSelfUpdateProgressEvent,
  type ServerConfig as ClientServerConfig,
  type ServerConfigStreamEvent,
  type ServerLifecycleStreamEvent,
  type FilesystemBrowseFailure,
  type FilesystemBrowseInput,
  type FilesystemGetMetadataInput,
  FilesystemBrowseError,
  type AssetCreateUrlInput,
  type AssetCreateUrlsInput,
  AssetFileSaveError,
  AssetWorkspaceContextNotFoundError,
  AssetWorkspaceContextResolutionError,
  AssetWorkspacePathValidationError,
  ChatAttachmentId,
  PersistChatAttachmentsError,
  EnvironmentAuthorizationError,
  subagentParents,
  ThreadId,
  type TerminalAttachInput,
  type TerminalEvent,
  type TerminalMetadataStreamEvent,
  type PullRequestRef,
  WS_METHODS,
  WsRpcGroup,
  WsServerRpcGroups,
} from "@t3tools/contracts";
import { HttpServerRequest, HttpServerRespondable, HttpServerResponse } from "effect/http";
import { RpcServer } from "effect/rpc";

import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as ServerConfig from "./config.ts";
import { managedWorktreesDirectories } from "./worktreesDirectory.ts";
import { registerRoute } from "./http/routeRegistry.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as Keybindings from "./keybindings.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import {
  readFinishedSubagents,
  readFinishedChatIds,
} from "./orchestration-v2/finishedSubagents.ts";
import { readThreadCatchUp } from "./orchestration-v2/threadCatchUp.ts";
import * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as EventLogCompaction from "./orchestration-v2/EventLogCompaction.ts";
import * as McpAppRequests from "./mcpApps/McpAppRequests.ts";
import * as HarnessDefaultsService from "./harnessDefaults/HarnessDefaultsService.ts";
import * as ComposerSync from "./drafts/ComposerSync.ts";
import { makePersonalWordsReader } from "./drafts/personalWords.ts";
import { makeMacApps } from "./process/macApps.ts";
import * as NotesService from "./notes/NotesService.ts";
import { SubagentRankings } from "./subagentRankings/SubagentRankings.ts";
import { rankedRunTaskIds } from "./subagentRankings/runTaskIds.ts";
import * as TeamBoard from "./teamBoard/TeamBoard.ts";
import * as SharedSkills from "./sharedSkills/SharedSkills.ts";
import * as NeedsYou from "./overview/NeedsYou.ts";
import * as OverviewSummary from "./overview/OverviewSummary.ts";
import * as WorkflowsService from "./workflows/WorkflowsService.ts";
import * as BotService from "./bots/BotService.ts";
import * as SideChatService from "./sideChat/SideChatService.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "./orchestration-v2/ThreadMessageIntake.ts";
import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";
import { isOwnerSession } from "./auth/ownerAccess.ts";
import { privateToolChat } from "./bots/botsRuntime.ts";
import { canManageApiKeys } from "./secrets/ApiKeyAccess.ts";
import { ownerPhoneRpcHandlers } from "./auth/ownerPhoneRpcHandlers.ts";
import * as SecretRequests from "./secrets/SecretRequests.ts";
import * as E2eRequestSession from "./auth/E2eRequestSession.ts";
import * as E2eDeviceStore from "./e2e/E2eDeviceStore.ts";
import * as E2eRequireSwitch from "./e2e/E2eRequireSwitch.ts";
import { ownerKeyForSession } from "./auth/TrustedOwnerKeys.ts";
import { listE2eDevices, removeE2eDevice } from "./e2e/E2eDevicesRpc.ts";
import {
  archiveForClient,
  archivedShellStreamItemFromThreadShell,
  buildActiveShellSnapshot,
  coalesceShellApplicationEvents,
  coalesceStoredThreadEvents,
  composeShellStreamWithEnrichment,
  dedupeShellEnrichment,
  idleSubagentOmissionMarkers,
  type IdleSubagentOmission,
  newestOfProjects,
  newestOfThreadFamily,
  loadShellSnapshotParts,
  makeSentThreadRows,
  readDeletedWhileAway,
  subagentRunsSince,
  projectIdentitiesDigest,
  shellStreamItemFromEnrichmentRefresh,
  readShellSnapshotInOrder,
  readThreadRowInOrder,
  readThreadRowsInOrder,
  rereadOlderThreadRows,
  shellStreamItemFromThreadShell,
  shellStreamItemsFromInitialSnapshot,
  shellStreamItemsFromResumeSnapshot,
  liveShellOverflow,
  makeLiveShellBacklog,
  shellEventKey,
  type LiveShellBacklog,
  type LiveShellDelta,
  skipUnchangedThreadShells,
  toShellApplicationEvent,
  type ShellApplicationEvent,
} from "./orchestration-v2/ShellStream.ts";
import {
  ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
  withoutUnreadable,
} from "./orchestration-v2/ProjectionStore.ts";
import {
  bufferLiveStream,
  LIVE_STREAM_MAX_ITEMS,
  resyncLiveTailOnOverflow,
} from "./orchestration-v2/LiveStreamBudget.ts";
import {
  shellDecorationChangesAfter,
  shellDecorationCursor,
  subscribeBoxNamed,
} from "./sessionBoxes/boxNamerCache.ts";
import { appMonitorThreadIds } from "./monitors/appMonitorCounts.ts";
import * as ChatTabs from "./sessionBoxes/chatTabs.ts";
import * as ChatControls from "./sessionBoxes/chatControls.ts";
import * as FirstSubagentVerdicts from "./sessionBoxes/firstSubagentVerdicts.ts";
import { coalesceThreadLiveStream } from "./orchestration-v2/ThreadLiveEventCoalescer.ts";
import {
  buildBoundedThreadStreamSnapshot,
  decideThreadResume,
  compactThreadReplay,
  isThreadReplayRawPayloadSafe,
  threadReplayEncodedBytes,
  threadSnapshotComparisonBytes,
  THREAD_RESUME_MAX_SOURCE_EVENTS,
  THREAD_RESUME_MAX_WINDOW_SOURCE_EVENTS,
  THREAD_RESUME_SNAPSHOT_COMPARE_EVENTS,
} from "./orchestration-v2/ThreadStream.ts";
import {
  buildBoundedThreadProjection,
  clampSnapshotUserTurnLimit,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "./orchestration-v2/threadHistoryPaging.ts";
import {
  makeLiveBodyDeduper,
  projectDomainEventForWire,
  threadEventItemForWire,
  projectThreadProjectionForWire,
  projectFullThreadForWire,
} from "./orchestration-v2/WireProjection.ts";
import { dedupeSnapshotBodies } from "@t3tools/shared/orchestrationV2DedupedBodies";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import { subagentRootThreadIdSql, subagentThreadSql } from "./persistence/shellReadSql.ts";
import { plainDispatchFailure } from "./orchestration-v2/UserFacingErrors.ts";
import { refreshPickerCatalogs } from "./provider/refreshPickerCatalogs.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as AcpRegistrySessions from "./provider/AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as ProviderAuthService from "./provider/ProviderAuthService.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import { readStorageUse } from "./storageUse.ts";
import { makePrepareTerminalLaunch } from "./terminal/prepareTerminalLaunch.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { terminalFeed } from "./terminal/terminalFeed.ts";
import { withOutputWindow } from "./wsOutputWindow.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as AgentToolPolicy from "./mcp/AgentToolPolicy.ts";
import * as AgentTokenCost from "./provider/AgentTokenCost.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as DeviceService from "./device/DeviceService.ts";
import { remoteSshDeviceHosts } from "./device/localSshDeviceHost.ts";
import * as PreviewManager from "./preview/Manager.ts";
import { issueAssetUrl } from "./assets/AssetAccess.ts";
import {
  attachmentRelativePath,
  chatAttachmentStableKey,
  createDeterministicAttachmentId,
} from "./attachmentStore.ts";
import { parseBase64DataUrl, sniffImageMimeType } from "./imageMime.ts";
import { deletePendingAttachment, issueAttachmentUploadUrl } from "./assets/AttachmentUpload.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorkspaceScope from "./workspace/WorkspaceScope.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readWorkflowScript } from "./orchestration-v2/workflowScriptQuery.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import { makeRefreshAfterFileSave } from "./vcs/refreshAfterFileSave.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import { refreshPushedPullRequests } from "./git/refreshPushedPullRequests.ts";
import { refreshAfterGitWork } from "./git/refreshAfterGitWork.ts";
import { linkCreatedPullRequest } from "./git/linkCreatedPullRequest.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import {
  projectMutationFailureMessage,
  projectMutationOperation,
} from "./project/ProjectMutation.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as DefectReporter from "./observability/DefectReporter.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as E2eRequire from "./e2e/E2eRequire.ts";
import { requiredScopeForDeviceList, rpcAuthorizationError } from "./auth/RpcAuthorization.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as OwnerSession from "./auth/OwnerSession.ts";
import { RpcInstrumentation, rpcInstrumentationLayer } from "./observability/RpcInstrumentation.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as UsageService from "./usage/UsageService.ts";
import * as ThreadUsageService from "./usage/ThreadUsageService.ts";
import * as WrappedService from "./wrapped/WrappedService.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import { resourceTelemetryHandlers } from "./diagnostics/resourceTelemetryHandlers.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import { listLinkedPullRequestThreads } from "./pullRequest/linkedThreads.ts";
import { readPullRequestSyncKey } from "./pullRequest/pullRequestSyncKey.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as OtlpEndpointCheck from "./observability/OtlpEndpointCheck.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlBuiltInDrivers from "./sourceControl/builtInDrivers.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as SessionInvalidation from "./auth/SessionInvalidation.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import { failEnvironmentAuthInvalid, failEnvironmentInternal } from "./auth/http.ts";
import {
  httpRequestProvenance,
  isDirectNetworkRequest,
  noteOwnerPhone,
} from "./requestProvenance.ts";
import * as RelayClient from "@t3tools/shared/relayClient";
import {
  sameUsageLimitCommandCoverage,
  withUsageLimitsCommands,
} from "@t3tools/shared/usageLimits";
import * as AgentSessionScanner from "./project/AgentSessionScanner.ts";
import * as AgentSessionImporter from "./project/AgentSessionImporter.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";

const CONFIG_DISCOVERY_TIMEOUT = Duration.seconds(5);
const isProviderUploadFeedbackError = Schema.is(ProviderUploadFeedbackError);

const resolveDiscoveryForConfig = <A, E, R>(
  discovery: Effect.Effect<A, E, R>,
  onTimeout: () => A,
) =>
  discovery.pipe(
    Effect.timeoutOption(CONFIG_DISCOVERY_TIMEOUT),
    Effect.map(Option.getOrElse(onTimeout)),
  );

export const resolveAvailableEditorsForConfig = <A, E, R>(
  discovery: Effect.Effect<ReadonlyArray<A>, E, R>,
) => resolveDiscoveryForConfig(discovery, () => []);

const resolveFileManagerRevealKindForConfig = <E, R>(
  discovery: Effect.Effect<FileManagerRevealKind | undefined, E, R>,
) => resolveDiscoveryForConfig(discovery, () => undefined);

type EditorDiscovery = Pick<
  ExternalLauncher.ExternalLauncher["Service"],
  "resolveAvailableEditors" | "resolveFileManagerRevealKind"
>;

// The config fields that follow from which editors are installed.
const resolveEditorConfig = <E, R>(
  availableEditors: ReadonlyArray<EditorId>,
  revealKind: Effect.Effect<FileManagerRevealKind | undefined, E, R>,
) =>
  Effect.gen(function* () {
    const fileManagerRevealKind = availableEditors.includes("file-manager")
      ? yield* revealKind
      : undefined;
    return {
      availableEditors,
      ...(fileManagerRevealKind === undefined
        ? {}
        : {
            shellRevealInFileManager: true,
            shellRevealInFileManagerKind: fileManagerRevealKind,
          }),
    };
  });

/**
 * Live config updates that follow a snapshot of `config`. A busy host can
 * outlast the snapshot's discovery timeouts, which send no editors, or no
 * reveal kind for the file manager. The scan keeps running, so once it lands
 * this resends the config: clients replace theirs on any snapshot. The resent
 * config is folded from the live updates already sent, so it cannot roll back
 * a change that landed while the scan ran.
 */
export const withLateEditorConfig = <E, R>(
  config: ClientServerConfig,
  liveUpdates: Stream.Stream<ServerConfigStreamEvent, E, R>,
  launcher: EditorDiscovery,
) => {
  const lateEditorConfig = Stream.fromEffect(launcher.resolveAvailableEditors()).pipe(
    Stream.filter(
      (editors) =>
        editors.join() !== config.availableEditors.join() ||
        (editors.includes("file-manager") && config.shellRevealInFileManagerKind === undefined),
    ),
    // Unbounded, unlike the snapshot: the reveal-kind probe is not shared, so
    // a timeout here would cancel a probe that outlasts it every time.
    Stream.mapEffect((editors) =>
      resolveEditorConfig(editors, launcher.resolveFileManagerRevealKind()),
    ),
    Stream.filter(
      (editorConfig) =>
        editorConfig.availableEditors.join() !== config.availableEditors.join() ||
        editorConfig.shellRevealInFileManagerKind !== config.shellRevealInFileManagerKind,
    ),
    Stream.map((editorConfig) => ({ type: "editorsResolved" as const, editorConfig })),
  );

  return Stream.merge(liveUpdates, lateEditorConfig).pipe(
    Stream.mapAccum(
      (): ClientServerConfig => config,
      (current, event): readonly [ClientServerConfig, ReadonlyArray<ServerConfigStreamEvent>] => {
        switch (event.type) {
          case "editorsResolved": {
            const {
              availableEditors: _editors,
              shellRevealInFileManager: _reveal,
              shellRevealInFileManagerKind: _revealKind,
              ...rest
            } = current;
            const next = { ...rest, ...event.editorConfig };
            return [next, [{ version: 1, type: "snapshot", config: next }]];
          }
          case "keybindingsUpdated":
            return [{ ...current, ...event.payload }, [event]];
          case "providerStatuses":
            return [{ ...current, providers: event.payload.providers }, [event]];
          case "settingsUpdated":
            return [{ ...current, settings: event.payload.settings }, [event]];
          // Themes and usage-limit sources never ride in a snapshot; clients
          // carry their projected values across one.
          default:
            return [current, [event]];
        }
      },
    ),
  );
};

function unexpectedCompatibilityError(error: never): never {
  throw new Error(`Unhandled compatibility error: ${String(error)}`);
}

const persistChatAttachments = Effect.fn("ws.assets.persistChatAttachments")(function* (input: {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly attachments: ReadonlyArray<{
    readonly type: "image";
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly dataUrl: string;
  }>;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.forEach(
    input.attachments.map((attachment, index) => ({ attachment, index })),
    Effect.fn("ws.assets.persistChatAttachment")(function* ({ attachment, index }) {
      const parsed = parseBase64DataUrl(attachment.dataUrl);
      if (parsed === null || parsed.mimeType !== attachment.mimeType.toLowerCase()) {
        return yield* new PersistChatAttachmentsError({
          message: `"${attachment.name}" could not be read as a picture. Attach it again.`,
        });
      }
      const bytes = yield* Effect.fromResult(Base64.decode(parsed.base64)).pipe(
        Effect.mapError(
          (cause) =>
            new PersistChatAttachmentsError({
              message: `"${attachment.name}" could not be read as a picture. Attach it again.`,
              cause,
            }),
        ),
      );
      if (bytes.byteLength !== attachment.sizeBytes) {
        return yield* new PersistChatAttachmentsError({
          message: `"${attachment.name}" did not arrive whole. Attach it again.`,
        });
      }
      const rawId = createDeterministicAttachmentId(
        input.threadId,
        chatAttachmentStableKey(input.messageId, index, bytes),
      );
      if (rawId === null) {
        return yield* new PersistChatAttachmentsError({
          message: `"${attachment.name}" could not be saved. Try again.`,
        });
      }
      const persisted = {
        type: "image" as const,
        id: ChatAttachmentId.make(rawId),
        name: attachment.name,
        mimeType: sniffImageMimeType(bytes) ?? attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      };
      yield* fileSystem
        .writeFile(path.join(config.attachmentsDir, attachmentRelativePath(persisted)!), bytes)
        .pipe(
          Effect.mapError(
            (cause) =>
              new PersistChatAttachmentsError({
                message: `"${attachment.name}" could not be saved. Check that this computer's disk is not full, then try again.`,
                cause,
              }),
          ),
        );
      return persisted;
    }),
    { concurrency: 2 },
  );
});

function projectEntriesFailureContext(error: WorkspaceEntries.WorkspaceEntriesError): {
  readonly failure: ProjectEntriesFailure;
  readonly normalizedCwd?: string;
  readonly timeout?: string;
  readonly detail?: string;
} {
  switch (error._tag) {
    case "WorkspaceRootNotExistsError":
      return {
        failure: "workspace_root_not_found",
        normalizedCwd: error.normalizedWorkspaceRoot,
      };
    case "WorkspaceRootCreateFailedError":
      return {
        failure: "workspace_root_create_failed",
        normalizedCwd: error.normalizedWorkspaceRoot,
      };
    case "WorkspaceRootStatFailedError":
      return {
        failure: "workspace_root_stat_failed",
        normalizedCwd: error.normalizedWorkspaceRoot,
        detail: error.phase,
      };
    case "WorkspaceRootNotDirectoryError":
      return {
        failure: "workspace_root_not_directory",
        normalizedCwd: error.normalizedWorkspaceRoot,
      };
    case "WorkspaceEntriesReadDirectoryError":
      return {
        failure: "directory_list_failed",
        ...(error.cwd !== undefined ? { normalizedCwd: error.cwd } : {}),
        detail: error.message,
      };
    case "WorkspaceSearchIndexCreateFailed":
      return {
        failure: "search_index_create_failed",
        normalizedCwd: error.cwd,
        detail: error.reason,
      };
    case "WorkspaceSearchIndexScanTimedOut":
      return {
        failure: "search_index_scan_timed_out",
        normalizedCwd: error.cwd,
        timeout: error.timeout,
      };
    case "WorkspaceSearchIndexSearchFailed":
      return {
        failure: "search_index_search_failed",
        normalizedCwd: error.cwd,
        detail: error.reason,
      };
    default:
      return unexpectedCompatibilityError(error);
  }
}

function filesystemBrowseFailureContext(error: WorkspaceEntries.WorkspaceEntriesBrowseError): {
  readonly failure: FilesystemBrowseFailure;
  readonly parentPath?: string;
  readonly platform?: string;
} {
  switch (error._tag) {
    case "WorkspaceEntriesWindowsPathUnsupportedError":
      return { failure: "windows_path_unsupported", platform: error.platform };
    case "WorkspaceEntriesCurrentProjectRequiredError":
      return { failure: "current_project_required" };
    case "WorkspaceEntriesReadDirectoryError":
      return { failure: "read_directory_failed", parentPath: error.parentPath };
    default:
      return unexpectedCompatibilityError(error);
  }
}

function projectFileFailureContext(
  error:
    | WorkspaceFileSystem.WorkspaceFileSystemError
    | WorkspacePaths.WorkspacePathOutsideRootError,
): {
  readonly failure: ProjectFileFailure;
  readonly resolvedPath?: string;
  readonly resolvedWorkspaceRoot?: string;
  readonly operation?: ProjectFileOperation;
  readonly operationPath?: string;
} {
  switch (error._tag) {
    case "WorkspacePathOutsideRootError":
      return { failure: "workspace_path_outside_root" };
    case "WorkspaceFileSystemOperationError":
      return {
        failure: "operation_failed",
        resolvedPath: error.resolvedPath,
        operation: error.operation,
        operationPath: error.operationPath,
      };
    case "WorkspaceFilePathEscapeError":
      return {
        failure: "resolved_path_outside_root",
        resolvedPath: error.resolvedPath,
        resolvedWorkspaceRoot: error.resolvedWorkspaceRoot,
      };
    case "WorkspacePathNotFileError":
      return { failure: "path_not_file", resolvedPath: error.resolvedPath };
    case "WorkspaceBinaryFileError":
      return { failure: "binary_file", resolvedPath: error.resolvedPath };
    case "WorkspaceFileChangedError":
      return { failure: "file_changed", resolvedPath: error.resolvedPath };
    default:
      return unexpectedCompatibilityError(error);
  }
}

const PROVIDER_STATUS_DEBOUNCE_MS = 200;

// Middleware added later wraps middleware added earlier, so instrumentation wraps authorization.
export const nativeSessionRpcHandlers = (
  importer: Pick<
    AgentSessionImporter.AgentSessionImporter["Service"],
    "discoverNative" | "previewNative" | "openNative"
  >,
) => ({
  [WS_METHODS.nativeSessionsDiscover]: importer.discoverNative,
  [WS_METHODS.nativeSessionsPreview]: importer.previewNative,
  [WS_METHODS.nativeSessionsOpen]: importer.openNative,
});

export const workspaceFileRpcHandlers = (deps: {
  readonly sessionScopes: ReadonlyArray<AuthEnvironmentScope>;
  /** The owner's own login (`isOwnerSession`). Only it may save any file. */
  readonly isOwner: boolean;
  /** The authenticated session, bound into `file-save` tickets. */
  readonly ownerSession?: Pick<
    EnvironmentAuth.AuthenticatedSession,
    "sessionId" | "subject" | "proofKeyThumbprint"
  >;
  readonly workspaceScope: WorkspaceScope.WorkspaceScope["Service"];
  readonly workspaceEntries: Pick<
    WorkspaceEntries.WorkspaceEntries["Service"],
    "browse" | "search" | "searchContents" | "list"
  >;
  readonly workspaceFileSystem: Pick<
    WorkspaceFileSystem.WorkspaceFileSystem["Service"],
    "readFile" | "writeFile" | "changeEntry" | "getMetadata"
  >;
  readonly projectStore: Pick<ProjectStore.ProjectStoreV2["Service"], "findActiveByWorkspaceRoot">;
  readonly projectCloneTracker: Pick<ProjectCloneTracker.ProjectCloneTracker["Service"], "get">;
  readonly threadManagement: Pick<
    ThreadManagementService.ThreadManagementService["Service"],
    "getThreadRecords"
  >;
  readonly projectService: Pick<ProjectService.ProjectService["Service"], "getById">;
  readonly vcsStatus: Pick<
    VcsStatusBroadcaster.VcsStatusBroadcaster["Service"],
    "refreshLocalStatus"
  >;
}) => {
  const canAccessOutsideWorkspace = deps.sessionScopes.includes(AuthOrchestrationOperateScope);
  const refreshAfterFileSave = makeRefreshAfterFileSave(deps.vcsStatus);
  const handlers = {
    [WS_METHODS.projectsSearchEntries]: (input: ProjectSearchEntriesInput) => {
      const search = deps.workspaceEntries.search(input).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectSearchEntriesError({
              cwd: input.cwd,
              queryLength: input.query.length,
              limit: input.limit,
              ...projectEntriesFailureContext(cause),
              cause,
            }),
        ),
      );
      return canAccessOutsideWorkspace
        ? search
        : deps.workspaceScope.assertWorkspaceCwd(input.cwd, { expandHome: true }).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectSearchEntriesError({
                  cwd: input.cwd,
                  queryLength: input.query.length,
                  limit: input.limit,
                  failure: "directory_list_failed",
                  ...(cause.resolvedCwd !== undefined ? { normalizedCwd: cause.resolvedCwd } : {}),
                  detail: cause.message,
                  cause,
                }),
            ),
            Effect.andThen(search),
          );
    },
    [WS_METHODS.projectsSearchContents]: (input: ProjectSearchContentsInput) => {
      const searchContents = deps.workspaceEntries.searchContents(input).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectSearchContentsError({
              cwd: input.cwd,
              queryLength: input.query.length,
              limit: input.limit,
              ...projectEntriesFailureContext(cause),
              cause,
            }),
        ),
      );
      return canAccessOutsideWorkspace
        ? searchContents
        : deps.workspaceScope.assertWorkspaceCwd(input.cwd, { expandHome: true }).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectSearchContentsError({
                  cwd: input.cwd,
                  queryLength: input.query.length,
                  limit: input.limit,
                  failure: "directory_list_failed",
                  ...(cause.resolvedCwd !== undefined ? { normalizedCwd: cause.resolvedCwd } : {}),
                  detail: cause.message,
                  cause,
                }),
            ),
            Effect.andThen(searchContents),
          );
    },
    [WS_METHODS.projectsListEntries]: (input: ProjectListEntriesInput) => {
      const list = deps.workspaceEntries.list(input).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectListEntriesError({
              ...input,
              ...projectEntriesFailureContext(cause),
              cause,
            }),
        ),
      );
      return canAccessOutsideWorkspace
        ? list
        : deps.workspaceScope.assertWorkspaceCwd(input.cwd, { expandHome: true }).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectListEntriesError({
                  ...input,
                  failure: "directory_list_failed",
                  ...(cause.resolvedCwd !== undefined ? { normalizedCwd: cause.resolvedCwd } : {}),
                  detail: cause.message,
                  cause,
                }),
            ),
            Effect.andThen(list),
          );
    },
    [WS_METHODS.projectsReadFile]: (input: ProjectReadFileInput) =>
      Effect.gen(function* () {
        if (!canAccessOutsideWorkspace) {
          const path = yield* Path.Path;
          const requestedPath = input.relativePath.trim();
          const targetToCheck = path.isAbsolute(requestedPath) ? requestedPath : input.cwd;
          if (!(yield* deps.workspaceScope.isReadPathAllowed(targetToCheck))) {
            return yield* RpcAuthorization.rpcAuthorizationError(AuthOrchestrationOperateScope);
          }
        }
        return yield* deps.workspaceFileSystem.readFile(input).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectReadFileError({
                ...input,
                ...projectFileFailureContext(cause),
                cause,
              }),
          ),
        );
      }),
    [WS_METHODS.projectsWriteFile]: (input: ProjectSaveFileInput) =>
      Effect.gen(function* () {
        // The editor's write scope is enforced by the RPC group. Importing a pending
        // upload also requires the upload grant and the owner's own connection.
        if (
          "upload" in input &&
          (!deps.isOwner ||
            !canAccessOutsideWorkspace ||
            !deps.sessionScopes.includes(AuthFilesystemReadScope))
        )
          return yield* RpcAuthorization.rpcAuthorizationError(AuthOrchestrationOperateScope);
        const write = deps.workspaceFileSystem.writeFile(input).pipe(
          Effect.tap((result) => (result.conflict ? Effect.void : refreshAfterFileSave(input.cwd))),
          Effect.mapError(
            (cause) =>
              new ProjectWriteFileError({
                cwd: input.cwd,
                relativePath: input.relativePath,
                ...projectFileFailureContext(cause),
                cause,
              }),
          ),
        );
        return yield* canAccessOutsideWorkspace
          ? write
          : deps.workspaceScope.assertWorkspaceCwd(input.cwd).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectWriteFileError({
                    cwd: input.cwd,
                    relativePath: input.relativePath,
                    failure:
                      cause.resolvedCwd !== undefined
                        ? "resolved_path_outside_root"
                        : "workspace_path_outside_root",
                    ...(cause.resolvedCwd !== undefined
                      ? { resolvedWorkspaceRoot: cause.resolvedCwd }
                      : {}),
                    cause,
                  }),
              ),
              Effect.andThen(write),
            );
      }),
    [WS_METHODS.projectsChangeEntry]: (input: ProjectChangeEntryInput) =>
      Effect.gen(function* () {
        // Offered to the owner's own connection only, like adding files.
        if (!deps.isOwner || !canAccessOutsideWorkspace)
          return yield* RpcAuthorization.rpcAuthorizationError(AuthFilesystemWriteScope);
        return yield* deps.workspaceFileSystem
          .changeEntry(input)
          .pipe(Effect.tap(() => refreshAfterFileSave(input.cwd)));
      }),
    [WS_METHODS.filesystemGetMetadata]: (input: FilesystemGetMetadataInput) =>
      canAccessOutsideWorkspace
        ? deps.workspaceFileSystem.getMetadata(input)
        : Effect.gen(function* () {
            const uniquePaths = [...new Set(input.paths)];
            const allowedFlags = yield* Effect.forEach(
              uniquePaths,
              (requestedPath) =>
                deps.workspaceScope.isReadPathAllowed(requestedPath, { expandHome: true }),
              { concurrency: 8 },
            );
            const allowedPaths = uniquePaths.filter((_, index) => allowedFlags[index] === true);
            if (allowedPaths.length === 0) {
              return { entries: input.paths.map(() => null) };
            }
            const allowedResult = yield* deps.workspaceFileSystem.getMetadata({
              paths: allowedPaths,
            });
            const byPath = new Map(
              allowedPaths.map((requestedPath, index) => [
                requestedPath,
                allowedResult.entries[index] ?? null,
              ]),
            );
            return {
              entries: input.paths.map((requestedPath) => byPath.get(requestedPath) ?? null),
            };
          }),
    [WS_METHODS.filesystemBrowse]: (input: FilesystemBrowseInput) =>
      Effect.gen(function* () {
        const toBrowseError = (cause: WorkspaceEntries.WorkspaceEntriesBrowseError) =>
          new FilesystemBrowseError({
            ...input,
            ...filesystemBrowseFailureContext(cause),
            cause,
          });
        // Like the reads above: without operate, only folders inside a workspace it may read.
        // It lists the real folder the check resolved, not the path again.
        if (!canAccessOutsideWorkspace) {
          const parentPath = yield* WorkspaceEntries.browseParentPath(input, yield* Path.Path).pipe(
            Effect.mapError(toBrowseError),
          );
          const resolvedParentPath = yield* deps.workspaceScope.resolveReadPath(parentPath);
          if (resolvedParentPath === null)
            return yield* RpcAuthorization.rpcAuthorizationError(AuthOrchestrationOperateScope);
          return yield* deps.workspaceEntries
            .browse(input, { resolvedParentPath })
            .pipe(Effect.mapError(toBrowseError));
        }
        return yield* deps.workspaceEntries.browse(input).pipe(Effect.mapError(toBrowseError));
      }),
    [WS_METHODS.assetsCreateUrl]: (input: AssetCreateUrlInput) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        if (
          input.resource._tag === "attachment" ||
          input.resource._tag === "native-app-icon" ||
          input.resource._tag === "tool-output-image" ||
          input.resource._tag === "message-inline-image" ||
          // GitHub media names the repository it authenticates through itself.
          input.resource._tag === "github-media"
        ) {
          return yield* issueAssetUrl({ resource: input.resource });
        }
        const ownerSaves = deps.isOwner && canAccessOutsideWorkspace;
        const ownerSaveBinding =
          ownerSaves && deps.ownerSession !== undefined ? { ownerSession: deps.ownerSession } : {};
        if (input.resource._tag === "media-file") {
          if (input.resource.save && !ownerSaves)
            return yield* new AssetFileSaveError({ reason: "not_owner" });
          const expandedPath = expandHomePath(
            input.resource.path,
            yield* HostProcess.HomeDirectory,
          );
          const isAbsolute = path.isAbsolute(expandedPath);
          // An absolute media path can be linked from a thread on another environment.
          if (
            isAbsolute &&
            !(input.resource.hostOnly && isWorkspaceImagePreviewPath(expandedPath))
          ) {
            if (
              !canAccessOutsideWorkspace &&
              !(yield* deps.workspaceScope.isReadPathAllowed(expandedPath))
            ) {
              return yield* RpcAuthorization.rpcAuthorizationError(AuthOrchestrationOperateScope);
            }
            return yield* issueAssetUrl({
              resource: input.resource,
              ownerSaves,
              ...ownerSaveBinding,
            });
          }
        }
        if (input.resource._tag === "draft-workspace-file") {
          if (!canAccessOutsideWorkspace) {
            if (path.isAbsolute(input.resource.path)) {
              if (!(yield* deps.workspaceScope.isReadPathAllowed(input.resource.path))) {
                return yield* RpcAuthorization.rpcAuthorizationError(AuthOrchestrationOperateScope);
              }
            } else {
              yield* deps.workspaceScope
                .assertWorkspaceCwd(input.resource.cwd, { expandHome: true })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new AssetWorkspacePathValidationError({
                        resource: input.resource,
                        cause,
                      }),
                  ),
                );
            }
          }
          // A project draft names its workspace directly; there is no
          // thread to resolve one from.
          return yield* issueAssetUrl({
            resource: input.resource,
            workspaceRoot: input.resource.cwd,
          });
        }
        if (input.resource._tag === "project-favicon") {
          const project = yield* deps.projectStore
            .findActiveByWorkspaceRoot(input.resource.cwd)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new AssetWorkspaceContextResolutionError({
                    resource: input.resource,
                    cause,
                  }),
              ),
            );
          if (Option.isNone(project)) {
            return yield* new AssetWorkspaceContextNotFoundError({
              resource: input.resource,
            });
          }
          // A cloned project exists before its files do. Clients ask again
          // when the clone lands (see createProjectFaviconUrlAtomFamily).
          const clone = yield* deps.projectCloneTracker.get(project.value.projectId);
          return yield* issueAssetUrl({
            resource: input.resource,
            ...(project.value.faviconPath ? { projectFaviconPath: project.value.faviconPath } : {}),
            projectCheckoutPending:
              clone !== null &&
              clone.phase !== "done" &&
              clone.destinationPath === project.value.workspaceRoot,
          });
        }
        const thread = yield* deps.threadManagement
          .getThreadRecords(input.resource.threadId, [])
          .pipe(
            NodeSqliteClient.readOnly,
            Effect.mapError(
              (cause) =>
                new AssetWorkspaceContextResolutionError({
                  resource: input.resource,
                  cause,
                }),
            ),
          );
        const project = yield* deps.projectService.getById(thread.thread.projectId).pipe(
          Effect.mapError(
            (cause) =>
              new AssetWorkspaceContextResolutionError({
                resource: input.resource,
                cause,
              }),
          ),
        );
        if (Option.isNone(project)) {
          return yield* new AssetWorkspaceContextNotFoundError({
            resource: input.resource,
          });
        }
        const workspaceRoot = thread.thread.worktreePath ?? project.value.workspaceRoot;
        if (input.resource._tag === "media-file" && !canAccessOutsideWorkspace) {
          const expandedPath = expandHomePath(
            input.resource.path,
            yield* HostProcess.HomeDirectory,
          );
          const candidatePath = path.isAbsolute(expandedPath)
            ? expandedPath
            : path.resolve(workspaceRoot, expandedPath);
          if (!(yield* deps.workspaceScope.isReadPathAllowed(candidatePath))) {
            return yield* RpcAuthorization.rpcAuthorizationError(AuthOrchestrationOperateScope);
          }
        }
        return yield* issueAssetUrl({
          resource: input.resource,
          workspaceRoot,
          ownerSaves,
          ...ownerSaveBinding,
        });
      }),
  };
  return {
    ...handlers,
    [WS_METHODS.assetsCreateUrls]: ({ resources }: AssetCreateUrlsInput) =>
      Effect.forEach(
        resources,
        (resource) =>
          handlers[WS_METHODS.assetsCreateUrl]({ resource }).pipe(
            Effect.match({
              onSuccess: (url) => ({ _tag: "url" as const, url }),
              onFailure: (error) => ({ _tag: "error" as const, error }),
            }),
          ),
        { concurrency: 8 },
      ).pipe(Effect.map((answers) => ({ answers }))),
  };
};

export const AllWsRpcGroup = WsRpcGroup.middleware(RpcInstrumentation).merge(
  ModelRoutingHook.extensionRpcGroup,
);
const ServerOperationsRpcGroup = WsServerRpcGroups[0].middleware(RpcInstrumentation);
const ServerWorkspaceRpcGroup = WsServerRpcGroups[1].middleware(RpcInstrumentation);
const ServerSessionRpcGroup = WsServerRpcGroups[2].middleware(RpcInstrumentation);
const ServerWsRpcGroup = ServerOperationsRpcGroup.merge(
  ServerWorkspaceRpcGroup,
  ServerSessionRpcGroup,
);
/** What the owner's model menu on a subagent card shows, without reading the lead's history. */
export const readSubagentTask = (
  threads: Pick<
    ThreadManagementService.ThreadManagementService["Service"],
    "getSubagentOwnerThreadId" | "getThreadRecords"
  >,
  taskId: string,
) =>
  Effect.gen(function* () {
    const id = NodeId.make(taskId);
    const owner = yield* threads.getSubagentOwnerThreadId?.(id) ?? Effect.succeed(null);
    if (owner === null) return null;
    const records = yield* threads.getThreadRecords(owner, ["subagents"], { subagentIds: [id] });
    const agent = records.subagents.find(
      (candidate) => candidate.id === id && candidate.origin === "app_owned",
    );
    return agent
      ? {
          brief: agent.prompt,
          title: agent.title,
          role: agent.role,
          instanceId: agent.providerInstanceId,
          model: agent.modelSelection?.model ?? agent.model,
        }
      : null;
  }).pipe(Effect.orElseSucceed(() => null));

export const layerModelRoutingExtensionRpc = (session: EnvironmentAuth.AuthenticatedSession) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const hook = Option.getOrUndefined(
        yield* Effect.serviceOption(ModelRoutingHook.ModelRoutingHook),
      );
      const providers = yield* ProviderRegistry.ProviderRegistry;
      const settings = yield* ServerSettings.ServerSettingsService;
      const rankings = yield* Effect.serviceOption(SubagentRankings);
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ModelRoutingHook.makeExtensionRpcLayer({
        isOwner: isOwnerSession(session),
        hook,
        getSubagentTask: (taskId: string) => readSubagentTask(threads, taskId),
        getProviders: providers.getProviders,
        getModelPreferences: settings.getSettings.pipe(
          Effect.map((s) => s.providerModelPreferences ?? undefined),
          Effect.orElseSucceed(() => undefined),
        ),
        getSubagentRankings: Option.isSome(rankings)
          ? rankings.value.getSnapshot().pipe(Effect.orElseSucceed(() => undefined))
          : Effect.succeed(undefined),
      });
    }),
  );
// Catch-up reads event headers. Bound the range scanned, then bound the number
// of shell rows fetched, so a burst in one chat still costs one shell read.
const SHELL_RESUME_MAX_GAP = 50_000;
const SHELL_RESUME_MAX_CHANGED_ROWS = 512;
const LEGACY_SHELL_RESUME_MAX_GAP = 1_000;
const LEGACY_SHELL_RESUME_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

/**
 * The snapshot, then every change after it. Changes are buffered from before the snapshot is
 * read, so a revocation published while it loads is not lost until the client reconnects.
 */
export const authAccessEvents = <E>(
  loadSnapshot: Effect.Effect<AuthAccessSnapshot, E>,
  changes: ReadonlyArray<
    Stream.Stream<
      PairingGrantStore.BootstrapCredentialChange | SessionStore.SessionCredentialChange
    >
  >,
  currentSessionId: AuthSessionId,
): Stream.Stream<AuthAccessStreamEvent, E> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const buffered = yield* Queue.unbounded<
        PairingGrantStore.BootstrapCredentialChange | SessionStore.SessionCredentialChange
      >();
      for (const stream of changes)
        yield* Effect.forkScoped(
          stream.pipe(Stream.runForEach((change) => Queue.offer(buffered, change))),
          { startImmediately: true },
        );
      const initialSnapshot = yield* loadSnapshot;
      const revisionRef = yield* Ref.make(1);
      const liveEvents: Stream.Stream<AuthAccessStreamEvent> = Stream.fromQueue(buffered).pipe(
        Stream.mapEffect((change) =>
          Ref.updateAndGet(revisionRef, (revision) => revision + 1).pipe(
            Effect.map((revision) => toAuthAccessStreamEvent(change, revision, currentSessionId)),
          ),
        ),
      );
      return Stream.concat(
        rpcInitialItems([
          { version: 1 as const, revision: 1, type: "snapshot" as const, payload: initialSnapshot },
        ]),
        liveEvents,
      );
    }),
  );

function toAuthAccessStreamEvent(
  change: PairingGrantStore.BootstrapCredentialChange | SessionStore.SessionCredentialChange,
  revision: number,
  currentSessionId: AuthSessionId,
): AuthAccessStreamEvent {
  switch (change.type) {
    case "pairingLinkUpserted":
      return {
        version: 1,
        revision,
        type: "pairingLinkUpserted",
        payload: { ...change.pairingLink, ...authScopeResponse(change.pairingLink.scopes) },
      };
    case "pairingLinkRemoved":
      return {
        version: 1,
        revision,
        type: "pairingLinkRemoved",
        payload: { id: change.id },
      };
    case "clientUpserted":
      return {
        version: 1,
        revision,
        type: "clientUpserted",
        payload: {
          ...change.clientSession,
          ...authScopeResponse(change.clientSession.scopes),
          current: change.clientSession.sessionId === currentSessionId,
        },
      };
    case "clientRemoved":
      return {
        version: 1,
        revision,
        type: "clientRemoved",
        payload: { sessionId: change.sessionId },
      };
  }
}

const isClientSurface = Schema.is(ClientSurface);
const isClientConnectionMethod = Schema.is(ClientConnectionMethod);
const isClientDeviceType = Schema.is(ClientDeviceType);
const isClientOs = Schema.is(ClientOs);
const isClientWebDeployment = Schema.is(ClientWebDeployment);
const MAX_CLIENT_APP_VERSION_LENGTH = 64;
const MAX_CLIENT_BROWSER_LENGTH = 64;
const MAX_CLIENT_DEVICE_MODEL_LENGTH = 80;

export function hasCompatibleOrchestrationProtocol(url: URL): boolean {
  return (
    url.searchParams.get(ORCHESTRATION_PROTOCOL_QUERY_PARAM) ===
    String(ORCHESTRATION_PROTOCOL_VERSION)
  );
}

export function shouldUseBoundedThreadSnapshot(input: {
  readonly acceptBoundedSnapshot?: boolean;
}): boolean {
  return input.acceptBoundedSnapshot === true;
}

// Optional client identity announced on the /ws upgrade URL next to wsTicket.
// Lenient by design: absent or malformed values degrade to {} so a connection
// never fails over attribution metadata.
function readClientConnectionOrigin(
  request: HttpServerRequest.HttpServerRequest,
): OrchestrationClientOrigin {
  const url = HttpServerRequest.toURL(request);
  if (Option.isNone(url)) {
    return {};
  }
  const surface = url.value.searchParams.get("clientSurface");
  const appVersion = url.value.searchParams.get("clientAppVersion")?.trim() ?? "";
  return {
    ...(isClientSurface(surface) ? { surface } : {}),
    ...(appVersion !== "" && appVersion.length <= MAX_CLIENT_APP_VERSION_LENGTH
      ? { appVersion }
      : {}),
  };
}

// Client telemetry stays in this socket's RPC layer. It must not become a
// server-global "current client" because several client types can connect at once.
function readClientAnalyticsProps(request: HttpServerRequest.HttpServerRequest) {
  const url = HttpServerRequest.toURL(request);
  if (Option.isNone(url)) {
    return {};
  }

  const surface = url.value.searchParams.get("clientSurface");
  const appVersion = url.value.searchParams.get("clientAppVersion")?.trim() ?? "";
  const deviceType = url.value.searchParams.get("clientDeviceType");
  const os = url.value.searchParams.get("clientOs");
  const webDeployment = url.value.searchParams.get("clientWebDeployment");
  const browser = url.value.searchParams.get("clientBrowser")?.trim() ?? "";
  const connectionMethod = url.value.searchParams.get("connectionMethod");
  const rawOsMajorVersion = url.value.searchParams.get("clientOsMajorVersion") ?? "";
  const osMajorVersion = Number(rawOsMajorVersion);
  const deviceModel = url.value.searchParams.get("clientDeviceModel")?.trim() ?? "";
  const isMobile = surface === "mobile";
  const hasOsMajorVersion =
    isMobile && rawOsMajorVersion !== "" && Number.isInteger(osMajorVersion) && osMajorVersion > 0;
  const hasDeviceModel =
    isMobile && deviceModel !== "" && deviceModel.length <= MAX_CLIENT_DEVICE_MODEL_LENGTH;

  return {
    ...(isClientSurface(surface) ? { surface } : {}),
    ...(appVersion !== "" && appVersion.length <= MAX_CLIENT_APP_VERSION_LENGTH
      ? { appVersion, clientAppVersion: appVersion }
      : {}),
    ...(isClientOs(os)
      ? {
          clientOs: os,
          ...(isMobile && (os === "iOS" || os === "Android") ? { os } : {}),
        }
      : {}),
    ...(isClientDeviceType(deviceType) ? { clientDeviceType: deviceType } : {}),
    ...(surface === "web" && isClientWebDeployment(webDeployment) ? { webDeployment } : {}),
    ...(surface === "web" && browser !== "" && browser.length <= MAX_CLIENT_BROWSER_LENGTH
      ? { clientBrowser: browser }
      : {}),
    ...(hasOsMajorVersion ? { osMajorVersion, clientOsMajorVersion: osMajorVersion } : {}),
    ...(hasDeviceModel ? { deviceModel, clientDeviceModel: deviceModel } : {}),
    ...(isClientConnectionMethod(connectionMethod) ? { connectionMethod } : {}),
  };
}

const enrichProjectShells = Effect.fn("ws.orchestrationV2.enrichProjectShells")(
  (projects: ReadonlyArray<OrchestrationProjectShell>) =>
    Effect.flatMap(ProjectEnrichmentService.ProjectEnrichmentService, (projectEnrichment) =>
      Effect.forEach(
        projects,
        (project) =>
          // Non-blocking: emit with cached identity (or null) and schedule
          // background resolution. subscribeChanges is attached before
          // loadSnapshot, so later identity completions push refreshed
          // shells for multi-env grouping without blocking the initial
          // snapshot or completion marker on slow git probes.
          projectEnrichment.getAvailable(project.workspaceRoot).pipe(
            Effect.map((enrichment) => ({
              project: {
                ...project,
                repositoryIdentity: enrichment.repositoryIdentity,
              },
              repositoryIdentityResolved: enrichment.repositoryIdentityResolved,
            })),
          ),
        { concurrency: 16 },
      ).pipe(
        Effect.map((enriched) => ({
          projects: enriched.map((entry) => entry.project),
          resolvedRepositoryIdentityRoots: enriched
            .filter((entry) => entry.repositoryIdentityResolved)
            .map((entry) => entry.project.workspaceRoot),
        })),
      ),
    ),
);

export const subscribeOrchestrationV2Thread = Effect.fn("ws.orchestrationV2.subscribeThread")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly afterSequence?: number;
    readonly requestCompletionMarker?: boolean;
    readonly acceptBoundedSnapshot?: boolean;
    readonly acceptCompactTurnItems?: boolean;
    readonly snapshotUserTurnLimit?: number;
    readonly acceptDedupedBodies?: boolean;
    readonly acceptCompactIds?: boolean;
    readonly acceptTextAppends?: boolean;
    readonly acceptTurnItemTextAppends?: boolean;
  }) {
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const dedupeBodies = input.acceptDedupedBodies === true;
    // Replay, snapshot, and live tail share one deduper: it must see every delivered record.
    const withLiveDedupe = <E, R>(stream: Stream.Stream<OrchestrationV2ThreadStreamItem, E, R>) =>
      dedupeBodies
        ? Stream.suspend(() =>
            Stream.map(
              stream,
              makeLiveBodyDeduper({
                textAppends: input.acceptTextAppends === true,
                turnItemTextAppends: input.acceptTurnItemTextAppends === true,
              }),
            ),
          )
        : stream;
    const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
    const credentialRecovery = yield* Effect.serviceOption(ProviderCredentials.ProviderCredentials);

    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.thread_id": input.threadId,
    });
    yield* threadManagement.ensureLegacyTranscript(input.threadId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestrationV2GetThreadProjectionError({
            threadId: input.threadId,
            message: "The older messages of this chat could not be loaded. Try again.",
            cause,
          }),
      ),
    );
    // Opening a chat's detail stream counts as an on-demand picture scan so
    // older or already-visited chats refresh changed/missing logos without
    // relying on bulk startup scans.
    yield* Effect.serviceOption(ThreadAppearance.ThreadAppearance).pipe(
      Effect.flatMap((appearance) =>
        Option.isSome(appearance)
          ? threadManagement.getThreadShell(input.threadId).pipe(
              Effect.flatMap((shell) =>
                shell ? appearance.value.schedule([shell], [], { onDemand: true }) : Effect.void,
              ),
              Effect.ignoreCause,
              Effect.forkDetach,
              Effect.asVoid,
            )
          : Effect.void,
      ),
    );

    const eventStreamFrom = (afterSequence: number) =>
      threadManagement
        .streamStoredEventsFrom({
          threadId: input.threadId,
          afterSequence,
        })
        .pipe(
          Stream.map(threadEventItemForWire),
          coalesceThreadLiveStream,
          Stream.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: "This chat could not be loaded. SSHCode tries again by itself.",
                cause,
              }),
          ),
        );

    // A fork shows its sources' items up to each fork point, but their later updates
    // (such as a secret card answered in the original chat) land on the source's stream.
    // Returns the latest such change after the cursor (0 for none), or null for a chat that
    // is not a fork.
    const latestInheritedChangeAfter = (afterSequence: number) =>
      Effect.gen(function* () {
        // A chat or source that can no longer be read has nothing left to change.
        const seen = new Set([input.threadId]);
        // The chat's own fork link comes from its shell; each source's link from its records below.
        const own = yield* Effect.option(threadManagement.getThreadShell(input.threadId));
        let fork = Option.isSome(own) ? (own.value?.forkedFrom ?? null) : null;
        const isFork = fork?.type === "run";
        if (!isFork) return null;
        let latest = 0;
        while (fork?.type === "run" && !seen.has(fork.threadId)) {
          seen.add(fork.threadId);
          const forkRunId = fork.runId;
          const read = yield* Effect.option(
            threadManagement.getThreadRecords(fork.threadId, ["runs"]),
          );
          if (Option.isNone(read)) break;
          const source = read.value;
          const boundary = source.runs.find((run) => run.id === forkRunId)?.ordinal;
          if (boundary === undefined) break;
          const changed = yield* applicationEvents.latestRunEventAfter({
            threadId: fork.threadId,
            runIds: source.runs.filter((run) => run.ordinal <= boundary).map((run) => run.id),
            afterSequence,
          });
          latest = Math.max(latest, changed);
          fork = source.thread.forkedFrom;
        }
        return latest;
      }).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestrationV2GetThreadProjectionError({
              threadId: input.threadId,
              message: "This chat could not be loaded. SSHCode tries again by itself.",
              cause,
            }),
        ),
      );

    const useBoundedSnapshot = shouldUseBoundedThreadSnapshot(input);
    const sourceLimit = useBoundedSnapshot
      ? THREAD_RESUME_MAX_WINDOW_SOURCE_EVENTS
      : THREAD_RESUME_MAX_SOURCE_EVENTS;
    const loadReplayThrough = (afterSequence: number, throughSequence: number) =>
      applicationEvents
        .readAgentEvents({
          threadId: input.threadId,
          afterSequence,
          throughSequence,
          limit: sourceLimit + 1,
          // A row a newer build wrote (e.g. after a downgrade) must not fail
          // every resubscribe. The live tail resumes from `highWater`, so a
          // dropped row never hides later events.
          skipUnknownEventTypes: true,
        })
        .pipe(
          Stream.map((stored) => ({
            kind: "event" as const,
            sequence: stored.sequence,
            event: projectDomainEventForWire(stored.event),
          })),
          Stream.mapEffect((item) =>
            Option.isSome(credentialRecovery)
              ? credentialRecovery.value
                  .enrichEvent(item.event)
                  .pipe(Effect.map((event) => ({ ...item, event })))
              : Effect.succeed(item),
          ),
          Stream.runCollect,
          NodeSqliteClient.readOnly,
          Effect.map((items) => Array.from(items)),
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: "This chat could not be loaded. SSHCode tries again by itself.",
                cause,
              }),
          ),
        );

    // The RPC server waits for the client's ack after each chunk, so every chunk of the
    // prefix costs a round trip. The marker rides in the same chunk as what it completes.
    const completionItems =
      input.requestCompletionMarker === true ? [{ kind: "synchronized" as const }] : [];

    // `coversThrough` raises the cursor past inherited changes the snapshot already shows.
    const loadSnapshotItem = Effect.fn("ws.orchestrationV2.loadThreadSnapshotItem")(function* (
      coversThrough = 0,
    ) {
      const read = yield* (
        useBoundedSnapshot
          ? threadManagement.getThreadSnapshotWindow(input.threadId, {
              rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
              forWire: true,
              userTurnLimit: clampSnapshotUserTurnLimit(input.snapshotUserTurnLimit),
            })
          : threadManagement.getThreadSnapshot(input.threadId)
      ).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestrationV2GetThreadProjectionError({
              threadId: input.threadId,
              message: "This chat could not be loaded. SSHCode tries again by itself.",
              cause,
            }),
        ),
      );
      const snapshotSequence = Math.max(read.snapshotSequence, coversThrough);
      const snapshot = { ...read, snapshotSequence };
      if (useBoundedSnapshot) {
        return buildBoundedThreadStreamSnapshot({
          ...snapshot,
          compactTurnItems: input.acceptCompactTurnItems === true,
          dedupeBodies,
          ...(input.snapshotUserTurnLimit === undefined
            ? {}
            : { snapshotUserTurnLimit: input.snapshotUserTurnLimit }),
          compactIds: input.acceptCompactIds === true,
        });
      }
      const projection = yield* projectFullThreadForWire(snapshot.projection);
      return {
        kind: "snapshot" as const,
        snapshotSequence,
        projection: dedupeBodies ? dedupeSnapshotBodies(projection) : projection,
      };
    });

    const liveTailFrom = (afterSequence: number) =>
      resyncLiveTailOnOverflow({
        afterSequence,
        live: eventStreamFrom,
        snapshot: Effect.suspend(loadSnapshotItem).pipe(
          Effect.map((item) => ({
            items: [item] as const,
            snapshotSequence: item.snapshotSequence,
          })),
        ),
      });

    const snapshotThenLive = Effect.fn("ws.orchestrationV2.threadSnapshotThenLive")(function* (
      snapshotItem?: Effect.Success<ReturnType<typeof loadSnapshotItem>>,
    ) {
      const item = snapshotItem ?? (yield* loadSnapshotItem());
      const snapshotSequence = item.snapshotSequence;
      return withLiveDedupe(
        Stream.concat(rpcInitialItems([item, ...completionItems]), liveTailFrom(snapshotSequence)),
      );
    });

    // When the client already holds the projection (cached, or loaded over
    // HTTP) it passes that snapshot's sequence, and we resume by replaying
    // persisted events after it instead of re-sending the (potentially
    // multi-KB) snapshot frame over the socket. The event sink subscribes
    // to live events before reading the persisted tail, so no event
    // published during the replay window is lost; overlapping events are
    // deduped by sequence on the client.
    if (input.afterSequence !== undefined) {
      if (
        Option.isSome(credentialRecovery) &&
        (yield* credentialRecovery.value.refreshesOnResume(input.threadId))
      ) {
        return yield* snapshotThenLive();
      }
      // Retention may have trimmed events after an old cursor. The replay
      // stats below count only stored events, so they cannot tell.
      if (!(yield* EventLogCompaction.canReplayAfter(input.afterSequence))) {
        return yield* snapshotThenLive();
      }
      // Read before the snapshot, so a change after this point still moves past the cursor.
      // Reading from one below the cursor also tells whether the cursor is such a change.
      const inherited = yield* latestInheritedChangeAfter(input.afterSequence - 1);
      if (inherited !== null && inherited > input.afterSequence) {
        return yield* snapshotThenLive(yield* loadSnapshotItem(inherited));
      }
      const highWater = yield* applicationEvents.latestAgentSequence(input.threadId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestrationV2GetThreadProjectionError({
              threadId: input.threadId,
              message: "This chat could not be loaded. SSHCode tries again by itself.",
              cause,
            }),
        ),
      );
      // A cursor past this chat's events comes from another history, unless it is the
      // inherited change a fork's snapshot was raised to.
      if (input.afterSequence > highWater && inherited !== input.afterSequence) {
        return yield* snapshotThenLive();
      }
      if (input.afterSequence >= highWater) {
        // Caught-up fast path: skip replay stats and event-log scan when no newer events exist.
        return withLiveDedupe(
          Stream.concat(rpcInitialItems(completionItems), liveTailFrom(input.afterSequence)),
        );
      }
      const stats = yield* applicationEvents
        .getAgentReplayStats({
          threadId: input.threadId,
          afterSequence: input.afterSequence,
          throughSequence: highWater,
          maxEvents: sourceLimit,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: "This chat could not be loaded. SSHCode tries again by itself.",
                cause,
              }),
          ),
        );
      // Bound stored JSON before decoding, then check projected event
      // size separately. Neither byte count is a bound on process memory.
      if (
        stats.eventCount > sourceLimit ||
        stats.rawPayloadBytes === null ||
        !isThreadReplayRawPayloadSafe(stats.rawPayloadBytes)
      ) {
        return yield* snapshotThenLive();
      }
      if (stats.hasCreateEvent) {
        const shell = yield* threadManagement.getThreadShell(input.threadId).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: "This chat could not be loaded. SSHCode tries again by itself.",
                cause,
              }),
          ),
        );
        // A retained creation can belong to a thread already deleted.
        // Only replace its bounded replay when a snapshot can exist.
        if (shell !== null) return yield* snapshotThenLive();
      }
      const replay = compactThreadReplay(yield* loadReplayThrough(input.afterSequence, highWater));
      // Large ranges pay for a snapshot read only once. Compare with the actual
      // representation this client would receive (including its window hint).
      const comparisonSnapshot =
        stats.eventCount > THREAD_RESUME_SNAPSHOT_COMPARE_EVENTS
          ? yield* loadSnapshotItem()
          : undefined;
      const replayEncodedBytes = threadReplayEncodedBytes(replay);
      const plan = decideThreadResume({
        afterSequence: input.afterSequence,
        highWater,
        replayEventCount: replay.length,
        replayEncodedBytes,
        ...(comparisonSnapshot === undefined
          ? {}
          : {
              snapshotEncodedBytes: threadSnapshotComparisonBytes(
                comparisonSnapshot,
                replayEncodedBytes,
              ),
            }),
      });
      if (plan.mode === "snapshot") {
        return yield* snapshotThenLive(comparisonSnapshot);
      }
      return withLiveDedupe(
        Stream.concat(rpcInitialItems([...replay, ...completionItems]), liveTailFrom(highWater)),
      );
    }

    return yield* snapshotThenLive();
  },
);

type ThreadShellReader = ThreadManagementService.ThreadManagementService["Service"];
type SharedThreadShellCache = Cache.Cache<
  string,
  Effect.Success<ReturnType<ThreadShellReader["getThreadShell"]>>,
  Effect.Error<ReturnType<ThreadShellReader["getThreadShell"]>>
>;
// Every connected client re-reads a busy thread's shell for the same events.
// One read per thread and event serves them all, per server instance.
const sharedThreadShellCaches = new WeakMap<ThreadShellReader, SharedThreadShellCache>();
const SHARED_SHELL_CACHE_SIZE = 512;
const SHARED_SHELL_KEY_SEPARATOR = "\u0000";

const sharedThreadShellCache = Effect.fnUntraced(function* (threadManagement: ThreadShellReader) {
  let cache = sharedThreadShellCaches.get(threadManagement);
  if (cache === undefined) {
    cache = yield* Cache.makeWith(
      (key: string) =>
        readThreadRowInOrder(
          threadManagement.getThreadShell(
            ThreadId.make(key.slice(0, key.indexOf(SHARED_SHELL_KEY_SEPARATOR))),
          ),
        ),
      {
        capacity: SHARED_SHELL_CACHE_SIZE,
        // Long enough for every client's batch window, never a stale failure.
        timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.seconds(10) : Duration.zero),
      },
    );
    sharedThreadShellCaches.set(threadManagement, cache);
  }
  return cache;
});

const readSharedThreadShell = Effect.fn("ws.orchestrationV2.readSharedThreadShell")(function* (
  threadManagement: ThreadShellReader,
  threadId: ThreadId,
  sequence: number,
) {
  const cache = yield* sharedThreadShellCache(threadManagement);
  return yield* Cache.get(cache, `${threadId}${SHARED_SHELL_KEY_SEPARATOR}${sequence}`);
});

const setReadsPausedUntil = new WeakMap<ThreadShellReader, number>();

/**
 * Read just the changed rows together, including chats that stopped. A missing or long
 * chat still gets its own read, and so does every chat when the group read fails.
 */
const readChangedShellsTogether = Effect.fn("ws.orchestrationV2.readChangedShellsTogether")(
  function* (input: {
    readonly sql: SqlClient.SqlClient;
    readonly threadManagement: ThreadShellReader;
    readonly events: ReadonlyArray<ShellApplicationEvent>;
  }) {
    const { sql, threadManagement, events } = input;
    if (events.length < SHELL_SET_READ_MIN_CHATS) return;
    const now = yield* Clock.currentTimeMillis;
    if (now < (setReadsPausedUntil.get(threadManagement) ?? 0)) return;
    const cache = yield* sharedThreadShellCache(threadManagement);
    const wanted = new Map<ThreadId, string>();
    for (const stored of events) {
      if ("aggregateKind" in stored) continue;
      const key = `${stored.event.threadId}${SHARED_SHELL_KEY_SEPARATOR}${stored.sequence}`;
      if (!(yield* Cache.has(cache, key))) wanted.set(stored.event.threadId, key);
    }
    if (wanted.size < SHELL_SET_READ_MIN_CHATS) return;
    const changed = yield* sql
      .withTransaction(
        threadManagement.readShellSnapshot({
          location: "active",
          threadIds: [...wanted.keys()],
          leaveOutUnreadable: true,
        }),
      )
      .pipe(NodeSqliteClient.readOnly, Effect.flatten, readThreadRowsInOrder);
    let used = 0;
    let long = 0;
    for (const shell of changed.threads) {
      const key = wanted.get(shell.id);
      if (key === undefined) continue;
      if (shell.itemCount >= SHELL_SET_READ_MAX_ITEMS) {
        long += 1;
        continue;
      }
      used += 1;
      yield* Cache.set(cache, key, shell);
    }
    if (used < long) setReadsPausedUntil.set(threadManagement, now + SHELL_SET_READ_PAUSE_MS);
  },
  (effect) => Effect.ignoreCause(effect),
);

const FAMILY_CACHE_MAX = 64;
const FAMILY_MEMBER_ROOT_MAX = 4_096;
const FAMILY_INCREMENTAL_MAX_GAP = 4_096;
const FAMILY_INCREMENTAL_MAX_SCAN = 256;
const FAMILY_INCREMENTAL_MAX_CHANGED = 32;

const isShellSnapshotError = Schema.is(OrchestrationV2GetShellSnapshotError);
const SUBAGENTS_NOT_LOADED = "The subagents of this chat could not be loaded. Try again.";

interface SharedLiveShellHub {
  readonly subscribers: Set<LiveShellBacklog<OrchestrationV2GetShellSnapshotError>>;
  pump:
    | {
        fiber: Fiber.Fiber<void, never> | undefined;
        readonly ready: Deferred.Deferred<number, OrchestrationV2GetShellSnapshotError>;
      }
    | undefined;
  /** Set while the pump waits for a change and for a client that is ready to take it. */
  resumePump: (() => void) | undefined;
}

// One coalesced live shell projector per server instance: fan-out DB reads and
// picture checks happen once per batch regardless of connected client count,
// and stop completely when no client is subscribed, or while none is ready for more.
const sharedLiveShellHubs = new WeakMap<ThreadShellReader, SharedLiveShellHub>();
// A batch waits this long for more changes. A costly or large one makes the next wait longer, so
// many busy chats cannot fill the main thread, or a phone's link, while a single change still
// shows at once.
const SHELL_COALESCE_MS = 50;
const SHELL_COALESCE_MAX_MS = 250;
const SHELL_COALESCE_COST_FACTOR = 5;
const SHELL_COALESCE_MS_PER_ROW = 8;

const SHELL_SET_READ_MIN_CHATS = 4;
// Long chats' rows reuse an item count for a while (`getThreadShell`). A set read counts afresh,
// so theirs are still read one by one: a count must never go back.
const SHELL_SET_READ_MAX_ITEMS = 1_000;
/** How long a server whose changing chats are mostly long ones goes without set reads. */
const SHELL_SET_READ_PAUSE_MS = 60_000;

type ThreadShellRow = NonNullable<Effect.Success<ReturnType<ThreadShellReader["getThreadShell"]>>>;
type ShellDecorationCursor = ReturnType<typeof shellDecorationCursor>;

interface CachedThreadFamily {
  readonly rootThreadId: ThreadId | null;
  snapshotSequence: number;
  decorationCursor: ShellDecorationCursor;
  readonly threadsById: Map<ThreadId, ThreadShellRow>;
  threads: ReadonlyArray<ThreadShellRow>;
}

interface ThreadFamilyCacheState {
  readonly families: Map<string, CachedThreadFamily>;
  readonly memberToRoot: Map<ThreadId, ThreadId>;
  readonly inFlight: Map<
    string,
    Deferred.Deferred<
      { readonly snapshotSequence: number; readonly threads: ReadonlyArray<ThreadShellRow> },
      OrchestrationV2GetShellSnapshotError
    >
  >;
}

const threadFamilyCaches = new WeakMap<ThreadShellReader, ThreadFamilyCacheState>();

function getThreadFamilyCache(threadManagement: ThreadShellReader): ThreadFamilyCacheState {
  let state = threadFamilyCaches.get(threadManagement);
  if (state === undefined) {
    state = { families: new Map(), memberToRoot: new Map(), inFlight: new Map() };
    threadFamilyCaches.set(threadManagement, state);
  }
  return state;
}

function compareFamilyShellOrder(left: ThreadShellRow, right: ThreadShellRow): number {
  const byUpdated =
    DateTime.toEpochMillis(left.updatedAt) - DateTime.toEpochMillis(right.updatedAt);
  return byUpdated !== 0 ? byUpdated : String(left.id).localeCompare(String(right.id));
}

function rememberFamilyMemberRoot(
  state: ThreadFamilyCacheState,
  threadId: ThreadId,
  rootId: ThreadId,
) {
  state.memberToRoot.delete(threadId);
  state.memberToRoot.set(threadId, rootId);
  if (state.memberToRoot.size > FAMILY_MEMBER_ROOT_MAX) {
    const oldest = state.memberToRoot.keys().next().value;
    if (oldest !== undefined) state.memberToRoot.delete(oldest);
  }
}

function rememberCachedFamily(
  state: ThreadFamilyCacheState,
  key: string,
  entry: CachedThreadFamily,
) {
  state.families.delete(key);
  state.families.set(key, entry);
  while (state.families.size > FAMILY_CACHE_MAX) {
    const oldest = state.families.keys().next().value;
    if (oldest !== undefined) state.families.delete(oldest);
  }
}

export const readCachedThreadFamily = Effect.fn("ws.orchestrationV2.readCachedThreadFamily")(
  function* (input: {
    readonly sql: SqlClient.SqlClient;
    readonly threadManagement: ThreadShellReader;
    readonly applicationEvents: OrchestrationEventStore.OrchestrationEventStore["Service"];
    readonly options:
      | { readonly subagentFamilyOf: ThreadId }
      | { readonly allSubagentThreads: true };
    readonly message: string;
  }) {
    const { sql, threadManagement, applicationEvents, options, message } = input;
    const state = getThreadFamilyCache(threadManagement);
    const cacheKey =
      "subagentFamilyOf" in options
        ? `family:${state.memberToRoot.get(options.subagentFamilyOf) ?? options.subagentFamilyOf}`
        : "all";

    const runLoad = Effect.gen(function* () {
      const highWater = yield* applicationEvents.latestApplicationSequence.pipe(
        Effect.mapError((cause) => new OrchestrationV2GetShellSnapshotError({ message, cause })),
      );
      const decorationCursor = shellDecorationCursor();
      const cached = state.families.get(cacheKey);
      if (cached !== undefined) {
        const decorationChanges = shellDecorationChangesAfter(cached.decorationCursor);
        const gap = highWater - cached.snapshotSequence;
        if (gap === 0 && decorationChanges !== null && decorationChanges.threadIds.length === 0) {
          rememberCachedFamily(state, cacheKey, cached);
          return { snapshotSequence: highWater, threads: cached.threads };
        }
        if (
          gap >= 0 &&
          gap <= FAMILY_INCREMENTAL_MAX_GAP &&
          decorationChanges !== null &&
          typeof applicationEvents.readShellChanges === "function" &&
          (gap === 0 || (yield* EventLogCompaction.canReplayAfter(cached.snapshotSequence)))
        ) {
          const changes =
            gap === 0
              ? []
              : yield* applicationEvents
                  .readShellChanges({
                    afterSequence: cached.snapshotSequence,
                    throughSequence: highWater,
                    limit: FAMILY_INCREMENTAL_MAX_SCAN + 1,
                  })
                  .pipe(
                    Effect.mapError(
                      (cause) => new OrchestrationV2GetShellSnapshotError({ message, cause }),
                    ),
                  );
          const changedSeqByThreadId = new Map<ThreadId, number>();
          for (const item of changes) {
            if ("event" in item) {
              const prev = changedSeqByThreadId.get(item.event.threadId) ?? -1;
              if (item.sequence > prev)
                changedSeqByThreadId.set(item.event.threadId, item.sequence);
            }
          }
          const renamed = new Set(decorationChanges.threadIds.map((id) => ThreadId.make(id)));
          for (const tid of renamed) {
            if (!changedSeqByThreadId.has(tid)) changedSeqByThreadId.set(tid, highWater);
          }
          if (changes.length <= FAMILY_INCREMENTAL_MAX_SCAN) {
            // Unrelated chats churn global sequences constantly; skip candidates that SQLite
            // confirms are not active subagents of this cached root before fetching shells.
            const candidates: ThreadId[] = [];
            for (const id of changedSeqByThreadId.keys()) {
              if (cached.rootThreadId !== null && !cached.threadsById.has(id)) {
                candidates.push(id);
              }
            }
            const knownNonMembers = new Set<ThreadId>();
            if (cached.rootThreadId !== null && candidates.length > 0) {
              const rows = yield* sql<{ readonly thread_id: string; readonly is_member: number }>`
                SELECT t.thread_id,
                  CASE
                    WHEN t.deleted_at IS NULL
                      AND t.archived_at IS NULL
                      AND ${sql.literal(subagentThreadSql("t"))}
                      AND ${sql.literal(subagentRootThreadIdSql("t"))} = ${cached.rootThreadId}
                    THEN 1
                    ELSE 0
                  END AS is_member
                FROM orchestration_v2_projection_threads t
                  INDEXED BY sqlite_autoindex_orchestration_v2_projection_threads_1
                WHERE t.thread_id IN ${sql.in(candidates)}
              `.pipe(
                NodeSqliteClient.readOnly,
                Effect.mapError(
                  (cause) => new OrchestrationV2GetShellSnapshotError({ message, cause }),
                ),
              );
              for (const row of rows) {
                if (row.is_member === 0) knownNonMembers.add(ThreadId.make(row.thread_id));
              }
            }
            const toFetch: Array<readonly [ThreadId, number]> = [];
            for (const entry of changedSeqByThreadId.entries()) {
              if (!knownNonMembers.has(entry[0])) toFetch.push(entry);
            }
            if (toFetch.length <= FAMILY_INCREMENTAL_MAX_CHANGED) {
              if (toFetch.length === 0) {
                cached.snapshotSequence = highWater;
                cached.decorationCursor = decorationCursor;
                rememberCachedFamily(state, cacheKey, cached);
                return { snapshotSequence: highWater, threads: cached.threads };
              }
              const touched: ThreadShellRow[] = [];
              let mutated = false;
              const fetched = yield* Effect.forEach(
                toFetch,
                ([id, seq]) =>
                  // A name changes without an event, so a shared row can be from before it.
                  (renamed.has(id)
                    ? readThreadRowInOrder(threadManagement.getThreadShell(id))
                    : readSharedThreadShell(threadManagement, id, seq)
                  ).pipe(
                    withoutUnreadable(id),
                    Effect.map((shell) => [id, Option.getOrNull(shell)] as const),
                    Effect.mapError(
                      (cause) => new OrchestrationV2GetShellSnapshotError({ message, cause }),
                    ),
                  ),
                { concurrency: 4 },
              );
              for (const [id, shell] of fetched) {
                const belongs =
                  shell !== null &&
                  shell.archivedAt === null &&
                  shell.lineage.relationshipToParent === "subagent" &&
                  (cached.rootThreadId === null ||
                    shell.lineage.rootThreadId === cached.rootThreadId);
                if (belongs && shell !== null) {
                  cached.threadsById.set(id, shell);
                  rememberFamilyMemberRoot(state, id, shell.lineage.rootThreadId);
                  touched.push(shell);
                  mutated = true;
                } else if (cached.threadsById.delete(id)) {
                  mutated = true;
                }
              }
              if (mutated) {
                cached.threads = [...cached.threadsById.values()].sort(compareFamilyShellOrder);
              }
              cached.snapshotSequence = highWater;
              cached.decorationCursor = decorationCursor;
              rememberCachedFamily(state, cacheKey, cached);
              if (touched.length > 0) {
                yield* ThreadAppearance.scheduleShellPictures(touched);
              }
              return { snapshotSequence: highWater, threads: cached.threads };
            }
          }
        }
      }

      const fullCursor = shellDecorationCursor();
      const { threads, snapshotSequence } = yield* loadShellSnapshotParts({
        sql,
        readThreads: threadManagement.readShellSnapshot({
          location: "active",
          leaveOutUnreadable: true,
          ...options,
        }),
        listProjects: Effect.succeed([]),
        latestSequence: applicationEvents.latestApplicationSequence,
      }).pipe(
        Effect.mapError((cause) => new OrchestrationV2GetShellSnapshotError({ message, cause })),
      );
      const resolvedRoot =
        "subagentFamilyOf" in options
          ? (threads.threads[0]?.lineage.rootThreadId ?? options.subagentFamilyOf)
          : null;
      const storeKey = resolvedRoot === null ? "all" : `family:${resolvedRoot}`;
      const threadsById = new Map(threads.threads.map((shell) => [shell.id, shell] as const));
      for (const shell of threads.threads) {
        rememberFamilyMemberRoot(state, shell.id, shell.lineage.rootThreadId);
      }
      if ("subagentFamilyOf" in options && resolvedRoot !== null) {
        rememberFamilyMemberRoot(state, options.subagentFamilyOf, resolvedRoot);
      }
      // Only a row says which root a chat's family shares: a fork keeps its source's.
      if (resolvedRoot === null || threads.threads.length > 0) {
        rememberCachedFamily(state, storeKey, {
          rootThreadId: resolvedRoot,
          snapshotSequence,
          decorationCursor: fullCursor,
          threadsById,
          threads: threads.threads,
        });
      }
      yield* ThreadAppearance.scheduleShellPictures(threads.threads);
      return { snapshotSequence, threads: threads.threads };
    });

    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const existing = state.inFlight.get(cacheKey);
        if (existing !== undefined) return yield* restore(Deferred.await(existing));
        const created = Deferred.makeUnsafe<
          { readonly snapshotSequence: number; readonly threads: ReadonlyArray<ThreadShellRow> },
          OrchestrationV2GetShellSnapshotError
        >();
        state.inFlight.set(cacheKey, created);
        yield* runLoad.pipe(
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              if (state.inFlight.get(cacheKey) === created) state.inFlight.delete(cacheKey);
              return Deferred.done(created, exit);
            }),
          ),
          Effect.forkDetach,
        );
        return yield* restore(Deferred.await(created));
      }),
    );
  },
);

export const subscribeOrchestrationV2Shell = Effect.fn("ws.orchestrationV2.subscribeShell")(
  function* (input: OrchestrationV2SubscribeShellInput) {
    const omitIdleSubagents: IdleSubagentOmission | undefined =
      input.omitIdleAppOwnedSubagents === true
        ? "all"
        : input.omitIdleSubagents === true
          ? "provider"
          : undefined;
    const sql = yield* SqlClient.SqlClient;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const projectService = yield* ProjectService.ProjectService;
    const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;

    const enrichmentChanges = yield* projectEnrichment.subscribeChanges;
    // Non-event changes have no sequence in the live tail. Listen before any
    // snapshot or replay read, including while the client acknowledges its prefix.
    const decorationNotifications = yield* Queue.unbounded<string>();
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        subscribeBoxNamed((threadId) => Queue.offerUnsafe(decorationNotifications, threadId)),
      ),
      (unsubscribe) =>
        Effect.sync(unsubscribe).pipe(Effect.andThen(Queue.shutdown(decorationNotifications))),
    );
    const loadProjectMetadataSnapshot = Effect.fn("ws.orchestrationV2.loadProjectMetadataSnapshot")(
      function* (snapshotSequence: number) {
        const enriched = yield* enrichProjectShells(yield* projects.listShells());
        return {
          snapshot: {
            schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
            snapshotSequence,
            projects: enriched.projects,
            threads: [],
            archivedThreads: [],
          } as OrchestrationV2ShellSnapshot,
          resolvedRepositoryIdentityRoots: enriched.resolvedRepositoryIdentityRoots,
        };
      },
    );
    const loadSnapshotOnce = Effect.fn("ws.orchestrationV2.loadShellSnapshot")(function* () {
      const decorationCursor = shellDecorationCursor();
      const base = buildActiveShellSnapshot(
        yield* loadShellSnapshotParts({
          sql,
          readThreads: threadManagement.readShellSnapshot({
            location: "active",
            omitIdleSubagents,
            leaveOutUnreadable: true,
          }),
          listProjects: projects.listShells(),
          latestSequence: applicationEvents.latestApplicationSequence,
        }),
      );
      yield* ThreadAppearance.scheduleShellPictures(base.threads, base.projects);
      const enriched = yield* enrichProjectShells(base.projects);
      return {
        snapshot: {
          ...base,
          ...idleSubagentOmissionMarkers(omitIdleSubagents),
          decorationCursor,
          projects: enriched.projects,
        } as OrchestrationV2ShellSnapshot,
        resolvedRepositoryIdentityRoots: enriched.resolvedRepositoryIdentityRoots,
      };
    });
    const loadSnapshot = () => readShellSnapshotInOrder(loadSnapshotOnce());
    const projectItem = Effect.fn("ws.orchestrationV2.projectShellItem")(function* (
      stored: Extract<ShellApplicationEvent, { readonly aggregateKind: "project" }>,
    ) {
      if (stored.type === "project.deleted") {
        return {
          kind: "project.removed" as const,
          sequence: stored.sequence,
          projectId: stored.aggregateId,
        };
      }
      const project = yield* projectService.getShell(stored.aggregateId);
      return Option.match(project, {
        onNone: () => ({
          kind: "project.removed" as const,
          sequence: stored.sequence,
          projectId: stored.aggregateId,
        }),
        onSome: (value) => ({
          kind: "project.updated" as const,
          sequence: stored.sequence,
          project: value,
        }),
      });
    });

    // Coalescing makes each per-thread shell read represent every event
    // for that thread in the current window; reading only the affected
    // threads keeps the cost of a busy stream independent of how many
    // threads exist overall.
    const projectShellBatch = Effect.fnUntraced(function* (
      events: ReadonlyArray<ShellApplicationEvent>,
    ) {
      yield* readChangedShellsTogether({ sql, threadManagement, events });
      const items = yield* Effect.forEach(
        events,
        (stored) =>
          Effect.gen(function* () {
            if ("aggregateKind" in stored) {
              return yield* projectItem(stored);
            }
            const { threadId } = stored.event;
            const read = yield* readSharedThreadShell(
              threadManagement,
              threadId,
              stored.sequence,
            ).pipe(withoutUnreadable(threadId));
            // Failing here ended the list of every client, and again when they came back.
            if (Option.isNone(read)) return null;
            const shell = read.value;
            // Every shell event passes here: only a recently active chat with no picture yet
            // gets a scan from it. Opening a chat is what looks at a found picture again.
            if (shell) yield* ThreadAppearance.scheduleShellPictures([shell]);
            return shellStreamItemFromThreadShell({ stored, shell });
          }),
        { concurrency: 8 },
      );
      return items.filter((item) => item !== null);
    });
    const projectShellItems = Effect.fn("ws.orchestrationV2.projectShellItems")(function* (
      events: ReadonlyArray<ShellApplicationEvent>,
    ) {
      if (events.length <= SHARED_SHELL_CACHE_SIZE) return yield* projectShellBatch(events);
      // Consume each batch before the next one evicts its first rows from the cache.
      const batches = EffectArray.chunksOf(events, SHARED_SHELL_CACHE_SIZE);
      return (yield* Effect.forEach(batches, projectShellBatch)).flat();
    });

    const sentRows = makeSentThreadRows();
    const subscribeSharedLiveTail = (after: number) =>
      Stream.unwrap(
        Effect.gen(function* () {
          let hub = sharedLiveShellHubs.get(threadManagement);
          if (hub === undefined) {
            hub = { subscribers: new Set(), pump: undefined, resumePump: undefined };
            sharedLiveShellHubs.set(threadManagement, hub);
          }
          const currentHub = hub;
          const backlog = yield* Effect.acquireRelease(
            Effect.sync(() => {
              const created = makeLiveShellBacklog<OrchestrationV2GetShellSnapshotError>({
                onWaiting: () => currentHub.resumePump?.(),
              });
              currentHub.subscribers.add(created);
              return created;
            }),
            (created) =>
              Effect.gen(function* () {
                currentHub.subscribers.delete(created);
                if (currentHub.subscribers.size === 0 && currentHub.pump !== undefined) {
                  const active = currentHub.pump;
                  currentHub.pump = undefined;
                  if (active.fiber !== undefined) yield* Fiber.interrupt(active.fiber);
                }
              }),
          );
          const forkPump = Effect.runForkWith(yield* Effect.context<never>());
          const startPump = () => {
            const ready = Deferred.makeUnsafe<number, OrchestrationV2GetShellSnapshotError>();
            const pump = Effect.gen(function* () {
              const startSequence = yield* applicationEvents.latestApplicationSequence;
              // The newest event of each chat that changed since the last batch.
              const changed = new Map<string, ShellApplicationEvent>();
              const isWanted = () =>
                changed.size > 0 &&
                (changed.size > LIVE_STREAM_MAX_ITEMS ||
                  [...currentHub.subscribers].some((subscriber) => subscriber.isWaiting()));
              const awaitWanted = Effect.callback<void>((resume) => {
                if (isWanted()) return resume(Effect.void);
                const own = () => {
                  if (!isWanted()) return;
                  currentHub.resumePump = undefined;
                  resume(Effect.void);
                };
                currentHub.resumePump = own;
                return Effect.sync(() => {
                  // The next pump can already be waiting when this one is stopped.
                  if (currentHub.resumePump === own) currentHub.resumePump = undefined;
                });
              });
              const follow = applicationEvents
                .streamProjectedApplicationEvents({
                  afterSequence: startSequence,
                  project: toShellApplicationEvent,
                })
                .pipe(
                  Stream.runForEachArray((events) =>
                    Effect.sync(() => {
                      for (const stored of events) changed.set(shellEventKey(stored), stored);
                      currentHub.resumePump?.();
                    }),
                  ),
                  Effect.andThen(
                    Effect.fail(
                      new OrchestrationV2GetShellSnapshotError({
                        message: "Live shell stream ended.",
                      }),
                    ),
                  ),
                );
              const project = Effect.gen(function* () {
                let waitMs = SHELL_COALESCE_MS;
                while (currentHub.subscribers.size > 0) {
                  yield* awaitWanted;
                  if (changed.size > LIVE_STREAM_MAX_ITEMS) {
                    // Nobody took anything while this many chats changed: a fresh list is less.
                    for (const subscriber of currentHub.subscribers)
                      subscriber.fail(liveShellOverflow());
                    currentHub.subscribers.clear();
                    break;
                  }
                  yield* Effect.sleep(Duration.millis(waitMs));
                  const events = coalesceShellApplicationEvents(changed.values());
                  changed.clear();
                  const startedAt = performance.now();
                  const items = yield* projectShellItems(events);
                  for (const subscriber of currentHub.subscribers) {
                    if (!subscriber.offer(items)) currentHub.subscribers.delete(subscriber);
                  }
                  waitMs = Math.min(
                    SHELL_COALESCE_MAX_MS,
                    Math.max(
                      SHELL_COALESCE_MS,
                      items.length * SHELL_COALESCE_MS_PER_ROW,
                      (performance.now() - startedAt) * SHELL_COALESCE_COST_FACTOR,
                    ),
                  );
                }
                // Clients that need a fresh list start the next pump themselves.
                if (currentHub.pump?.ready === ready) currentHub.pump = undefined;
              });
              yield* Deferred.succeed(ready, startSequence);
              yield* Effect.raceFirst(follow, project);
            }).pipe(
              Effect.scoped,
              Effect.catchCause((cause) =>
                Effect.gen(function* () {
                  // The last client to leave takes the pump out before it stops it. Any other
                  // end, an interrupt too, must reach the clients, or they wait for good.
                  if (Cause.hasInterruptsOnly(cause) && currentHub.pump?.ready !== ready) return;
                  const raw = Cause.squash(cause);
                  const error = isShellSnapshotError(raw)
                    ? raw
                    : new OrchestrationV2GetShellSnapshotError({
                        message: "Live shell stream failed.",
                        cause: raw,
                      });
                  if (currentHub.pump?.ready === ready) currentHub.pump = undefined;
                  // In one step with that: whoever comes later has a pump of its own.
                  const subscribers = [...currentHub.subscribers];
                  yield* Deferred.fail(ready, error).pipe(Effect.ignore);
                  for (const subscriber of subscribers) subscriber.fail(error);
                }),
              ),
            );
            // Known to the hub before it runs, as it can end before the fork returns.
            const started: NonNullable<SharedLiveShellHub["pump"]> = { fiber: undefined, ready };
            currentHub.pump = started;
            started.fiber = forkPump(pump);
            return started;
          };
          // Checked and set in one step, so two clients connecting together share one pump.
          const activePump = currentHub.pump ?? startPump();
          const pumpStartSequence = yield* Deferred.await(activePump.ready);
          const highWater = yield* applicationEvents.latestApplicationSequence;
          const replayThrough = Math.max(pumpStartSequence, highWater);
          // Everything up to here is one row per chat that changed, read without the events' bodies.
          const replay =
            after < replayThrough
              ? Stream.fromIterableEffect(
                  applicationEvents
                    .readShellChanges({
                      afterSequence: after,
                      throughSequence: replayThrough,
                      limit: replayThrough - after,
                    })
                    .pipe(Effect.flatMap(projectShellItems)),
                )
              : Stream.empty;
          const live = backlog.stream.pipe(
            Stream.filter((item) => item.sequence > Math.max(after, replayThrough)),
          );
          return skipUnchangedThreadShells(Stream.concat(replay, live), sentRows);
        }),
      );

    const liveFrom = (afterSequence: number) =>
      resyncLiveTailOnOverflow({
        afterSequence,
        live: subscribeSharedLiveTail,
        snapshot: Effect.suspend(loadSnapshot).pipe(
          Effect.provideService(
            ProjectEnrichmentService.ProjectEnrichmentService,
            projectEnrichment,
          ),
          Effect.map((loaded) => ({
            items: shellStreamItemsFromInitialSnapshot({
              ...loaded,
              projectIdentities: projectIdentitiesDigest(loaded.snapshot.projects),
            }),
            snapshotSequence: loaded.snapshot.snapshotSequence,
          })),
        ),
      });

    const enrichmentRefreshes = Stream.fromSubscription(enrichmentChanges).pipe(
      Stream.filter((change) => change.repositoryIdentityResolved),
      Stream.groupedWithin(64, Duration.millis(25)),
      // Build the refresh from the identities the changes carry. Re-enriching
      // every project here re-requested each expired root, whose resolution
      // published again, so one expiry kept every subscriber reloading every
      // project's metadata once a minute.
      Stream.mapEffect((changes) =>
        Effect.gen(function* () {
          const identities = new Map(
            Array.from(changes, (change) => [
              change.workspaceRoot,
              change.enrichment.repositoryIdentity,
            ]),
          );
          const snapshotSequence = yield* applicationEvents.latestApplicationSequence;
          const changedProjects = (yield* projects.listShells()).flatMap((project) =>
            identities.has(project.workspaceRoot)
              ? [{ ...project, repositoryIdentity: identities.get(project.workspaceRoot) ?? null }]
              : [],
          );
          return shellStreamItemFromEnrichmentRefresh({
            snapshot: {
              schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
              snapshotSequence,
              projects: changedProjects,
              threads: [],
              archivedThreads: [],
            } as OrchestrationV2ShellSnapshot,
            changes: Array.from(changes),
          });
        }),
      ),
    );

    // Tab filing, schedules and other non-event fields ride the enrichment path.
    // The client patches existing rows without advancing the application sequence.
    const threadPatchFrame = (threadIds: Iterable<string>, requireAll = false) =>
      Effect.gen(function* () {
        const snapshotSequence = yield* applicationEvents.latestApplicationSequence;
        const shells = yield* Effect.forEach(
          new Set(threadIds),
          (threadId) => {
            const read = readThreadRowInOrder(
              threadManagement.getThreadShell(ThreadId.make(threadId)),
            );
            return requireAll
              ? read.pipe(withoutUnreadable(threadId), Effect.map(Option.getOrNull))
              : read.pipe(Effect.orElseSucceed(() => null));
          },
          { concurrency: 4 },
        );
        return {
          kind: "snapshot" as const,
          snapshot: {
            schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
            snapshotSequence,
            projects: [],
            threads: shells.filter(
              (shell): shell is NonNullable<typeof shell> =>
                shell !== null && shell.archivedAt === null,
            ),
            archivedThreads: [],
          } as OrchestrationV2ShellSnapshot,
          resolvedRepositoryIdentityRoots: [],
        };
      });
    const boxNamerRefreshes = Stream.fromQueue(decorationNotifications).pipe(
      Stream.groupedWithin(64, Duration.millis(250)),
      Stream.mapEffect((threadIds) => threadPatchFrame(threadIds)),
    );
    const metadataRefreshes = Stream.merge(enrichmentRefreshes, boxNamerRefreshes);

    // Always attach the enrichment subscription before the first load so
    // completions that race HTTP snapshot fetch still push a refresh.
    // When the client already holds a shell snapshot (cached, or loaded
    // over HTTP) it passes that snapshot's sequence. We still emit one
    // compact metadata refresh up front: getAvailable may have been cold on the
    // HTTP path (null identity), and enrichment PubSub events published
    // before this subscribe attached are dropped. Rehydrating here fills
    // repositoryIdentity for cross-environment project grouping even on
    // afterSequence resumes. Application events after the sequence still
    // stream as deltas; overlapping events are deduped by sequence on the
    // client.
    //
    // After the unmarked authoritative frame, emit a same-sequence
    // metadata-only frame for roots that already resolved successfully
    // (including cached null). Cold/failed roots stay unmarked and use
    // the PubSub enrichment path when they complete later.
    //
    // The RPC server waits for the client's ack after each chunk, so every chunk
    // of the prefix costs a round trip. Everything up to the completion marker
    // goes out as one chunk.
    const completionItems =
      input.requestCompletionMarker === true ? [{ kind: "synchronized" as const }] : [];
    const initialSnapshotItems = (
      loaded: {
        readonly snapshot: OrchestrationV2ShellSnapshot;
        readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
      },
      deleted: ReadonlyArray<LiveShellDelta>,
    ) =>
      rpcInitialItems([
        ...deleted,
        ...shellStreamItemsFromInitialSnapshot({
          snapshot: loaded.snapshot,
          resolvedRepositoryIdentityRoots: loaded.resolvedRepositoryIdentityRoots,
          projectIdentities: projectIdentitiesDigest(loaded.snapshot.projects),
        }),
        ...completionItems,
      ]);

    // Initial unmarked (+ optional same-load marked) always drains first.
    // Enrichment merges only with the post-prefix tail so a ready marked
    // refresh cannot interleave before the authoritative initial frame.
    const stream = yield* Effect.gen(function* () {
      const snapshotAndFollow = Effect.gen(function* () {
        const loaded = yield* loadSnapshot();
        const deleted =
          input.afterSequence === undefined
            ? []
            : yield* readDeletedWhileAway({
                sql,
                afterSequence: input.afterSequence,
                throughSequence: loaded.snapshot.snapshotSequence,
              });
        return composeShellStreamWithEnrichment({
          initial: initialSnapshotItems(loaded, deleted),
          tail: liveFrom(loaded.snapshot.snapshotSequence),
          enrichment: metadataRefreshes,
        });
      });
      if (input.afterSequence === undefined) return yield* snapshotAndFollow;

      const highWater = yield* applicationEvents.latestApplicationSequence;
      const gap = highWater - input.afterSequence;
      const decorationChanges = shellDecorationChangesAfter(input.decorationCursor);
      if (
        gap < 0 ||
        gap > SHELL_RESUME_MAX_GAP ||
        decorationChanges === null ||
        !(yield* EventLogCompaction.canReplayAfter(input.afterSequence))
      ) {
        return yield* snapshotAndFollow;
      }
      // A legacy cursor cannot identify the last decoration the client saw,
      // especially across a server restart. Keep its original replay bounds.
      if (input.decorationCursor === undefined && gap > 0) {
        if (gap > LEGACY_SHELL_RESUME_MAX_GAP) return yield* snapshotAndFollow;
        const stats = yield* applicationEvents.getReplayStats({
          afterSequence: input.afterSequence,
          throughSequence: highWater,
        });
        if (stats.rawPayloadBytes > LEGACY_SHELL_RESUME_MAX_PAYLOAD_BYTES) {
          return yield* snapshotAndFollow;
        }
      }

      const changes =
        gap === 0
          ? []
          : yield* applicationEvents.readShellChanges({
              afterSequence: input.afterSequence,
              throughSequence: highWater,
              limit: SHELL_RESUME_MAX_CHANGED_ROWS + 1,
            });
      // Retention can start between the cursor check and the read.
      if (gap > 0 && !(yield* EventLogCompaction.canReplayAfter(input.afterSequence))) {
        return yield* snapshotAndFollow;
      }
      const patchIds = new Set([
        ...decorationChanges.threadIds,
        ...appMonitorThreadIds(),
        ...(input.refreshMonitorThreadIds ?? []),
      ]);
      if (changes.length + patchIds.size > SHELL_RESUME_MAX_CHANGED_ROWS) {
        return yield* snapshotAndFollow;
      }
      const loaded = yield* loadProjectMetadataSnapshot(highWater);
      const projectIdentities = projectIdentitiesDigest(loaded.snapshot.projects);
      const resumeMetadataItems =
        input.knownProjectIdentities !== undefined &&
        input.knownProjectIdentities === projectIdentities
          ? []
          : shellStreamItemsFromResumeSnapshot({
              snapshot: loaded.snapshot,
              resolvedRepositoryIdentityRoots: loaded.resolvedRepositoryIdentityRoots,
              projectIdentities,
            });
      const replay = yield* projectShellItems(changes);
      const patches = patchIds.size === 0 ? [] : [yield* threadPatchFrame(patchIds, true)];
      return composeShellStreamWithEnrichment({
        initial: rpcInitialItems([
          ...resumeMetadataItems,
          ...replay,
          ...patches,
          ...completionItems.map((item) => ({
            ...item,
            decorationCursor: decorationChanges.cursor,
            throughSequence: highWater,
          })),
        ]),
        tail: liveFrom(highWater),
        enrichment: metadataRefreshes,
      });
    }).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestrationV2GetShellSnapshotError({
            message: "The list of chats could not be loaded. SSHCode tries again by itself.",
            cause,
          }),
      ),
    );

    return rereadOlderThreadRows(
      stream,
      (threadId) => threadManagement.getThreadShell(threadId),
      sentRows,
    ).pipe(
      dedupeShellEnrichment,
      Stream.mapError(
        (cause) =>
          new OrchestrationV2GetShellSnapshotError({
            message: "Failed while streaming the application shell",
            cause,
          }),
      ),
    );
  },
);

export const layerWsRpc = (
  currentSession: EnvironmentAuth.AuthenticatedSession,
  clientOrigin: OrchestrationClientOrigin,
  clientAnalyticsProps: Readonly<Record<string, unknown>>,
  previewAutomationBroker: PreviewAutomationBroker.PreviewAutomationBroker["Service"],
  serverBrowser: ServerBrowser.ServerBrowser["Service"],
  localTerminalClient = false,
  privateKeyAccess = false,
  serverScope?: Scope.Scope,
  /** A direct plain connection. Encrypted sessions carry large files on every route. */
  directNetwork = false,
  /** Ends with the socket. This layer's own scope ends as soon as the handlers are built. */
  connectionScope?: Scope.Scope,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const takeOverBackgroundScope = serverScope ?? (yield* Effect.scope);
      const terminalHandoff = Option.getOrElse(
        yield* Effect.serviceOption(TerminalHandoffService.TerminalHandoffService),
        () =>
          TerminalHandoffService.TerminalHandoffService.of({
            watch: () =>
              Stream.fail(
                new TerminalHandoffError({
                  message: "Terminal handoff isn't available on this server.",
                }),
              ),
            open: () =>
              Effect.fail(
                new TerminalHandoffError({
                  message: "Terminal handoff isn't available on this server.",
                }),
              ),
            bringBack: () =>
              Effect.fail(
                new TerminalHandoffError({
                  message: "Terminal handoff isn't available on this server.",
                }),
              ),
          }),
      );
      const modelRouting = yield* Effect.serviceOption(ModelRoutingHook.ModelRoutingHook);
      const autoModel = yield* Effect.serviceOption(AutoModel.AutoModel);
      const autoModelReport = yield* Effect.serviceOption(AutoModelReport.AutoModelReport);
      const chatTabs = yield* ChatTabs.ChatTabs;
      const chatControls = yield* ChatControls.ChatControls;
      const firstSubagentVerdicts = yield* FirstSubagentVerdicts.FirstSubagentVerdicts;
      const currentSessionId = currentSession.sessionId;
      // How many could not be ended (each is tried twice).
      const endOwnerPhoneSessions = (sessions: ReadonlyArray<string>) =>
        Effect.forEach(sessions, (id) =>
          serverAuth.revokeSession(AuthSessionId.make(id)).pipe(
            Effect.retry({ times: 1 }),
            Effect.as(0),
            Effect.orElseSucceed(() => 1),
          ),
        ).pipe(Effect.map((failed) => failed.reduce((sum, one) => sum + one, 0)));
      const e2eDeviceStore = yield* Effect.serviceOption(E2eDeviceStore.E2eDeviceStore);
      const e2eRequireSwitch = yield* Effect.serviceOption(E2eRequireSwitch.E2eRequireSwitch);
      const e2eAvailable = yield* E2eRequire.e2eSocketEnabled;
      const e2eRequestSession = yield* Effect.serviceOption(E2eRequestSession.E2eRequestSession);
      const outsideAgents = yield* OutsideAgents.OutsideAgents;
      const monitors = yield* Effect.serviceOption(MonitorService.MonitorService);
      const sql = yield* SqlClient.SqlClient;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const intakeContext = yield* Effect.context<
        | ThreadManagementService.ThreadManagementService
        | ThreadLaunchService.ThreadLaunchService
        | FileSystem.FileSystem
        | ServerConfig.ServerConfig
        | ServerSettings.ServerSettingsService
      >();
      const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      const projectService = yield* ProjectService.ProjectService;
      const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
      const threadSearch = yield* ThreadSearch.ThreadSearch;

      const providerSessionsV2 = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const mcpAppRequests = yield* McpAppRequests.McpAppRequests;
      const drafts = yield* ComposerSync.ComposerSync;
      const personalWords = yield* makePersonalWordsReader;
      const notes = yield* NotesService.NotesService;
      const subagentRankings = yield* SubagentRankings;
      const teamBoard = yield* Effect.serviceOption(TeamBoard.TeamBoard);
      // Present when the server layer provides Link (off until the owner's switch is on).
      const remoteLinks = yield* Effect.serviceOption(RemoteLinkService.RemoteLinkService);
      const remoteLinkInvites = yield* Effect.serviceOption(LinkServices.RemoteLinkInvites);
      const needsYou = yield* NeedsYou.make;
      const overviewSummary = yield* Effect.serviceOption(OverviewSummary.OverviewSummary);
      const sharedSkills = yield* SharedSkills.SharedSkills;
      const workflows = yield* WorkflowsService.WorkflowsService;
      const bots = yield* BotService.BotService;
      const casualVoice = yield* CasualVoice.CasualVoice;
      const modelManager = yield* ModelManager.ModelManager;
      const claudeRc = yield* ClaudeRcService.ClaudeRcService;
      const harnessDefaults = yield* HarnessDefaultsService.HarnessDefaultsService;
      const sideChats = yield* SideChatService.SideChatService;
      const analytics = yield* AnalyticsService.AnalyticsService;
      // Client-origin attribution (#7774): every thread/turn the connecting
      // client starts is credited to its surface + app version. Best-effort:
      // attribution must never fail the user's command.
      const originProps = clientAnalyticsProps;
      const recordClientCommandAnalytics = (command: OrchestrationV2Command) => {
        switch (command.type) {
          case "message.dispatch":
            return analytics.record("client.turn.requested", originProps).pipe(Effect.ignore);
          default:
            return Effect.void;
        }
      };
      const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
      const commandOutputHub = yield* CommandOutputHub.CommandOutputHub;
      const providerCredentials = yield* ProviderCredentials.ProviderCredentials;
      const providerSessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const scheduledTasks = yield* ScheduledTasks.ScheduledTaskService;
      const secretRequests = yield* SecretRequests.SecretRequests;
      const mcpServerProblems = yield* McpServerProblems.make;
      const mcpServerCheck = yield* McpServerCheck.make;
      const pullRequests = yield* PullRequestService.PullRequestService;
      const reviewGuides = yield* PullRequestReviewGuideService.PullRequestReviewGuideService;
      const pullRequestSync = yield* PullRequestSyncReactor.PullRequestSyncReactor;
      const computer = yield* ComputerUseService.ComputerUseService;
      const deviceService = yield* DeviceService.DeviceService;
      const deviceHostContext =
        yield* Effect.context<Effect.Services<ReturnType<typeof remoteSshDeviceHosts>>>();
      const orchestrationEngine = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const crypto = yield* Crypto.Crypto;
      const serverCommandId = (tag: string) =>
        crypto.randomUUIDv4().pipe(
          Effect.orDie,
          Effect.map((id) => CommandId.make(`server:${tag}:${id}`)),
        );
      const resolvePullRequestSyncKey = (reference: PullRequestRef) =>
        readPullRequestSyncKey(projectService, reference);
      const usage = yield* UsageService.UsageService;
      const threadUsage = yield* ThreadUsageService.ThreadUsageService;
      const wrapped = yield* WrappedService.WrappedService;
      const agentTokenCost = yield* AgentTokenCost.AgentTokenCost;
      const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;
      const worktreeSetupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const projectCloneTracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const repositoryIdentityResolver =
        yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const agentSessionScanner = yield* AgentSessionScanner.AgentSessionScanner;
      const agentSessionImporter = yield* AgentSessionImporter.AgentSessionImporter;
      const checkpointDiffQuery = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      const keybindings = yield* Keybindings.Keybindings;
      const environmentTheme = yield* EnvironmentTheme.EnvironmentThemeService;
      const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
      const macApps = makeMacApps();
      const remoteOpenTargets = yield* RemoteOpenTargets.RemoteOpenTargets;
      const directEndpoints = yield* DirectEndpoints.DirectEndpoints;
      const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
      const review = yield* ReviewService.ReviewService;
      const vcsProvisioning = yield* VcsProvisioningService.VcsProvisioningService;
      const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const terminalManager = yield* TerminalManager.TerminalManager;
      const prepareTerminalLaunch = yield* makePrepareTerminalLaunch(
        threadManagement.getThreadShell,
        currentSession.scopes,
      );
      const launchTerminal = <Input extends TerminalAttachInput, A, E>(
        input: Input,
        run: (input: Input) => Effect.Effect<A, E>,
      ) =>
        prepareTerminalLaunch(input).pipe(
          Effect.flatMap((launch) =>
            run(launch.input).pipe(
              Effect.provideService(TerminalManager.TerminalCwdRecovery, launch.recover),
            ),
          ),
        );
      const previewManager = yield* PreviewManager.PreviewManager;
      const portDiscovery = yield* PortScanner.PortDiscovery;
      const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
      const modelManifest = yield* ModelManifest.ModelManifest;
      const providerLatestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
      const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
      const acpRegistryCatalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
      const acpRegistryRuntimeCoordinator =
        yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const acpRegistrySessions = yield* AcpRegistrySessions.AcpRegistrySessions;
      const providerMaintenanceRunner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
      const providerAuth = yield* ProviderAuthService.ProviderAuthService;
      const providerInstallation = yield* ProviderInstallation.ProviderInstallation;
      const serverSelfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
      const config = yield* ServerConfig.ServerConfig;
      const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
      const storageCleanup = yield* StorageCleanup.StorageCleanup;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const agentToolPolicy = yield* AgentToolPolicy.AgentToolPolicy;
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
      const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const workspaceScope = yield* WorkspaceScope.WorkspaceScope;
      const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
      // Read once, as the socket route is mounted once: the two must agree until a restart.
      const withSessionCapability = yield* E2eRequire.sessionCapability;
      const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
      const checkSettings = serverSettings.checkForFileChanges ?? Effect.void;
      const reportClientActivity = yield* backgroundPolicy
        .openRpcClient(currentSessionId, (scopes) =>
          Effect.all(
            [
              checkSettings,
              keybindings.loadConfigState.pipe(Effect.ignore),
              vcsStatusBroadcaster.checkVisible(scopes),
            ],
            {
              discard: true,
            },
          ),
        )
        .pipe(Effect.provideService(Scope.Scope, connectionScope ?? (yield* Effect.scope)));
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sourceControlDiscovery = yield* SourceControlDiscovery.SourceControlDiscovery;
      const otlpEndpointCheck = yield* OtlpEndpointCheck.OtlpEndpointCheck;
      const sourceControlRepositories =
        yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const withPullRequestViewer = pullRequests.withRoutingCredential;
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
      const sessions = yield* SessionStore.SessionStore;
      const processDiagnostics = yield* ProcessDiagnostics.ProcessDiagnostics;
      const hostResources = yield* HostResources.HostResources;
      const processResourceMonitor = yield* ProcessResourceMonitor.ProcessResourceMonitor;
      const resourceTelemetry = yield* ResourceTelemetry.ResourceTelemetry;
      const relayClient = yield* RelayClient.RelayClient;
      // A webhook URL can start a run. Keep it out of indirect and
      // read-only sessions, including task edit and run results.
      const canSeeWebhook =
        privateKeyAccess && currentSession.scopes.includes(AuthOrchestrationOperateScope);
      const visibleTaskResult = (result: ScheduledTaskMutationResult) => {
        if (canSeeWebhook) return result;
        const { webhook: _, ...task } = result.task;
        return { task };
      };
      const withVisibleWebhookUrls = (result: ScheduledTaskListResult): ScheduledTaskListResult =>
        canSeeWebhook
          ? result
          : {
              tasks: result.tasks.map(({ webhook: _webhook, ...task }) => task),
            };
      // RpcScopeAuthorization checks each RPC's declared scope before its handler
      // runs. This covers the one RPC whose scope depends on its input.
      const authorizeEffect = <A, E, R>(
        requiredScope: AuthEnvironmentScope,
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E | EnvironmentAuthorizationError, R> =>
        currentSession.scopes.includes(requiredScope)
          ? effect
          : Effect.fail(rpcAuthorizationError(requiredScope));

      const listAcpRegistrySessions = Effect.fn("ws.acpRegistry.listSessions")(function* (
        input: AcpRegistryListSessionsInput,
      ) {
        const project = yield* acpRegistrySessions.project(input.projectId);
        const { instance, manager } = yield* acpRegistrySessions.sessionManager(input.instanceId);
        const listed = yield* manager.listSessions({
          cwd: project.workspaceRoot,
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        });
        const sessions = yield* Effect.forEach(
          listed.sessions,
          (session) => {
            const idInput = {
              driver: instance.driverKind,
              instanceId: input.instanceId,
              sessionId: session.sessionId,
            };
            return acpRegistrySessions.findOwner(idInput).pipe(
              Effect.flatMap((owner) => {
                const threadId = owner ?? AcpRegistrySessions.importedThreadId(idInput);
                return threadManagement.getThreadShell(threadId).pipe(
                  Effect.map((thread) => ({
                    ...session,
                    importedThreadId: thread === null ? null : threadId,
                    ...(thread !== null &&
                    AgentSessionImporter.isNativeHistoryPending({
                      historyOrigin: thread.historyOrigin,
                      hasRun: thread.latestRunId !== null,
                    })
                      ? { nativeHistoryPending: true }
                      : {}),
                  })),
                  Effect.mapError(
                    (cause) =>
                      new AcpRegistryOperationError({
                        reason: "session_import_failed",
                        message: "Could not read which sessions are already here.",
                        cause,
                      }),
                  ),
                );
              }),
            );
          },
          { concurrency: 16 },
        );
        return { ...listed, sessions };
      });

      const deleteAcpRegistrySession = Effect.fn("ws.acpRegistry.deleteSession")(function* (
        input: AcpRegistryDeleteSessionInput,
      ) {
        return yield* acpRegistryRuntimeCoordinator.withSessionMutation(
          Effect.gen(function* () {
            const project = yield* acpRegistrySessions.project(input.projectId);
            const { instance, manager } = yield* acpRegistrySessions.sessionManager(
              input.instanceId,
            );
            const snapshot = yield* instance.snapshot.getSnapshot;
            if (snapshot.nativeSessions?.canDelete !== true) {
              return yield* new AcpRegistryOperationError({
                reason: "session_delete_unsupported",
                message: "This agent cannot delete its sessions.",
              });
            }
            const idInput = {
              driver: instance.driverKind,
              instanceId: input.instanceId,
              sessionId: input.sessionId,
            };
            const threadId =
              (yield* acpRegistrySessions.findOwner(idInput)) ??
              AcpRegistrySessions.importedThreadId(idInput);
            const importedThread = yield* threadManagement.getThreadShell(threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new AcpRegistryOperationError({
                    reason: "session_delete_failed",
                    message: "Could not read which chat this session belongs to.",
                    cause,
                  }),
              ),
            );
            if (importedThread !== null) {
              return yield* new AcpRegistryOperationError({
                reason: "session_delete_failed",
                message: "Delete the imported chat first, then this session.",
              });
            }
            yield* manager.deleteSession({
              cwd: project.workspaceRoot,
              sessionId: input.sessionId,
            });
            return { deleted: true } as const;
          }),
        );
      });

      const listAcpRegistryProviders = Effect.fn("ws.acpRegistry.listProviders")(function* (
        input: AcpRegistryListProvidersInput,
      ) {
        const project = yield* acpRegistrySessions.project(input.projectId);
        const { instance, manager } = yield* acpRegistrySessions.sessionManager(input.instanceId);
        const snapshot = yield* instance.snapshot.getSnapshot;
        if (snapshot.configurableProviders !== true) {
          return yield* new AcpRegistryOperationError({
            reason: "providers_unsupported",
            message: "This agent has no provider settings.",
          });
        }
        return yield* manager.listProviders(project.workspaceRoot);
      });

      const loadAuthAccessSnapshot = () =>
        Effect.all({
          pairingLinks: serverAuth.listPairingLinks(),
          clientSessions: serverAuth.listClientSessions(currentSessionId),
        }).pipe(
          Effect.mapError(
            (error) =>
              new AuthAccessStreamError({
                message: error.message,
              }),
          ),
        );

      const loadServerConfig = (options: { readonly usageLimitsCommand: boolean }) =>
        Effect.gen(function* () {
          yield* checkSettings;
          const keybindingsConfig = yield* keybindings.loadConfigState;
          const currentProviders = yield* providerRegistry.getProviders;
          const providers = options.usageLimitsCommand
            ? withUsageLimitsCommands(currentProviders, yield* usageLimitSources.current)
            : currentProviders;
          const rawSettings = yield* serverSettings.getSettings;
          const settings = ServerSettings.redactServerSettingsForClient(rawSettings);
          const worktreesRoots = managedWorktreesDirectories(
            rawSettings,
            config.worktreesDir,
            yield* Path.Path,
            yield* HostProcess.HomeDirectory,
          );
          const descriptor = RpcAuthorization.descriptorForConnection(
            withSessionCapability(yield* serverEnvironment.getDescriptor),
            privateKeyAccess,
          );
          // Links to other computers run here; the screens also show why invites can't be made.
          const linkCapabilities = LinkServices.remoteLinkCapabilities({
            servicesPresent: Option.isSome(remoteLinks) && Option.isSome(remoteLinkInvites),
            switchedOn: settings.remoteLinks === true,
            invites: Option.isSome(remoteLinkInvites)
              ? yield* remoteLinkInvites.value.status
              : "no-guest-address",
          });
          const largeFiles =
            (directNetwork || Option.isSome(e2eRequestSession)) &&
            descriptor.capabilities.fileAttachments !== undefined;
          const environment = {
            ...descriptor,
            capabilities: {
              ...descriptor.capabilities,
              ...(largeFiles
                ? { fileAttachments: { maxUploadBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES } }
                : {}),
              ...(linkCapabilities.threadLinksRemote === true
                ? { ...linkCapabilities, threadLinksWrite: true }
                : {}),
              ...(Option.isSome(autoModel) && (yield* autoModel.value.available)
                ? { autoModelRouting: true }
                : {}),
            },
          };
          const auth = yield* serverAuth.getDescriptor();
          // Each discovery may spawn a CLI. They are independent, and every
          // client connect waits for all of them before its snapshot.
          const { scratchWorkspaceRoot, editorConfig, openTargets, endpoints } = yield* Effect.all(
            {
              scratchWorkspaceRoot: managedFolders.scratchRoot,
              editorConfig: resolveAvailableEditorsForConfig(
                externalLauncher.resolveAvailableEditors(),
              ).pipe(
                Effect.flatMap((editors) =>
                  resolveEditorConfig(
                    editors,
                    resolveFileManagerRevealKindForConfig(
                      externalLauncher.resolveFileManagerRevealKind(),
                    ),
                  ),
                ),
              ),
              // Same discovery-with-timeout treatment as editors: a slow probe
              // must not stall server.getConfig, so it degrades to no targets.
              openTargets: resolveAvailableEditorsForConfig(remoteOpenTargets.resolveTargets()),
              endpoints: resolveAvailableEditorsForConfig(directEndpoints.resolve()),
            },
            { concurrency: "unbounded" },
          );

          return {
            environment,
            auth,
            cwd: config.cwd,
            keybindingsConfigPath: config.keybindingsConfigPath,
            keybindings: keybindingsConfig.keybindings,
            issues: keybindingsConfig.issues,
            providers,
            ...editorConfig,
            remoteOpenTargets: openTargets,
            directEndpoints: endpoints,
            observability: {
              logsDirectoryPath: config.logsDir,
              localTracingEnabled: true,
              ...(config.otlpTracesUrl !== undefined
                ? { otlpTracesUrl: config.otlpTracesUrl }
                : {}),
              otlpTracesEnabled: config.otlpTracesUrl !== undefined,
              ...(config.otlpMetricsUrl !== undefined
                ? { otlpMetricsUrl: config.otlpMetricsUrl }
                : {}),
              otlpMetricsEnabled: config.otlpMetricsUrl !== undefined,
              ...(config.otlpLogsUrl !== undefined ? { otlpLogsUrl: config.otlpLogsUrl } : {}),
              otlpLogsEnabled: config.otlpLogsUrl !== undefined,
            },
            settings,
            // Private icons never enter a read-only/guest config or a public asset route.
            ...(currentSession.scopes.includes(AuthOrchestrationOperateScope)
              ? { chatTabs: chatTabs.list() }
              : {}),
            ...(currentSession.scopes.includes(AuthSettingsWriteScope)
              ? { composerDraftSync: true }
              : {}),
            shellResumeCompletionMarker: true,
            shellThreadFamilies: true,
            assetUrlBatches: true,
            ...(isOwnerSession(currentSession) &&
            currentSession.scopes.includes(AuthFilesystemReadScope) &&
            currentSession.scopes.includes(AuthOrchestrationOperateScope)
              ? {
                  saveFiles: true,
                  ...(currentSession.scopes.includes(AuthFilesystemWriteScope)
                    ? { projectFileUploads: true, projectFileChanges: true }
                    : {}),
                }
              : {}),
            attachmentReceiptReplay: true,
            shellAppOwnedSubagentOmission: true,
            threadResumeCompletionMarker: true,
            threadSnapshotPagination: true,
            threadFind: true,
            threadFindProgressive: true,
            threadSearchProgressive: true,
            agentToolsSettings: true,
            mcpServerSettings: true,
            modelRankings: true,
            modelRankingsConcurrency: true,
            modelFamilyRankings: true,
            scheduledMessages: true,
            scheduledTaskCatchUp: true,
            scheduledTaskIntervalLimits: true,
            computerUse: true,
            ...Option.match(scratchWorkspaceRoot, {
              onNone: () => ({}),
              onSome: (root) => ({ scratchWorkspaceRoot: root }),
            }),
            newProjectsRoot: managedFolders.namedProjectsRoot,
            worktreesRoots,
          };
        }).pipe(Effect.withSpan("ws.server.loadConfig"));

      const refreshGitStatus = (cwd: string) =>
        vcsStatusBroadcaster
          .refreshStatus(cwd)
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid);
      // Clients show the picked branch until the reply, so the new status has to be out first.
      const showSwitchedRef = (cwd: string) =>
        vcsStatusBroadcaster.publishSwitchedRef(cwd).pipe(Effect.ignoreCause({ log: true }));
      const refreshAfter = <A, E, R>(cwd: string, work: Effect.Effect<A, E, R>) =>
        refreshAfterGitWork(cwd, work).pipe(
          Effect.provideService(VcsStatusBroadcaster.VcsStatusBroadcaster, vcsStatusBroadcaster),
        );

      const getOrchestrationV2ArchivedShellSnapshot = Effect.gen(function* () {
        const { threads, projects, snapshotSequence } = yield* loadShellSnapshotParts({
          sql,
          readThreads: threadManagement.readShellSnapshot({
            location: "archive",
            leaveOutUnreadable: true,
          }),
          listProjects: projectStore.listShells(),
          latestSequence: applicationEvents.latestApplicationSequence,
        });
        const visibleArchivedThreads = threads.archivedThreads.filter(
          (thread) => thread.moveImport === undefined,
        );
        const knownProjectIds = new Set(projects.map((project) => project.id));
        const missingProjectIds = [
          ...new Set(
            visibleArchivedThreads
              .map((thread) => thread.projectId)
              .filter((projectId) => !knownProjectIds.has(projectId)),
          ),
        ];
        const archivedProjects =
          missingProjectIds.length === 0
            ? projects
            : [
                ...projects,
                ...(yield* projectStore.listShells({
                  projectIds: missingProjectIds,
                  includeDeleted: true,
                })),
              ];
        return {
          schemaVersion: threads.schemaVersion,
          snapshotSequence,
          projects: archivedProjects,
          threads: visibleArchivedThreads,
        } as const;
      }).pipe(
        Effect.flatMap((snapshot) =>
          enrichProjectShells(snapshot.projects).pipe(
            Effect.tap(() =>
              ThreadAppearance.scheduleShellPictures(snapshot.threads, snapshot.projects),
            ),
            Effect.map(({ projects }) => ({ ...snapshot, projects })),
          ),
        ),
        Effect.mapError(
          (cause) =>
            new OrchestrationV2GetShellSnapshotError({
              message: "Could not load the archived chats.",
              cause,
            }),
        ),
      );

      // Rows the shell can omit, read with the same snapshot sequence the shell uses.
      const readOmittableShellRows = Effect.fn("ws.orchestrationV2.readOmittableShellRows")(
        function* (
          options:
            | { readonly subagentFamilyOf: ThreadId }
            | { readonly allSubagentThreads: true }
            | { readonly worktreePath: string },
          message: string,
        ) {
          if ("subagentFamilyOf" in options || "allSubagentThreads" in options) {
            return yield* readCachedThreadFamily({
              sql,
              threadManagement,
              applicationEvents,
              options,
              message,
            });
          }
          const { threads, snapshotSequence } = yield* loadShellSnapshotParts({
            sql,
            // A worktree stays in use while an archived thread is on it, so that lookup
            // reads both.
            readThreads: threadManagement.readShellSnapshot({ ...options }),
            listProjects: Effect.succeed([]),
            latestSequence: applicationEvents.latestApplicationSequence,
          }).pipe(
            Effect.mapError(
              (cause) => new OrchestrationV2GetShellSnapshotError({ message, cause }),
            ),
          );
          yield* ThreadAppearance.scheduleShellPictures(threads.threads);
          return { snapshotSequence, threads: [...threads.threads, ...threads.archivedThreads] };
        },
      );

      // The sidebar's last day, at every app start: read just the chats that ran, not all of them.
      const readSubagentRunsSince = Effect.fn("ws.orchestrationV2.readSubagentRunsSince")(
        function* (since: DateTime.Utc) {
          const { threads, snapshotSequence } = yield* loadShellSnapshotParts({
            sql,
            readThreads: threadManagement.readShellSnapshot({
              location: "active",
              leaveOutUnreadable: true,
              allSubagentThreads: true,
              ranSince: DateTime.formatIso(since),
              skipItemCounts: true,
              skipSessionBoxReads: true,
            }),
            listProjects: Effect.succeed([]),
            latestSequence: applicationEvents.latestApplicationSequence,
          });
          return { snapshotSequence, threads: [], runs: subagentRunsSince(threads.threads, since) };
        },
      );

      const subscribeOrchestrationV2ArchivedShell = Effect.fn(
        "ws.orchestrationV2.subscribeArchivedShell",
      )(function* () {
        const snapshot = yield* getOrchestrationV2ArchivedShellSnapshot;
        const live = threadManagement
          .streamStoredEventsFrom({ afterSequence: snapshot.snapshotSequence })
          .pipe(
            Stream.groupedWithin(512, Duration.millis(50)),
            Stream.mapEffect((events) =>
              Effect.forEach(
                coalesceStoredThreadEvents(Array.from(events)),
                (stored) =>
                  threadManagement.getThreadShell(stored.event.threadId).pipe(
                    withoutUnreadable(stored.event.threadId),
                    Effect.map(
                      Option.match({
                        onNone: () => null,
                        onSome: (shell) =>
                          archivedShellStreamItemFromThreadShell({
                            stored,
                            shell: shell?.moveImport === undefined ? shell : null,
                          }),
                      }),
                    ),
                  ),
                { concurrency: 8 },
              ),
            ),
            Stream.flatMap(Stream.fromIterable),
            Stream.filterMap((item) => (item === null ? Result.failVoid : Result.succeed(item))),
            (stream) => bufferLiveStream(stream),
            Stream.mapError(
              (cause) =>
                new OrchestrationV2GetShellSnapshotError({
                  message: "Could not load the archived chats.",
                  cause,
                }),
            ),
          );
        return Stream.concat(rpcInitialItems([{ kind: "snapshot" as const, snapshot }]), live);
      });

      const mutateProject = Effect.fn("ws.projects.mutate")(function* (mutation: ProjectMutation) {
        const result = yield* projectMutationOperation(projectService, mutation);
        if (mutation.type === "project.delete")
          yield* projectCloneTracker.discard(mutation.projectId);
        return result;
      });

      // The owner's own message teaches the level it ran at. Sends without options
      // stop at once, and only a level that differs from the current default reads the chat.
      const rememberSentLevel = (
        send: Parameters<typeof sentEffort>[1],
        run: Parameters<typeof sentEffort>[2],
        chat: Effect.Effect<Parameters<typeof sentInOwnChat>[0], Orchestrator.OrchestratorV2Error>,
      ) =>
        Effect.gen(function* () {
          if (
            !run?.modelSelection.options?.length ||
            !isOwnerSession(currentSession) ||
            !harnessDefaults.rememberEfforts
          )
            return;
          const { instanceId, model } = run.modelSelection;
          const provider = (yield* providerRegistry.getProviders).find(
            (p) => p.enabled && p.instanceId === instanceId,
          );
          const available = provider?.models.find(
            (m) => m.slug === model && !m.isLegacy && !m.unavailableReason,
          );
          if (!provider || !available) return;
          const effort = sentEffort(currentSession, send, run, available, provider.driver);
          if (effort && sentInOwnChat(yield* chat, run.threadId))
            yield* harnessDefaults.rememberEfforts(effort);
        }).pipe(Effect.catchCause(() => Effect.logWarning("Could not save the level of a send.")));

      const unmarkedHandlers = ServerWsRpcGroup.of({
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command) =>
          Effect.annotateCurrentSpan({
            "orchestration_v2.command_id": command.commandId,
            "orchestration_v2.command_type": command.type,
            "orchestration_v2.thread_id":
              command.type === "thread.fork" || command.type === "thread.merge_back"
                ? command.targetThreadId
                : command.type === "delegated_task.request" ||
                    command.type === "delegated_task.wake-policy" ||
                    command.type === "delegated_task.completion-delivery.acknowledge" ||
                    command.type === "delegated_task.completion-delivery.dispose" ||
                    command.type === "thread.created.record"
                  ? command.parentThreadId
                  : command.threadId,
            ...(command.type === "thread.fork" || command.type === "thread.merge_back"
              ? { "orchestration_v2.source_thread_id": command.sourceThreadId }
              : {}),
          }).pipe(
            Effect.andThen(
              startup
                .enqueueCommand(
                  // A retry also restarts the preparation work the launch owns.
                  (command.type === "prepared-run.retry"
                    ? threadLaunch.retryPreparation(command)
                    : ThreadMessageIntake.dispatchCommand(
                        ThreadManagementService.withCreationProvenance(command, {
                          createdBy: "user",
                          creationSource:
                            "creationSource" in command ? command.creationSource : "web",
                        }),
                      ).pipe(
                        Effect.provideService(
                          Orchestrator.CanEnableChatTools,
                          currentSession.scopes.includes(AuthSettingsWriteScope),
                        ),
                      )
                  ).pipe(
                    Effect.provide(intakeContext),
                    Effect.provideService(UserClientCommand, true),
                  ),
                )
                .pipe(
                  Effect.tap(() => recordClientCommandAnalytics(command)),
                  Effect.tap((result) =>
                    command.type === "message.dispatch"
                      ? rememberSentLevel(
                          { ...command, createdBy: "user" as const },
                          result.storedEvents.flatMap(({ event }) =>
                            event.type === "run.created" &&
                            event.payload.userMessageId === command.messageId
                              ? [event.payload]
                              : [],
                          )[0],
                          threadManagement
                            .getThreadRecords(command.threadId, [])
                            .pipe(Effect.map((records) => records.thread)),
                        )
                      : Effect.void,
                  ),
                  Effect.map((result) => ({ sequence: result.sequence })),
                  Effect.mapError((cause) => ThreadMessageIntake.dispatchError(command, cause)),
                ),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.subscribeMonitors]: ({ threadId }) =>
          Option.isSome(monitors) ? monitors.value.stream(threadId) : Stream.make([]),
        [ORCHESTRATION_V2_WS_METHODS.stopMonitor]: ({ threadId, monitorId }) =>
          Option.isSome(monitors)
            ? monitors.value.stop(threadId, monitorId).pipe(Effect.map((stopped) => ({ stopped })))
            : Effect.succeed({ stopped: false }),
        [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: (input) => threadManagement.stopWorkflow(input),
        [ORCHESTRATION_V2_WS_METHODS.backgroundToolCall]: (input) =>
          threadManagement.backgroundToolCall(input),
        [ORCHESTRATION_V2_WS_METHODS.getWorkflowScript]: (input) =>
          readWorkflowScript({ scriptPath: input.scriptPath }),
        [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: (input) =>
          threadManagement.getTurnItem(input).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2GetThreadProjectionError({
                  threadId: input.threadId,
                  message: "Could not load this step.",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.getTurnDiff]: (input) =>
          checkpointDiffQuery
            .getTurnDiff(input, {
              canReadFiles: currentSession.scopes.includes(AuthFilesystemReadScope),
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetTurnDiffError({
                    message: "Could not load the changes.",
                    cause,
                  }),
              ),
            ),
        [ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff]: (input) =>
          checkpointDiffQuery.getFullThreadDiff(input).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationGetFullThreadDiffError({
                  message: "Could not load the changes.",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.searchThread]: (input) =>
          threadManagement
            .searchThread(input)
            .pipe(Effect.mapError((cause) => new OrchestrationV2SearchThreadError({ cause }))),
        [ORCHESTRATION_V2_WS_METHODS.searchThreadStream]: (input) =>
          threadManagement
            .searchThreadStream(input)
            .pipe(Stream.mapError((cause) => new OrchestrationV2SearchThreadError({ cause }))),
        [ORCHESTRATION_V2_WS_METHODS.searchIndexStatus]: () =>
          threadSearch.status.pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationSearchThreadsError({
                  message: "Search is not ready yet. Try again in a moment.",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.rebuildSearchIndex]: () =>
          threadSearch.rebuild.pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationSearchThreadsError({
                  message: "Search is not ready yet. Try again in a moment.",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.searchThreadsStream]: (input) =>
          threadSearch.searchStream(input).pipe(
            Stream.mapError(
              (cause) =>
                new OrchestrationSearchThreadsError({
                  message: "Could not search the chats.",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.searchThreads]: (input) =>
          threadSearch.search(input).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationSearchThreadsError({
                  message: "Could not search the chats.",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot]: (input) =>
          getOrchestrationV2ArchivedShellSnapshot.pipe(
            Effect.flatMap((snapshot) => archiveForClient(snapshot, input.knownThreadsDigest)),
          ),
        [ORCHESTRATION_V2_WS_METHODS.getThreadCatchUp]: (input) => readThreadCatchUp(sql, input),
        [ORCHESTRATION_V2_WS_METHODS.getThreadShell]: (input) =>
          threadManagement.getThreadShell(input.threadId).pipe(
            Effect.tap((shell) =>
              shell
                ? ThreadAppearance.scheduleShellPictures([shell], [], { onDemand: true })
                : Effect.void,
            ),
            Effect.mapError(
              (cause) =>
                new OrchestrationV2GetShellSnapshotError({
                  message: "Could not load the chat.",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: Effect.fnUntraced(
          function* (input) {
            if ("threadId" in input && input.finished === true) {
              const snapshotSequence = yield* applicationEvents.latestApplicationSequence;
              const finishedSubagents = yield* readFinishedSubagents(sql, input.threadId);
              return { snapshotSequence, threads: [], finishedSubagents };
            }
            if (!("threadId" in input) && input.ranSince !== undefined) {
              return yield* readSubagentRunsSince(DateTime.makeUnsafe(input.ranSince));
            }
            const family = yield* readOmittableShellRows(
              "threadId" in input
                ? { subagentFamilyOf: input.threadId }
                : { allSubagentThreads: true },
              SUBAGENTS_NOT_LOADED,
            );
            if ("threadId" in input) {
              if (input.newest !== true) return family;
              const { remoteFinishedIds, deletedFinishedIds } = yield* readFinishedChatIds(
                sql,
                input.threadId,
              );
              return {
                ...family,
                ...newestOfThreadFamily(family.threads, input.threadId),
                ...(remoteFinishedIds.length === 0 ? {} : { remoteFinishedIds }),
                ...(deletedFinishedIds.length === 0 ? {} : { deletedFinishedIds }),
              };
            }
            return input.newestOfProjects === true
              ? { ...family, threads: newestOfProjects(family.threads) }
              : family;
          },
          Effect.mapError((cause) =>
            isShellSnapshotError(cause)
              ? cause
              : new OrchestrationV2GetShellSnapshotError({ message: SUBAGENTS_NOT_LOADED, cause }),
          ),
        ),
        [ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds]: (input) =>
          readOmittableShellRows(
            { worktreePath: input.worktreePath },
            "The chats of this worktree could not be loaded. Try again.",
          ).pipe(
            Effect.map(({ threads }) => ({
              threadIds: threads.map((thread) => thread.id),
              subagentParents: subagentParents(threads),
            })),
            Effect.flatMap((occupants) =>
              input.countLooseCommits === true &&
              occupants.threadIds.length > 0 &&
              currentSession.scopes.includes(AuthFilesystemReadScope)
                ? gitWorkflow.worktreeLosses({ cwd: input.worktreePath }).pipe(
                    Effect.map((losses) => ({ ...occupants, ...losses })),
                    // The chats are the answer; the question then says less.
                    Effect.orElseSucceed(() => occupants),
                  )
                : Effect.succeed(occupants),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: (input) =>
          Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
            Effect.andThen(
              // Pre-pagination clients still call this compatibility endpoint.
              // Keep stale clients from materializing an unbounded transcript.
              threadManagement
                .getThreadSnapshotWindow(input.threadId, {
                  rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
                  forWire: true,
                })
                .pipe(
                  Effect.tap((snapshot) =>
                    ThreadAppearance.scheduleShellPictures([snapshot.projection.thread], [], {
                      onDemand: true,
                    }),
                  ),
                  Effect.map(
                    (snapshot) =>
                      buildBoundedThreadProjection({
                        projection: projectThreadProjectionForWire(snapshot.projection),
                        snapshotSequence: snapshot.snapshotSequence,
                      }).projection,
                  ),
                  Effect.mapError(
                    (cause) =>
                      new OrchestrationV2GetThreadProjectionError({
                        threadId: input.threadId,
                        message: "Could not load the chat.",
                        cause,
                      }),
                  ),
                ),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.subagentTakeoverSources]: (input) =>
          (threadManagement.subagentTakeoverSources?.(input.threadId) ?? Effect.succeed([])).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2TakeOverSubagentsError({
                  threadId: input.threadId,
                  message: "Couldn't list chats with subagents.",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.takeOverSubagents]: (input) =>
          Effect.gen(function* () {
            const adopt = threadManagement.adoptSubagents;
            if (adopt === undefined)
              return yield* new OrchestrationV2TakeOverSubagentsError({
                threadId: input.threadId,
                message: "Taking over subagents isn't available here.",
              });
            const result = yield* adopt({
              commandId: input.commandId,
              threadId: input.threadId,
              fromThreadId: input.fromThreadId,
            }).pipe(
              Effect.mapError(
                (error) =>
                  new OrchestrationV2TakeOverSubagentsError({
                    threadId: input.threadId,
                    message:
                      error._tag === "OrchestratorCommandRejectedError"
                        ? (error.reason ?? "Nothing moved.")
                        : plainDispatchFailure(error, "Couldn't take over the subagents."),
                    cause: error,
                  }),
              ),
            );
            return {
              moved: new Set(
                result.moved.flatMap((task) =>
                  task.childThreadId === null ? [] : [task.childThreadId],
                ),
              ).size,
              skipped: [...new Set(result.skipped.map((entry) => entry.reason))],
            };
          }),
        [ORCHESTRATION_V2_WS_METHODS.startSubagent]: (input) =>
          Effect.annotateCurrentSpan({
            "orchestration_v2.command_id": input.commandId,
            "orchestration_v2.thread_id": input.threadId,
          }).pipe(Effect.andThen(threadLaunch.startUserSubagent(input))),
        [ORCHESTRATION_V2_WS_METHODS.launchThread]: (input) =>
          Effect.annotateCurrentSpan({
            "orchestration_v2.command_id": input.commandId,
            "orchestration_v2.project_id": input.projectId,
          }).pipe(
            Effect.andThen(
              startup
                .enqueueCommand(
                  ThreadMessageIntake.launchThread({
                    commandId: input.commandId,
                    ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
                    ...(input.reuseExistingThread === undefined
                      ? {}
                      : { reuseExistingThread: input.reuseExistingThread }),
                    projectId: input.projectId,
                    title: input.title,
                    ...(input.generateTitle === undefined
                      ? {}
                      : { generateTitle: input.generateTitle }),
                    modelSelection: input.modelSelection,
                    ...(input.autoModel === true &&
                    input.initialMessage !== undefined &&
                    Option.isSome(autoModel)
                      ? {
                          pickModel: autoModel.value.pickForNewChat({
                            projectId: input.projectId,
                            text: input.initialMessage.text,
                            attachments: input.initialMessage.attachments,
                            fallback: input.modelSelection,
                            runtimeMode: input.runtimeMode,
                            interactionMode: input.interactionMode,
                          }),
                        }
                      : {}),
                    runtimeMode: input.runtimeMode,
                    interactionMode: input.interactionMode,
                    workspaceStrategy: input.workspaceStrategy,
                    ...(input.initialMessage === undefined
                      ? {}
                      : {
                          initialMessage: {
                            ...(input.initialMessage.messageId === undefined
                              ? {}
                              : { messageId: input.initialMessage.messageId }),
                            text: input.initialMessage.text,
                            attachments: input.initialMessage.attachments,
                            ...(input.initialMessage.context === undefined
                              ? {}
                              : { context: input.initialMessage.context }),
                          },
                        }),
                    createdBy: "user",
                    creationSource: input.creationSource ?? "web",
                  }).pipe(Effect.provide(intakeContext)),
                )
                .pipe(
                  Effect.tap(() =>
                    analytics
                      .record("client.thread.started", originProps)
                      .pipe(
                        Effect.andThen(
                          input.initialMessage === undefined
                            ? Effect.void
                            : analytics.record("client.turn.requested", originProps),
                        ),
                        Effect.ignore,
                      ),
                  ),
                  Effect.map((result) => ({
                    ...result,
                    projection: projectThreadProjectionForWire(result.projection),
                  })),
                  Effect.catchTags({
                    AttachmentClaimError: (cause) =>
                      new OrchestrationV2ThreadLaunchError({
                        commandId: input.commandId,
                        projectId: input.projectId,
                        notAccepted: true,
                        message: cause.message,
                        cause,
                      }),
                    ThreadLaunchError: (cause) =>
                      new OrchestrationV2ThreadLaunchError({
                        ...(ThreadMessageIntake.launchMessageWasNotAccepted(cause)
                          ? { notAccepted: true as const }
                          : {}),
                        commandId: input.commandId,
                        projectId: input.projectId,
                        message: plainDispatchFailure(
                          cause,
                          "The chat could not be started. Try again.",
                        ),
                        cause,
                      }),
                    ServerRuntimeStartupError: (cause) =>
                      new OrchestrationV2ThreadLaunchError({
                        commandId: input.commandId,
                        projectId: input.projectId,
                        message: plainDispatchFailure(
                          cause,
                          "The chat could not be started. Try again.",
                        ),
                        cause,
                      }),
                    ThreadManagementProviderInstanceDisabledError: (cause) =>
                      new OrchestrationV2ThreadLaunchError({
                        commandId: input.commandId,
                        projectId: input.projectId,
                        notAccepted: true,
                        message: cause.message,
                        cause,
                      }),
                  }),
                ),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.subscribeArchivedShell]: (_input) =>
          Stream.unwrap(subscribeOrchestrationV2ArchivedShell()),
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input) =>
          Stream.unwrap(subscribeOrchestrationV2Shell(input)),
        [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input) =>
          Stream.unwrap(
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
              Effect.andThen(subscribeOrchestrationV2Thread(input)),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput]: (input) =>
          Stream.unwrap(
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
              Effect.as(commandOutputHub.subscribe(input)),
            ),
          ),
        [WS_METHODS.scheduledTasksListRuns]: (input) => scheduledTasks.listRuns(input),
        [WS_METHODS.scheduledTasksPreviewWebhook]: (input) => scheduledTasks.previewWebhook(input),
        [WS_METHODS.scheduledTasksList]: (_input) =>
          scheduledTasks.list().pipe(Effect.map(withVisibleWebhookUrls)),
        [WS_METHODS.scheduledTasksSubscribe]: (_input) =>
          scheduledTasks.subscribeList().pipe(Stream.map(withVisibleWebhookUrls)),
        [WS_METHODS.scheduledTasksUpsert]: (input) =>
          scheduledTasks.upsert(input).pipe(Effect.map(visibleTaskResult)),
        [WS_METHODS.scheduledTasksSetEnabled]: (input) =>
          Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
            Effect.andThen(scheduledTasks.setEnabled(input)),
            Effect.map(visibleTaskResult),
          ),
        [WS_METHODS.scheduledTasksDelete]: (input) =>
          Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
            Effect.andThen(scheduledTasks.delete(input)),
          ),
        [WS_METHODS.scheduledTasksRunNow]: (input) =>
          Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
            Effect.andThen(scheduledTasks.runNow(input)),
            Effect.map(visibleTaskResult),
          ),
        [WS_METHODS.scheduledTasksRotateWebhookToken]: (input) =>
          Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
            Effect.andThen(scheduledTasks.rotateWebhookToken(input)),
            Effect.map(visibleTaskResult),
          ),
        [WS_METHODS.apiKeysManage]: (input) =>
          privateKeyAccess
            ? secretRequests.manageApiKeys(input)
            : Effect.fail(new ApiKeyError({ reason: "owner_required" })),
        [WS_METHODS.e2eDevicesList]: () =>
          listE2eDevices({
            store: Option.getOrUndefined(e2eDeviceStore),
            session: currentSession,
            directOwner: privateKeyAccess,
            devicePublicKey: Option.getOrUndefined(e2eRequestSession)?.devicePublicKey,
          }),
        [WS_METHODS.e2eDevicesRemove]: (input) =>
          removeE2eDevice(input, {
            store: Option.getOrUndefined(e2eDeviceStore),
            session: currentSession,
            directOwner: privateKeyAccess,
            devicePublicKey: Option.getOrUndefined(e2eRequestSession)?.devicePublicKey,
          }),
        ...ownerPhoneRpcHandlers({
          session: currentSession,
          directOwner: privateKeyAccess,
          encrypted: Option.isSome(e2eRequestSession),
          endSessions: endOwnerPhoneSessions,
          scope: takeOverBackgroundScope,
          ...(Option.isSome(e2eDeviceStore) && Option.isSome(e2eRequireSwitch)
            ? {
                encryptedOnly: {
                  available: e2eAvailable,
                  requireState: e2eDeviceStore.value.requireState,
                  canEnable: e2eRequireSwitch.value.canEnable,
                  setRequire: e2eRequireSwitch.value.setRequire,
                  reset: e2eRequireSwitch.value.reset,
                  impact: Effect.gen(function* () {
                    const [activeSessions, activeLinks, currentSettings, taskList, cloudCount] =
                      yield* Effect.all([
                        sessions.listActive().pipe(Effect.orElseSucceed(() => [])),
                        bootstrapCredentials.listActive().pipe(Effect.orElseSucceed(() => [])),
                        serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null)),
                        scheduledTasks.list().pipe(Effect.orElseSucceed(() => ({ tasks: [] }))),
                        Effect.succeed(0),
                      ]);
                    const mcpSessions = activeSessions.filter((s) => s.subject === "mcp-client");
                    const otherSessions = activeSessions.filter((s) => {
                      if (s.subject === E2eRequire.DESKTOP_BOOTSTRAP_SUBJECT) return false;
                      if (s.subject === "mcp-client") return false;
                      if (s.subject.startsWith("guest:")) return false;
                      if (
                        s.subject === "cloud-connect" &&
                        ownerKeyForSession(s.sessionId) !== undefined
                      ) {
                        return false;
                      }
                      return true;
                    }).length;
                    const pairingLinks = activeLinks.filter(
                      (link) =>
                        !link.subject.startsWith("guest:") &&
                        link.subject !== "cloud-connect" &&
                        link.subject !== EnvironmentAuth.INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT,
                    ).length;
                    const liveShares: ReadonlyArray<{ readonly kind?: string }> = [];
                    const guestShareCount = liveShares.filter((s) => s.kind !== "link").length;
                    const guestSessionFallback = activeSessions.filter((s) =>
                      s.subject.startsWith("guest:"),
                    ).length;
                    const guestLinks = Math.max(guestShareCount, guestSessionFallback > 0 ? 1 : 0);
                    const remoteLinks = liveShares.filter((s) => s.kind === "link").length;
                    const unsignedWebhooks = taskList.tasks.filter(
                      (task) =>
                        task.enabled &&
                        task.schedule.type === "webhook" &&
                        task.schedule.signature === null,
                    ).length;
                    const outsideAgents =
                      currentSettings?.outsideAgents === true || mcpSessions.length > 0;
                    return {
                      otherSessions,
                      pairingLinks,
                      guestLinks,
                      remoteLinks,
                      unsignedWebhooks,
                      outsideAgents,
                      cloudSessions: cloudCount,
                    };
                  }),
                },
              }
            : {}),
        }),
        [WS_METHODS.secretsAnswerRequest]: (input) =>
          Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
            Effect.andThen(
              secretRequests.answer(input, privateKeyAccess && privateToolChat(input.threadId)),
            ),
          ),
        [WS_METHODS.scheduledTasksListWebhookDeliveries]: (input) =>
          Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
            Effect.andThen(scheduledTasks.listWebhookDeliveries(input)),
          ),
        [WS_METHODS.scheduledTasksGetWebhookDelivery]: (input) =>
          Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
            Effect.andThen(scheduledTasks.getWebhookDelivery(input)),
          ),
        [WS_METHODS.serverProbe]: (_input) => Effect.succeed({}),
        [WS_METHODS.serverGetConfig]: (_input) => loadServerConfig({ usageLimitsCommand: false }),
        [WS_METHODS.serverGetAgentTools]: () => agentToolPolicy.state,
        [WS_METHODS.serverSearchAcpRegistry]: (input) =>
          acpRegistryCatalog
            .search(input)
            .pipe(Effect.mapError(AcpRegistrySupport.toAcpRegistryOperationError)),
        [WS_METHODS.serverPrepareAcpRegistryAgent]: (input) =>
          Effect.annotateCurrentSpan({ "acp_registry.agent_id": input.agentId }).pipe(
            Effect.andThen(
              acpRegistryCatalog
                .prepare(input)
                .pipe(Effect.mapError(AcpRegistrySupport.toAcpRegistryOperationError)),
            ),
          ),
        [WS_METHODS.serverUninstallAcpRegistryManagedBinary]: (input) =>
          Effect.annotateCurrentSpan({ "acp_registry.agent_id": input.agentId }).pipe(
            Effect.andThen(
              acpRegistryCatalog
                .uninstallManagedBinary(input)
                .pipe(Effect.mapError(AcpRegistrySupport.toAcpRegistryOperationError)),
            ),
          ),
        [WS_METHODS.serverAcceptAcpRegistryUrlAuth]: (input) =>
          Effect.annotateCurrentSpan({ "provider.instance_id": input.instanceId }).pipe(
            Effect.andThen(
              acpRegistryRuntimeCoordinator
                .acceptUrlAuthentication(input)
                .pipe(Effect.map((accepted) => ({ accepted }))),
            ),
          ),
        [WS_METHODS.serverListAcpRegistrySessions]: (input) =>
          Effect.annotateCurrentSpan({
            "provider.instance_id": input.instanceId,
            "project.id": input.projectId,
          }).pipe(Effect.andThen(listAcpRegistrySessions(input))),
        [WS_METHODS.serverImportAcpRegistrySession]: (input) =>
          Effect.annotateCurrentSpan({
            "provider.instance_id": input.instanceId,
            "project.id": input.projectId,
          }).pipe(Effect.andThen(acpRegistrySessions.importSession(input))),
        [WS_METHODS.serverDeleteAcpRegistrySession]: (input) =>
          Effect.annotateCurrentSpan({
            "provider.instance_id": input.instanceId,
            "project.id": input.projectId,
          }).pipe(Effect.andThen(deleteAcpRegistrySession(input))),
        [WS_METHODS.serverListAcpRegistryProviders]: (input) =>
          Effect.annotateCurrentSpan({
            "provider.instance_id": input.instanceId,
            "project.id": input.projectId,
          }).pipe(Effect.andThen(listAcpRegistryProviders(input))),
        [WS_METHODS.serverSetAcpRegistryProvider]: (input) =>
          Effect.annotateCurrentSpan({
            "provider.instance_id": input.instanceId,
            "project.id": input.projectId,
          }).pipe(Effect.andThen(acpRegistrySessions.setProvider(input))),
        [WS_METHODS.serverDisableAcpRegistryProvider]: (input) =>
          Effect.annotateCurrentSpan({
            "provider.instance_id": input.instanceId,
            "project.id": input.projectId,
          }).pipe(Effect.andThen(acpRegistrySessions.disableProvider(input))),
        [WS_METHODS.serverLogoutAcpRegistry]: (input) =>
          Effect.annotateCurrentSpan({ "provider.instance_id": input.instanceId }).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                const { instance, manager } = yield* acpRegistrySessions.sessionManager(
                  input.instanceId,
                );
                const snapshot = yield* instance.snapshot.getSnapshot;
                if (snapshot.auth.canLogout !== true) {
                  return yield* new AcpRegistryOperationError({
                    reason: "logout_unsupported",
                    message: "This agent cannot sign out from here.",
                  });
                }
                if (instance.auth) {
                  yield* providerAuth.logout(input).pipe(
                    Effect.mapError(
                      (cause) =>
                        new AcpRegistryOperationError({
                          reason: "logout_failed",
                          message: "Could not sign out.",
                          cause,
                        }),
                    ),
                  );
                } else {
                  yield* providerSessionManager.closeInstance(input.instanceId).pipe(
                    Effect.mapError(
                      (cause) =>
                        new AcpRegistryOperationError({
                          reason: "logout_failed",
                          message:
                            "Could not stop the agent's running chats, so you are still signed in.",
                          cause,
                        }),
                    ),
                  );
                  yield* manager.logout(config.cwd);
                  yield* (
                    (yield* AgentScope).endLeft?.({ instanceIds: [input.instanceId] }) ??
                      Effect.void
                  );
                }
                yield* providerRegistry.refreshInstance(input.instanceId);
                return { loggedOut: true } as const;
              }),
            ),
          ),
        [WS_METHODS.serverRefreshProviders]: (input) =>
          Effect.gen(function* () {
            if (
              input.catalogOnly &&
              input.refreshModels &&
              input.omitProviders &&
              input.instanceId === undefined &&
              input.cwd === undefined
            ) {
              yield* refreshPickerCatalogs(
                providerRegistry,
                providerInstances,
                modelManifest.forceRefresh,
              );
              return { providers: [] };
            }
            // Only explicit catalog refreshes bypass T3's caches. Workspace
            // discovery and background status checks retain their timers.
            if (input.refreshModels) {
              yield* modelManifest.forceRefresh;
              const instances = yield* providerInstances.listInstances;
              yield* Effect.forEach(
                instances.filter(
                  (instance) =>
                    input.instanceId === undefined || input.instanceId === instance.instanceId,
                ),
                (instance) =>
                  Effect.gen(function* () {
                    yield* instance.invalidateCaches ?? Effect.void;
                    const maintenance = yield* instance.snapshot.resolveMaintenance({
                      fresh: true,
                    });
                    if (maintenance.packageName)
                      yield* providerLatestVersions.invalidate(maintenance.packageName);
                  }),
                { concurrency: "unbounded", discard: true },
              );
            }
            // An untargeted refresh is "re-read everything's status", which
            // includes quota from configured usage-limit sources. Awaited,
            // not forked: the RPC scope closes on return and would
            // interrupt a fork before the hub answered.
            if (input.instanceId === undefined) {
              yield* usageLimitSources.refresh;
            }
            let providers = yield* input.cwd !== undefined && input.instanceId !== undefined
              ? providerRegistry.refreshWorkspaceSnapshot({
                  instanceId: input.instanceId,
                  cwd: input.cwd,
                  fresh: input.fresh === true,
                })
              : input.instanceId !== undefined
                ? providerRegistry.refreshInstance(input.instanceId, {
                    clearOutOfCredit: input.clearOutOfCredit === true,
                  })
                : providerRegistry.refresh(undefined, {
                    freshUsage: input.fresh === true && !input.refreshModels,
                    limitsOnly: input.limitsOnly === true && !input.refreshModels,
                  });
            if (input.refreshModels) {
              const instances = yield* providerInstances.listInstances;
              for (const instance of instances) {
                if (
                  !instance.refreshModels ||
                  (input.instanceId !== undefined && input.instanceId !== instance.instanceId) ||
                  !providers.some(
                    (provider) =>
                      provider.instanceId === instance.instanceId &&
                      provider.enabled &&
                      provider.installed,
                  )
                )
                  continue;
                yield* instance.refreshModels().pipe(
                  Effect.mapError(
                    (error) =>
                      new ProviderSetupError({
                        instanceId: instance.instanceId,
                        operation: "refresh-models",
                        detail: error.detail,
                      }),
                  ),
                );
                providers = yield* providerRegistry.refreshInstance(instance.instanceId);
              }
            }
            return providerRefreshReply(providers, input);
          }),
        [WS_METHODS.mcpAppsCallTool]: (input) => mcpAppRequests.callTool(input),
        [WS_METHODS.harnessDefaultsSubscribe]: () => harnessDefaults.subscribe(),
        [WS_METHODS.harnessDefaultsUpdate]: (input) => harnessDefaults.update(input),
        [WS_METHODS.outsideAgentsSubscribe]: () =>
          stateAfterChanges(outsideAgents.state, outsideAgents.changes),
        [WS_METHODS.outsideAgentsCommand]: (input) => outsideAgents.command(input),
        [WS_METHODS.workflowsSubscribe]: (input) => workflows.subscribe(input),
        [WS_METHODS.workflowsMutate]: (input) => workflows.mutate(input),
        [WS_METHODS.workflowsCompile]: (input) => workflows.compile(input),
        [WS_METHODS.workflowsStart]: (input) => workflows.start(input),
        [WS_METHODS.botsSubscribe]: () => bots.subscribe(),
        [WS_METHODS.botsMutate]: (input) => bots.mutate(input),
        [WS_METHODS.draftsSubscribe]: () => drafts.subscribe(),
        [WS_METHODS.draftsWrite]: (input) =>
          typeof input.target === "string" && input.text !== ""
            ? sql<{ readonly deleted_at: string | null }>`
                SELECT deleted_at FROM orchestration_v2_projection_threads
                WHERE thread_id = ${input.target}
              `.pipe(
                Effect.orElseSucceed(
                  () => [] as ReadonlyArray<{ readonly deleted_at: string | null }>,
                ),
                Effect.flatMap((rows) =>
                  rows[0]?.deleted_at != null ? Effect.succeed(true) : drafts.write(input),
                ),
              )
            : drafts.write(input),
        [WS_METHODS.composerPersonalWords]: ({ preview }) =>
          (preview ? personalWords.preview : personalWords.full).pipe(
            Effect.mapError(() => new DraftSyncError({ message: "Could not read your words." })),
          ),
        [WS_METHODS.notesSubscribe]: () => notes.subscribe(),
        [WS_METHODS.notesMutate]: (input) => notes.mutate(input),
        [WS_METHODS.subagentRankingsSubscribe]: () => subagentRankings.subscribe(),
        // A follow-up's card names its own task; its thumb belongs to the original run.
        [WS_METHODS.subagentRankingsToggleThumb]: (input) =>
          rankedRunTaskIds([input.taskId]).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.mapError(
              (cause) =>
                new SubagentRankingsError({
                  operation: "thumb",
                  message: "Could not read the subagent's run.",
                  cause,
                }),
            ),
            Effect.flatMap((runs) =>
              subagentRankings.toggleThumb(input.taskId, input.thumb, runs.get(input.taskId)),
            ),
          ),
        [WS_METHODS.teamBoardSubscribe]: (input) =>
          Option.isSome(teamBoard) ? teamBoard.value.subscribe(input) : Stream.empty,
        [WS_METHODS.teamBoardPost]: (input) =>
          Option.isSome(teamBoard)
            ? teamBoard.value.postUser(input)
            : Effect.fail(new TeamBoardError({ message: "Team board is unavailable." })),
        [WS_METHODS.overviewNeedsYou]: (input) => needsYou.list(input),
        [WS_METHODS.overviewGetSummary]: (input) =>
          Option.isSome(overviewSummary)
            ? overviewSummary.value.get(input)
            : Effect.succeed({ ...OverviewSummary.emptyOverviewSummary, failed: true }),
        [WS_METHODS.threadLinksCommand]: (input) => eventSink.commandThreadLink(input),
        [WS_METHODS.threadLinksRemote]: (input) =>
          Option.isSome(remoteLinks)
            ? remoteLinks.value.command(input, {
                sessionId: currentSessionId,
                allowEnableRemoteLinks:
                  currentSession.scopes.includes(AuthAccessWriteScope) &&
                  currentSession.scopes.includes(AuthSettingsWriteScope) &&
                  currentSession.subject !== "mcp-client",
              })
            : Effect.fail(RemoteLinkService.unavailable),
        [WS_METHODS.threadLinksEdits]: (input) =>
          Option.isSome(remoteLinks)
            ? remoteLinks.value.edits(input)
            : Effect.fail(RemoteLinkService.unavailable),
        [WS_METHODS.sharedSkillsList]: () => sharedSkills.list,
        [WS_METHODS.sharedSkillsCommand]: (input) => sharedSkills.command(input),
        [WS_METHODS.casualVoice]: (input) => casualVoice.request(input),
        [WS_METHODS.modelManagerRequest]: (input) => modelManager.request(input),
        [WS_METHODS.claudeRcSessions]: () => claudeRc.sessions,
        [WS_METHODS.claudeRcWatch]: ({ sessionId }) => claudeRc.watch(sessionId),
        [WS_METHODS.claudeRcCommand]: (input) =>
          claudeRc.command(
            input,
            ClaudeRcService.claudeRcInputPlatform(
              clientOrigin.surface,
              clientAnalyticsProps.clientOs,
            ),
          ),
        [WS_METHODS.threadAppearanceSet]: (input) =>
          ThreadAppearance.ThreadAppearance.use((service) => service.command(input)),
        [WS_METHODS.chatTabsCommand]: (input) => threadManagement.updateChatTabs(input),
        [WS_METHODS.chatControlsCommand]: (input) => chatControls.command(input),
        [WS_METHODS.chatControlsFirstSubagentVerdict]: (input) =>
          firstSubagentVerdicts.answer(input),
        [WS_METHODS.sideChatOpen]: (input) => sideChats.open(input),
        [WS_METHODS.sideChatSend]: (input) => sideChats.send(input),
        [WS_METHODS.sideChatClose]: (input) => sideChats.close(input),
        [WS_METHODS.sideChatSubscribe]: (input) => {
          const stream = sideChats.subscribe(input);
          return input.acceptTextPatches === true
            ? SideChatService.sideChatTextPatches(stream)
            : stream;
        },
        [WS_METHODS.mcpAppsToolInfo]: (input) => mcpAppRequests.toolInfo(input),
        [WS_METHODS.mcpAppsUpdateModelContext]: (input) => mcpAppRequests.updateModelContext(input),
        [WS_METHODS.mcpAppsReadResource]: (input) => mcpAppRequests.readResource(input),
        [WS_METHODS.providerUploadFeedback]: (input) =>
          Effect.gen(function* () {
            const projection = yield* threadManagement.getThreadRecords(input.threadId, [
              "providerThreads",
            ]);
            const providerThread =
              projection.providerThreads.find(
                (candidate) => candidate.id === projection.thread.activeProviderThreadId,
              ) ?? projection.providerThreads.at(-1);
            const providerSessionId = providerThread?.providerSessionId ?? null;
            if (providerThread === undefined || providerSessionId === null) {
              return yield* Effect.fail(
                new ProviderUploadFeedbackError({
                  threadId: input.threadId,
                  cause: "No provider session has run in this thread yet.",
                }),
              );
            }
            const runtime = Option.getOrNull(yield* providerSessionsV2.get(providerSessionId));
            if (runtime === null) {
              return yield* Effect.fail(
                new ProviderUploadFeedbackError({
                  threadId: input.threadId,
                  cause: "The provider session is no longer running. Send a message first.",
                }),
              );
            }
            if (runtime.uploadFeedback === undefined) {
              return yield* Effect.fail(
                new ProviderUploadFeedbackError({
                  threadId: input.threadId,
                  cause: `Provider '${runtime.driver}' does not support feedback uploads.`,
                }),
              );
            }
            return yield* runtime.uploadFeedback({
              providerThread,
              ...(input.reason === undefined ? {} : { reason: input.reason }),
            });
          }).pipe(
            Effect.mapError((cause) =>
              isProviderUploadFeedbackError(cause)
                ? cause
                : new ProviderUploadFeedbackError({
                    threadId: input.threadId,
                    cause,
                  }),
            ),
          ),
        [WS_METHODS.serverUpdateProvider]: (input) =>
          providerMaintenanceRunner.updateProvider({
            provider: input.provider,
            instanceId: input.instanceId,
            targetVersion: input.targetVersion,
            undoId: input.undoId,
          }),
        [WS_METHODS.providerConsumeResetCredit]: (input) =>
          Effect.gen(function* () {
            if ("sourceId" in input) return yield* usageLimitSources.consumeResetCredit(input);
            const instance = yield* providerInstances.getInstance(input.instanceId);
            // A disabled instance must not spend anything on its account.
            if (instance === undefined || !instance.enabled) {
              return yield* new ProviderSetupError({
                instanceId: input.instanceId,
                operation: "consume-reset-credit",
                detail: instance ? "This provider is disabled." : "Provider instance not found.",
              });
            }
            if (instance.consumeResetCredit === undefined) {
              return yield* new ProviderSetupError({
                instanceId: input.instanceId,
                operation: "consume-reset-credit",
                detail: "This provider does not bank reset credits.",
              });
            }
            const outcome = yield* instance.consumeResetCredit().pipe(
              Effect.mapError(
                (error) =>
                  new ProviderSetupError({
                    instanceId: input.instanceId,
                    operation: "consume-reset-credit",
                    detail: error.detail,
                    cause: error,
                  }),
              ),
            );
            return { outcome };
          }),
        [WS_METHODS.providerAuthStart]: (input) => providerAuth.start(input, currentSessionId),
        [WS_METHODS.providerAuthRespond]: (input) =>
          Effect.annotateCurrentSpan({ instanceId: input.instanceId }).pipe(
            Effect.andThen(providerAuth.respond(input, currentSessionId)),
          ),
        [WS_METHODS.providerAuthComplete]: (input) =>
          providerAuth.complete(input, currentSessionId),
        [WS_METHODS.chatGptReconnectProfile]: (input) => providerAuth.reconnectProfile(input),
        [WS_METHODS.chatGptImportProfile]: (input) => providerAuth.importProfile(input),
        [WS_METHODS.chatGptHandoffSubscribe]: (input) =>
          subscribeChatGptHandoff(input, currentSessionId),
        [WS_METHODS.codexAuthCallbackSubscribe]: (input) => subscribeCodexAuthCallback(input),
        [WS_METHODS.providerAuthCancel]: (input) => providerAuth.cancel(input, currentSessionId),
        [WS_METHODS.providerAuthLogout]: (input) => providerAuth.logout(input),
        [WS_METHODS.providerAuthSubscribe]: (input) =>
          providerAuth.subscribe(input, currentSessionId),
        [WS_METHODS.providerInstallStart]: (input) => providerInstallation.start(input),
        [WS_METHODS.providerInstallCancel]: (input) => providerInstallation.cancel(input),
        [WS_METHODS.providerInstallSubscribe]: (input) => providerInstallation.subscribe(input),
        [WS_METHODS.providerInstallRemove]: (input) => providerInstallation.remove(input),
        [WS_METHODS.serverUpdateServer]: (input) => serverSelfUpdate.update(input),
        [WS_METHODS.serverUpdateServerWithProgress]: (input) =>
          Stream.callback<ServerSelfUpdateProgressEvent, ServerSelfUpdateError>((queue) =>
            serverSelfUpdate
              .update(input, (stage) =>
                Queue.offer(queue, {
                  type: "progress",
                  stage,
                }).pipe(Effect.asVoid),
              )
              .pipe(
                Effect.flatMap((result) =>
                  Queue.offer(queue, {
                    type: "complete",
                    result,
                  }),
                ),
                Effect.catchTags({
                  ServerSelfUpdateError: (error) => Queue.fail(queue, error),
                }),
                Effect.andThen(Queue.end(queue)),
                Effect.forkScoped,
              ),
          ),
        [WS_METHODS.serverCommitDesktopUpdate]: (input) =>
          serverSelfUpdate.commitDesktopUpdate(input.requestId),
        [WS_METHODS.serverUpsertKeybinding]: (rule) =>
          Effect.gen(function* () {
            const keybindingsConfig = yield* keybindings.upsertKeybindingRule(rule);
            return { keybindings: keybindingsConfig, issues: [] };
          }),
        [WS_METHODS.serverRemoveKeybinding]: (rule) =>
          Effect.gen(function* () {
            const keybindingsConfig = yield* keybindings.removeKeybindingRule(rule);
            return { keybindings: keybindingsConfig, issues: [] };
          }),
        [WS_METHODS.serverRunStorageCleanup]: (input) =>
          input.action === undefined ? storageCleanup.runNow : storageCleanup.maintain(input),
        [WS_METHODS.serverGetStorageCleanupReport]: () => storageCleanup.reports,
        [WS_METHODS.serverGetStorageUse]: ({ measure }) =>
          readStorageUse({ measure: measure === true }),
        [WS_METHODS.serverReplaceProviderCredential]: (input) => providerCredentials.replace(input),
        [WS_METHODS.serverGetXPostPreview]: (input) => getXPostPreview(input.url),
        [WS_METHODS.serverGetBenchmarkFeed]: () => getBenchmarkFeed,
        // Older clients can still send these calls. This build never stores their choices
        // or sends a draft to a decision model.
        [WS_METHODS.serverRecordAutoModelFeedback]: () => Effect.void,
        [WS_METHODS.serverDecideAutoModelTask]: () => Effect.succeed(null),
        [WS_METHODS.serverPrepareAutoModel]: () =>
          Option.isSome(autoModel) ? autoModel.value.prepare : Effect.void,
        [WS_METHODS.serverGetAutoModelReport]: ({ since, forPicks }) =>
          Option.isSome(autoModelReport)
            ? autoModelReport.value.since(since, forPicks)
            : Effect.succeed(null),
        [WS_METHODS.toolsAgentMcpServers]: () =>
          AgentMcpServers.AgentMcpServers.use((service) => service.list).pipe(
            Effect.provide(AgentMcpServers.layer),
          ),
        [WS_METHODS.toolsCheckMcpServer]: Effect.fnUntraced(function* ({ name }) {
          const server = (yield* serverSettings.getSettings).mcpServers[name];
          if (server === undefined)
            return yield* new AgentToolsListError({ message: `There is no MCP server ${name}.` });
          return yield* mcpServerCheck({ name, ...server });
        }),
        [WS_METHODS.toolsList]: Effect.fnUntraced(function* (input) {
          const thread =
            input.threadId === undefined
              ? undefined
              : (yield* threadManagement.getThreadRecords(input.threadId, []).pipe(
                  Effect.mapError(
                    (cause) =>
                      new AgentToolsListError({
                        message: `Couldn't read chat ${input.threadId}.`,
                        cause,
                      }),
                  ),
                )).thread;
          const projectId = thread?.projectId ?? input.projectId ?? null;
          // Some providers (Claude) scan skills per folder: the thread's worktree or project root.
          const cwd =
            thread?.worktreePath ??
            (projectId === null
              ? undefined
              : Option.getOrUndefined(
                  Option.map(
                    yield* projectService
                      .getById(projectId)
                      .pipe(Effect.orElseSucceed(() => Option.none())),
                    (project) => project.workspaceRoot,
                  ),
                ));
          if (cwd !== undefined) {
            yield* Effect.forEach(
              (yield* providerRegistry.getProviders).filter((provider) => provider.enabled),
              (provider) =>
                providerRegistry.refreshWorkspaceSnapshot({
                  instanceId: provider.instanceId,
                  cwd,
                }),
              { concurrency: "unbounded", discard: true },
            );
          }
          const settings = yield* serverSettings.getSettings;
          const overrides = thread?.toolOverrides;
          const list = listAgentTools({
            settings,
            projectId,
            overrides,
            providers: yield* providerRegistry.getProviders,
            cwd,
          });
          const problems = yield* mcpServerProblems(
            enabledMcpServers(settings, projectId, overrides),
          );
          return problems.size === 0
            ? list
            : {
                ...list,
                mcpServers: list.mcpServers.map((server) => {
                  const problem = server.enabled ? problems.get(server.name) : undefined;
                  return problem === undefined ? server : { ...server, problem };
                }),
              };
        }),
        [WS_METHODS.serverGetSettings]: (_input) =>
          checkSettings.pipe(
            Effect.andThen(serverSettings.getSettings),
            Effect.map(ServerSettings.redactServerSettingsForClient),
          ),
        [WS_METHODS.serverUpdateSettings]: ({
          patch,
          providerInstanceMutation,
          expectedModelRankings,
        }) =>
          Effect.gen(function* () {
            const currentSettings = yield* serverSettings.getSettings;
            const missingScope = requiredScopesForServerSettingsPatch(patch, currentSettings).find(
              (scope) => !scopesGrant(currentSession.scopes, scope),
            );
            if (missingScope !== undefined) {
              return yield* RpcAuthorization.rpcAuthorizationError(missingScope);
            }
            const deviceHosts = patch.deviceHosts
              ? yield* remoteSshDeviceHosts(patch.deviceHosts).pipe(
                  Effect.provide(deviceHostContext),
                )
              : undefined;
            const nextPatch = { ...patch, ...(deviceHosts ? { deviceHosts } : {}) };
            const settings = yield* providerInstanceMutation === undefined
              ? serverSettings.updateSettings(nextPatch, { expectedModelRankings })
              : serverSettings.updateProviderInstance(providerInstanceMutation, nextPatch, {
                  expectedModelRankings,
                  onRemoved: providerSessionManager.closeInstance,
                });
            return ServerSettings.redactServerSettingsForClient(settings);
          }),
        [WS_METHODS.serverDiscoverSourceControl]: sourceControlDiscovery.scan,
        [WS_METHODS.serverGetTraceDiagnostics]: (_input) =>
          TraceDiagnostics.readTraceDiagnostics({
            traceFilePath: config.serverTracePath,
            maxFiles: config.traceMaxFiles,
          }),
        [WS_METHODS.serverGetProcessDiagnostics]: (_input) => processDiagnostics.read,
        [WS_METHODS.serverGetHostResources]: (_input) => hostResources.read,
        [WS_METHODS.serverGetProcessResourceHistory]: (input) =>
          processResourceMonitor.readHistory(input),
        ...resourceTelemetryHandlers(resourceTelemetry),
        [WS_METHODS.serverGetUsageSummary]: (input) =>
          usage.readSummary(input, { preferCached: true }),
        [WS_METHODS.serverGetUsageContributors]: (input) => usage.readContributors(input),
        [WS_METHODS.serverGetThreadUsage]: (input) => threadUsage.read(input),
        [WS_METHODS.serverGetAgentTokenCost]: (_input) => agentTokenCost.read,
        [WS_METHODS.serverRefreshUsageRates]: (_input) => usage.refreshRates,
        [WS_METHODS.wrappedRead]: (input) => wrapped.read(input),
        [WS_METHODS.serverCheckOtlpEndpoint]: (input) => otlpEndpointCheck.check(input),
        [WS_METHODS.serverSignalProcess]: (input) => processDiagnostics.signal(input),
        [WS_METHODS.serverReportClientActivity]: (input) => reportClientActivity(input),
        [WS_METHODS.serverReportHostPowerState]: (input) =>
          backgroundPolicy.reportHostPowerState(input),
        [WS_METHODS.serverGetBackgroundPolicy]: (_input) => backgroundPolicy.snapshot,
        [WS_METHODS.cloudGetRelayClientStatus]: (_input) => relayClient.resolve,
        [WS_METHODS.cloudInstallRelayClient]: (_input) =>
          Stream.callback<RelayClientInstallProgressEvent, RelayClientInstallFailedError>((queue) =>
            relayClient
              .installWithProgress((event) => Queue.offer(queue, event).pipe(Effect.asVoid))
              .pipe(
                Effect.flatMap((status) =>
                  Queue.offer(queue, {
                    type: "complete",
                    status,
                  }),
                ),
                Effect.catchTags({
                  RelayClientInstallError: (error) =>
                    Queue.fail(
                      queue,
                      new RelayClientInstallFailedError({
                        reason: error.reason,
                        message: error.message,
                      }),
                    ),
                }),
                Effect.andThen(Queue.end(queue)),
                Effect.forkScoped,
              ),
          ),
        [WS_METHODS.pullRequestsList]: (input) => pullRequests.list(input),
        [WS_METHODS.pullRequestsListStats]: (input) => pullRequests.listStats(input),
        [WS_METHODS.pullRequestsRoutingIdentity]: (input) => pullRequests.routingIdentity(input),
        [WS_METHODS.pullRequestsRouting]: (input) => pullRequests.routing(input),
        [WS_METHODS.pullRequestsSummary]: (input) =>
          withPullRequestViewer(input, pullRequests.summary(input)),
        [WS_METHODS.pullRequestsStack]: (input) =>
          withPullRequestViewer(input, pullRequests.stack(input)),
        [WS_METHODS.pullRequestsLinkedThreads]: (input) =>
          resolvePullRequestSyncKey(input).pipe(
            Effect.flatMap((key) =>
              key === null
                ? Effect.succeed({ threads: [] })
                : listLinkedPullRequestThreads(key).pipe(
                    Effect.provideService(SqlClient.SqlClient, sql),
                  ),
            ),
          ),
        [WS_METHODS.pullRequestsDetail]: (input) =>
          withPullRequestViewer(input, pullRequests.detail(input)),
        [WS_METHODS.pullRequestsPreview]: (input) =>
          withPullRequestViewer(input, pullRequests.preview(input)),
        [WS_METHODS.pullRequestsChecks]: (input) =>
          withPullRequestViewer(input, pullRequests.checks(input)),
        [WS_METHODS.pullRequestsActivity]: (input) =>
          withPullRequestViewer(input, pullRequests.activity(input)),
        [WS_METHODS.pullRequestsReviewGuide]: (input) =>
          withPullRequestViewer(input, reviewGuides.get(input)),
        [WS_METHODS.pullRequestsGenerateReviewGuide]: (input) =>
          withPullRequestViewer(input, reviewGuides.generate(input)),
        [WS_METHODS.pullRequestsThreadComments]: (input) =>
          withPullRequestViewer(input, pullRequests.threadComments(input)),
        [WS_METHODS.pullRequestsDiffFileContents]: (input) =>
          withPullRequestViewer(input, pullRequests.diffFileContents(input)),
        [WS_METHODS.pullRequestsFilesViewed]: (input) =>
          withPullRequestViewer(input, pullRequests.filesViewed(input)),
        [WS_METHODS.pullRequestsSetFilesViewed]: (input) =>
          withPullRequestViewer(input, pullRequests.setFilesViewed(input)),
        [WS_METHODS.pullRequestsRunAction]: (input) =>
          withPullRequestViewer(input, pullRequests.runAction(input)).pipe(
            Effect.tap(() =>
              resolvePullRequestSyncKey(input).pipe(
                Effect.flatMap((key) =>
                  key === null ? Effect.void : pullRequestSync.requestSync(key),
                ),
              ),
            ),
          ),
        [WS_METHODS.pullRequestsUpdate]: (input) =>
          withPullRequestViewer(input, pullRequests.update(input)),
        [WS_METHODS.pullRequestsComment]: (input) =>
          withPullRequestViewer(input, pullRequests.comment(input)),
        [WS_METHODS.pullRequestsUpdateComment]: (input) =>
          withPullRequestViewer(input, pullRequests.updateComment(input)),
        [WS_METHODS.pullRequestsSubmitReview]: (input) =>
          withPullRequestViewer(input, pullRequests.submitReview(input)),
        [WS_METHODS.pullRequestsReplyToThread]: (input) =>
          withPullRequestViewer(input, pullRequests.replyToThread(input)),
        [WS_METHODS.pullRequestsSetThreadResolution]: (input) =>
          withPullRequestViewer(input, pullRequests.setThreadResolution(input)),
        [WS_METHODS.pullRequestsSetReaction]: (input) =>
          withPullRequestViewer(input, pullRequests.setReaction(input)),
        [WS_METHODS.pullRequestsReportState]: (input) => pullRequests.reportState(input),
        [WS_METHODS.pullRequestsInvalidate]: (input) =>
          pullRequests.invalidate(input, { notifyReaders: true }).pipe(
            // A reader asking for fresh host state also wants the thread badges it feeds to
            // catch up, including a merged link the sweep would otherwise never revisit.
            Effect.andThen(
              input.reference === undefined || input.filesViewedOnly === true
                ? Effect.void
                : resolvePullRequestSyncKey(input.reference).pipe(
                    Effect.flatMap((key) =>
                      key === null ? Effect.void : pullRequestSync.requestSync(key),
                    ),
                  ),
            ),
          ),
        [WS_METHODS.pullRequestsSubscribeRefreshes]: () => pullRequests.subscribeRefreshes,
        [WS_METHODS.pullRequestsReviewerCandidates]: (input) =>
          withPullRequestViewer(input, pullRequests.reviewerCandidates(input)),
        [WS_METHODS.pullRequestsRequestReviewers]: (input) =>
          withPullRequestViewer(input, pullRequests.requestReviewers(input)),
        [WS_METHODS.pullRequestsLabelCandidates]: (input) =>
          withPullRequestViewer(input, pullRequests.labelCandidates(input)),
        [WS_METHODS.pullRequestsSetLabels]: (input) =>
          withPullRequestViewer(input, pullRequests.setLabels(input)),
        [WS_METHODS.sourceControlLookupRepository]: (input) =>
          sourceControlRepositories.lookupRepository(input),
        [WS_METHODS.sourceControlCloneRepository]: (input) =>
          sourceControlRepositories.cloneRepository(input),
        [WS_METHODS.projectCloneStart]: (input) =>
          projectCloneTracker.start(input, {
            createProject: (project) =>
              projectService
                .create({
                  commandId: CommandId.make(`project-clone-create:${project.projectId}`),
                  projectId: project.projectId,
                  title: project.title,
                  workspaceRoot: project.workspaceRoot,
                  createWorkspaceRootIfMissing: true,
                })
                .pipe(
                  Effect.asVoid,
                  Effect.mapError(
                    (cause) =>
                      new OrchestrationDispatchCommandError({
                        message: "Could not add the cloned project.",
                        cause,
                      }),
                  ),
                ),
            onCloned: (project) =>
              repositoryIdentityResolver.resolve(project.workspaceRoot, { refresh: true }).pipe(
                Effect.andThen(
                  projectService.update({
                    commandId: CommandId.make(`project-clone-done:${project.projectId}`),
                    projectId: project.projectId,
                  }),
                ),
                Effect.andThen(refreshGitStatus(project.workspaceRoot)),
                Effect.ignoreCause({ log: true }),
              ),
          }),
        [WS_METHODS.projectsEnsureScratch]: () =>
          managedFolders.ensureScratchProject.pipe(
            Effect.mapError(
              (cause) => new OrchestrationDispatchCommandError({ message: cause.message, cause }),
            ),
          ),
        [WS_METHODS.projectsCreateNew]: (input) =>
          managedFolders
            .createNamedProject(input)
            .pipe(
              Effect.mapError(
                (cause) => new OrchestrationDispatchCommandError({ message: cause.message, cause }),
              ),
            ),
        [WS_METHODS.projectCloneCancel]: (input) =>
          projectCloneTracker.cancel(input.projectId).pipe(Effect.map((applied) => ({ applied }))),
        [WS_METHODS.projectCloneRetry]: (input) =>
          projectCloneTracker.retry(input.projectId).pipe(Effect.map((applied) => ({ applied }))),
        [WS_METHODS.subscribeProjectClones]: () => projectCloneTracker.stream,
        [WS_METHODS.sourceControlPublishRepository]: (input) =>
          sourceControlRepositories.publishRepository(input).pipe(
            // A new remote can change the cached identity. Only the `cwd` entry
            // refreshes, so after a publish from a linked worktree the project
            // root entry waits for its TTL. A failed push has a new remote too.
            Effect.ensuring(
              repositoryIdentityResolver
                .resolve(input.cwd, { refresh: true })
                .pipe(Effect.andThen(refreshGitStatus(input.cwd)), Effect.ignore),
            ),
          ),
        ...workspaceFileRpcHandlers({
          sessionScopes: currentSession.scopes,
          isOwner: isOwnerSession(currentSession),
          ownerSession: currentSession,
          workspaceScope,
          workspaceEntries,
          workspaceFileSystem,
          projectStore,
          projectCloneTracker,
          threadManagement,
          projectService,
          vcsStatus: vcsStatusBroadcaster,
        }),
        [WS_METHODS.projectsMutate]: (mutation) =>
          startup.enqueueCommand(mutateProject(mutation)).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectMutationError({
                  commandId: mutation.commandId,
                  message: projectMutationFailureMessage(mutation.type, cause),
                  cause,
                }),
            ),
          ),
        [WS_METHODS.shellOpenInEditor]: (input) => externalLauncher.launchEditor(input),
        [WS_METHODS.shellMacAppStatus]: (input) => macApps.status(input.app),
        [WS_METHODS.shellOpenMacApp]: (input) => macApps.open(input.app),
        [WS_METHODS.attachmentsCreateUploadUrl]: (input) => issueAttachmentUploadUrl(input),
        [WS_METHODS.attachmentsDelete]: (input) => deletePendingAttachment(input.attachmentId),
        ...nativeSessionRpcHandlers(agentSessionImporter),
        [WS_METHODS.terminalHandoffStatus]: ({ threadId }) =>
          terminalHandoff.watch(threadId, localTerminalClient),
        [WS_METHODS.terminalHandoffOpen]: ({ threadId }) =>
          terminalHandoff.open(threadId, localTerminalClient),
        [WS_METHODS.terminalHandoffReturn]: ({ threadId }) => terminalHandoff.bringBack(threadId),
        [WS_METHODS.agentSessionsScan]: () => agentSessionScanner.scan,
        [WS_METHODS.agentSessionsImport]: (input) =>
          agentSessionImporter.importRecentAgentThreads(input),
        [WS_METHODS.assetsPersistChatAttachments]: (input) =>
          persistChatAttachments(input).pipe(Effect.map((attachments) => ({ attachments }))),
        [WS_METHODS.subscribeVcsStatus]: (input) => vcsStatusBroadcaster.streamStatus(input),
        [WS_METHODS.subscribeWorktreeSetup]: (input) => worktreeSetupTracker.stream(input.threadId),
        [WS_METHODS.worktreeSetupCancel]: (input) =>
          worktreeSetupTracker
            .cancel(input.threadId)
            .pipe(Effect.map((cancelled) => ({ cancelled }))),
        [WS_METHODS.vcsRefreshStatus]: (input) => vcsStatusBroadcaster.refreshStatus(input.cwd),
        [WS_METHODS.vcsPull]: (input) =>
          refreshAfter(
            input.cwd,
            gitWorkflow.pullCurrentBranch(input.cwd, undefined, {
              joinDiverged: input.joinDiverged,
            }),
          ),
        [WS_METHODS.gitRunStackedAction]: (input) =>
          gitWorkflow.followStackedAction(input, (publish) =>
            refreshAfter(
              input.cwd,
              gitWorkflow
                .runStackedAction(input, {
                  actionId: input.actionId,
                  progressReporter: { publish },
                })
                .pipe(
                  Effect.tap((result) =>
                    input.threadId === undefined
                      ? Effect.void
                      : linkCreatedPullRequest({
                          threadId: input.threadId,
                          result,
                          commandId: serverCommandId("pr-created-link"),
                        }).pipe(
                          Effect.provideService(Orchestrator.OrchestratorV2, orchestrationEngine),
                          Effect.provideService(ProjectService.ProjectService, projectService),
                        ),
                  ),
                  Effect.tap((result) =>
                    refreshPushedPullRequests(input, result).pipe(
                      Effect.provideService(Orchestrator.OrchestratorV2, orchestrationEngine),
                      Effect.provideService(ProjectStore.ProjectStoreV2, projectStore),
                      Effect.provideService(PullRequestService.PullRequestService, pullRequests),
                    ),
                  ),
                ),
            ),
          ),
        [WS_METHODS.gitResolvePullRequest]: (input) => gitWorkflow.resolvePullRequest(input),
        [WS_METHODS.gitPreparePullRequestThread]: (input) =>
          refreshAfter(input.cwd, gitWorkflow.preparePullRequestThread(input)),
        [WS_METHODS.vcsListRefs]: (input) => gitWorkflow.listRefs(input),
        [WS_METHODS.vcsCreateWorktree]: (input) =>
          refreshAfter(input.cwd, gitWorkflow.createWorktree(input)),
        [WS_METHODS.vcsRemoveWorktree]: (input) =>
          refreshAfter(input.cwd, gitWorkflow.removeWorktree(input)),
        [WS_METHODS.vcsCreateRef]: (input) =>
          refreshAfter(
            input.cwd,
            gitWorkflow.createRef(input).pipe(Effect.tap(() => showSwitchedRef(input.cwd))),
          ),
        [WS_METHODS.vcsSwitchRef]: (input) =>
          refreshAfter(
            input.cwd,
            gitWorkflow.switchRef(input).pipe(Effect.tap(() => showSwitchedRef(input.cwd))),
          ),
        [WS_METHODS.vcsUndoCommit]: (input) =>
          refreshAfter(input.cwd, gitWorkflow.undoCommit(input)),
        [WS_METHODS.vcsInit]: (input) =>
          vcsProvisioning.initRepository(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
        [WS_METHODS.reviewGetDiffPreview]: (input) => review.getDiffPreview(input),
        [WS_METHODS.reviewGetDiffFileContents]: (input) => review.getDiffFileContents(input),
        [WS_METHODS.terminalOpen]: (input) => launchTerminal(input, terminalManager.open),
        [WS_METHODS.terminalAttach]: (input) =>
          terminalFeed({
            threadId: input.threadId,
            terminalId: input.terminalId,
            attach: (listener) =>
              launchTerminal(input, (prepared) => terminalManager.attachStream(prepared, listener)),
            current: (read) => terminalManager.current(input, read),
          }),
        [WS_METHODS.terminalWrite]: (input) => terminalManager.write(input),
        [WS_METHODS.terminalResize]: (input) => terminalManager.resize(input),
        [WS_METHODS.terminalClear]: (input) => terminalManager.clear(input),
        [WS_METHODS.terminalRestart]: (input) => launchTerminal(input, terminalManager.restart),
        [WS_METHODS.terminalClose]: (input) => terminalManager.close(input),
        [WS_METHODS.terminalObserve]: (input) =>
          terminalFeed({
            threadId: input.threadId,
            terminalId: input.terminalId,
            attach: (listener) => terminalManager.observeStream(input, listener),
            current: (read) => terminalManager.current(input, read),
          }),
        [WS_METHODS.subscribeTerminalEvents]: (_input) =>
          Stream.callback<TerminalEvent>((queue) =>
            Effect.acquireRelease(
              terminalManager.subscribe((event) => Queue.offer(queue, event)),
              (unsubscribe) => Effect.sync(unsubscribe),
            ),
          ),
        [WS_METHODS.subscribeTerminalMetadata]: (_input) =>
          Stream.callback<TerminalMetadataStreamEvent>((queue) =>
            Effect.acquireRelease(
              terminalManager.subscribeMetadata((event) => Queue.offer(queue, event)),
              (unsubscribe) => Effect.sync(unsubscribe),
            ),
          ),
        [WS_METHODS.previewOpen]: (input) => previewManager.open(input),
        [WS_METHODS.previewNavigate]: (input) => previewManager.navigate(input),
        [WS_METHODS.previewResize]: (input) => previewManager.resize(input),
        [WS_METHODS.previewAdjust]: (input) => previewManager.adjust(input),
        [WS_METHODS.previewRefresh]: (input) => previewManager.refresh(input),
        [WS_METHODS.previewClose]: (input) => previewManager.close(input),
        [WS_METHODS.previewList]: (input) => previewManager.list(input),
        [WS_METHODS.previewClearProfile]: (input) => serverBrowser.clearProfile(input.profileId),
        [WS_METHODS.previewReportProfiles]: (input) => serverBrowser.reportProfiles(input),
        [WS_METHODS.previewReportStatus]: (input) => previewManager.reportStatus(input),
        [WS_METHODS.subscribePreviewEvents]: (_input) => previewManager.events,
        [WS_METHODS.computerStatus]: () => computer.status(),
        [WS_METHODS.computerStop]: () => computer.stop(),
        [WS_METHODS.computerResume]: () => computer.resume(),
        [WS_METHODS.computerSetup]: () => computer.setup(),
        [WS_METHODS.subscribeComputerUse]: () => computer.subscribeState(),
        [WS_METHODS.deviceConfigure]: (input) => deviceService.configure(input),
        [WS_METHODS.deviceTestHost]: (input) => deviceService.testHost(input),
        [WS_METHODS.deviceList]: (input) =>
          input.inspectOnly && !input.updateTool
            ? deviceService.inspect
            : authorizeEffect(
                requiredScopeForDeviceList(input),
                input.updateTool
                  ? deviceService.updateTool(input.updateTool)
                  : input.retryHostId
                    ? deviceService.retryHost(input.retryHostId)
                    : deviceService.list,
              ),
        [WS_METHODS.deviceOpen]: (input) => deviceService.open(input),
        [WS_METHODS.deviceClose]: (input) => deviceService.close(input),
        [WS_METHODS.deviceShutdown]: (input) => deviceService.shutdown(input),
        [WS_METHODS.deviceDetail]: (input) => deviceService.detail(input),
        [WS_METHODS.deviceAction]: (input) => deviceService.action(input),
        [WS_METHODS.subscribeDeviceState]: (_input) => DeviceService.stateStream(deviceService),
        [WS_METHODS.subscribeDiscoveredLocalServers]: (input) =>
          Stream.callback<DiscoveredLocalServerList>((queue) =>
            Effect.gen(function* () {
              const configuredUrls = input.configuredUrls ?? [];
              yield* portDiscovery.retain;
              const initial = yield* portDiscovery.scan(configuredUrls);
              const initialScannedAt = DateTime.formatIso(yield* DateTime.now);
              yield* Queue.offer(queue, {
                servers: initial,
                scannedAt: initialScannedAt,
                configuredUrlProbing: true,
              });
              yield* portDiscovery.subscribe(
                { configuredUrls, initialSnapshot: initial },
                (servers) =>
                  Effect.gen(function* () {
                    const scannedAt = DateTime.formatIso(yield* DateTime.now);
                    yield* Queue.offer(queue, {
                      servers,
                      scannedAt,
                      configuredUrlProbing: true,
                    });
                  }),
              );
            }),
          ),
        [WS_METHODS.subscribeServerConfig]: (input) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const usageLimitsCommand = input.usageLimitsCommand === true;
              // Buffer changes through discovery and the initial snapshot's RPC ACK wait.
              const keybindingsChanges = yield* keybindings.subscribeChanges;
              const settingsChanges = yield* serverSettings.subscribeChanges;
              const config = yield* loadServerConfig({ usageLimitsCommand });
              const keybindingsUpdates = keybindingsChanges.pipe(
                Stream.map((event) => ({
                  version: 1 as const,
                  type: "keybindingsUpdated" as const,
                  payload: {
                    keybindings: event.keybindings,
                    issues: event.issues,
                  },
                })),
              );
              const providerStatuses = Stream.zipLatestWith(
                // The registry stream carries changes only. Seed it with the current
                // providers so a source refresh that lands before any provider change
                // still pairs up and reaches the client.
                Stream.concat(
                  Stream.fromEffect(providerRegistry.getProviders),
                  providerRegistry.streamChanges,
                ),
                usageLimitSources.streamChanges.pipe(
                  // Quota updates already have their own stream. Republish the model
                  // catalog only when the set of providers offered the command changes.
                  Stream.changesWith(
                    usageLimitsCommand ? sameUsageLimitCommandCoverage : () => true,
                  ),
                ),
                (providers, sources) =>
                  usageLimitsCommand ? withUsageLimitsCommands(providers, sources) : providers,
              ).pipe(
                // Both sides replay their current value, so the first pairing normally
                // repeats the snapshot the client already holds. Compare against that
                // snapshot rather than dropping blindly: a refresh that landed between
                // the snapshot and the subscription still goes out.
                (updates) => Stream.concat(rpcInitialItems([config.providers]), updates),
                Stream.changesWith(
                  (previous, next) => JSON.stringify(previous) === JSON.stringify(next),
                ),
                Stream.drop(1),
                Stream.map((providers) => ({
                  version: 1 as const,
                  type: "providerStatuses" as const,
                  payload: { providers },
                })),
                Stream.debounce(Duration.millis(PROVIDER_STATUS_DEBOUNCE_MS)),
              );
              // The only source of published themes: the stream emits the
              // current set before any change, so the snapshot carrying it too
              // would just send every client the same array twice per connect.
              // Gated on the subscriber's capability flag because an
              // already-shipped client decodes this stream against the old
              // event union and its whole config subscription dies on an
              // unknown member.
              const environmentThemeUpdates =
                input.environmentThemes === true
                  ? environmentTheme.streamChanges.pipe(
                      Stream.map((themes) => ({
                        version: 1 as const,
                        type: "environmentThemesUpdated" as const,
                        payload: { themes },
                      })),
                    )
                  : Stream.empty;
              const usageLimitSourceUpdates =
                input.usageLimitSources === true
                  ? usageLimitSources.streamChanges.pipe(
                      Stream.map((sources) => ({
                        version: 1 as const,
                        type: "usageLimitSourcesUpdated" as const,
                        payload: { sources },
                      })),
                    )
                  : Stream.empty;
              const settingsUpdates = serverSettingsConfigUpdates(settingsChanges);

              const chatTabUpdates =
                input.chatTabs === true &&
                currentSession.scopes.includes(AuthOrchestrationOperateScope)
                  ? Stream.callback<void>((queue) =>
                      Effect.acquireRelease(
                        Effect.sync(() => {
                          const unsubscribe = chatTabs.subscribe(() =>
                            Queue.offerUnsafe(queue, undefined),
                          );
                          Queue.offerUnsafe(queue, undefined);
                          return unsubscribe;
                        }),
                        (unsubscribe) => Effect.sync(unsubscribe),
                      ),
                    ).pipe(
                      Stream.map(() => ({
                        version: 1 as const,
                        type: "chatTabsUpdated" as const,
                        payload: { tabs: chatTabs.list() },
                      })),
                    )
                  : Stream.empty;
              // Invite availability changes rarely (guest address setup, encryption require):
              // a fresh snapshot carries it.
              // So does the owner's switch: the capability comes and goes with it.
              const remoteLinkInviteUpdates = Option.isSome(remoteLinkInvites)
                ? Stream.concat(
                    Stream.make(
                      `${config.environment.capabilities.threadLinksRemote === true}:${config.environment.capabilities.threadLinksRemoteInvites}`,
                    ),
                    stateAfterChanges(
                      Effect.all([
                        serverSettings.getSettings.pipe(
                          Effect.map((value) => value.remoteLinks === true),
                          Effect.orElseSucceed(() => false),
                        ),
                        remoteLinkInvites.value.status,
                      ]),
                      Stream.merge(
                        remoteLinkInvites.value.changes,
                        serverSettings.streamChanges.pipe(
                          Stream.map((value) => value.remoteLinks === true),
                          Stream.changes,
                        ),
                      ),
                    ).pipe(Stream.map(([on, status]) => `${on}:${on ? status : undefined}`)),
                  ).pipe(
                    Stream.changes,
                    Stream.drop(1),
                    Stream.debounce(Duration.millis(100)),
                    Stream.mapEffect(() => loadServerConfig({ usageLimitsCommand })),
                    Stream.map((next) => ({
                      version: 1 as const,
                      type: "snapshot" as const,
                      config: next,
                    })),
                  )
                : Stream.empty;
              const liveUpdates = Stream.merge(
                Stream.merge(
                  Stream.merge(keybindingsUpdates, remoteLinkInviteUpdates),
                  chatTabUpdates,
                ),
                Stream.merge(
                  providerStatuses,
                  Stream.merge(
                    settingsUpdates,
                    Stream.merge(environmentThemeUpdates, usageLimitSourceUpdates),
                  ),
                ),
              );

              return serverConfigTransport(
                Stream.concat(
                  rpcInitialItems([{ version: 1 as const, type: "snapshot" as const, config }]),
                  withLateEditorConfig(config, liveUpdates, externalLauncher),
                ),
                input,
              );
            }),
          ),
        [WS_METHODS.subscribeServerLifecycle]: (_input) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const liveBuffer = yield* Queue.unbounded<ServerLifecycleStreamEvent>();
              yield* Effect.forkScoped(
                lifecycleEvents.stream.pipe(
                  Stream.runForEach((event) => Queue.offer(liveBuffer, event)),
                ),
                { startImmediately: true },
              );
              const snapshot = yield* lifecycleEvents.snapshot;
              const snapshotEvents = Array.from(snapshot.events).toSorted(
                (left, right) => left.sequence - right.sequence,
              );
              const liveEvents = Stream.fromQueue(liveBuffer).pipe(
                Stream.filter((event) => event.sequence > snapshot.sequence),
              );
              return Stream.concat(rpcInitialItems(snapshotEvents), liveEvents);
            }),
          ),
        [WS_METHODS.subscribeAuthAccess]: (_input) =>
          authAccessEvents(
            loadAuthAccessSnapshot(),
            [bootstrapCredentials.streamChanges, sessions.streamChanges],
            currentSessionId,
          ),
        [WS_METHODS.subscribeBackgroundPolicy]: (_input) =>
          Stream.unwrap(
            Effect.map(backgroundPolicy.subscribe, ({ latest, changes }) =>
              Stream.concat(Stream.make(latest), changes),
            ),
          ),
        // No client reads busy chats since 12-19. Builds from before still subscribe: they
        // see an idle Mac, and the server no longer samples `ps` for them.
        [WS_METHODS.subscribeBusyChats]: (_input) =>
          Stream.concat(Stream.make({ busy: false, chats: [] }), Stream.never),
      });
      const rememberChoice = (
        input: OrchestrationV2Command | OrchestrationV2ThreadLaunchInput,
        threadId?: ThreadId,
      ) =>
        Effect.gen(function* () {
          if (
            !("modelPick" in input) ||
            !input.modelPick ||
            !isOwnerSession(currentSession) ||
            !currentSession.scopes.includes(AuthSettingsWriteScope)
          )
            return;
          const id = threadId ?? input.threadId;
          if (!id) return;
          const selected = selectedByOwner(input, yield* threadManagement.getThreadShell(id));
          if (!selected) return;
          const { instanceId, model } = selected.selection;
          const provider = (yield* providerRegistry.getProviders).find(
            (p) => p.enabled && p.instanceId === instanceId,
          );
          const available = provider?.models.find(
            (m) => m.slug === model && !m.isLegacy && !m.unavailableReason,
          );
          if (!available) return;
          const effort = personalEffort(selected, available);
          if (effort && harnessDefaults.rememberEfforts)
            yield* harnessDefaults.rememberEfforts(effort);
          // A new chat of his own teaches the model router about new models.
          const startedChat =
            threadId !== undefined || ("type" in input && input.type === "thread.create");
          if (startedChat && Option.isSome(modelRouting) && modelRouting.value.observeChatStarted)
            yield* modelRouting.value
              .observeChatStarted({ threadId: id, model })
              .pipe(Effect.ignoreCause);
        }).pipe(
          Effect.catchCause(() => Effect.logWarning("Could not save the personal picker choice.")),
        );
      const dispatchUnmarked = unmarkedHandlers[ORCHESTRATION_V2_WS_METHODS.dispatchCommand];
      const launchUnmarked = unmarkedHandlers[ORCHESTRATION_V2_WS_METHODS.launchThread];
      const withOutgrown = (command: OrchestrationV2Command) =>
        withOutgrownCheck(dispatchUnmarked(command), {
          session: currentSession,
          command,
          auto: Option.getOrUndefined(autoModel),
          getThread: (threadId) =>
            threadManagement
              .getThreadRecords(threadId, [])
              .pipe(Effect.map(({ thread }) => thread)),
          dispatch: threadManagement.dispatch,
        });
      const handlers: typeof unmarkedHandlers = {
        ...unmarkedHandlers,
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command) =>
          withOwnerRoutingSignals(withOutgrown(command), {
            session: currentSession,
            command,
            getThreadShell: threadManagement.getThreadShell,
            getProviders: providerRegistry.getProviders,
            getRunStart: (threadId, runId) =>
              threadManagement
                .getThreadRecords(threadId, ["messages"], {
                  messageRoles: ["user"],
                  messageRunIds: [runId],
                })
                .pipe(
                  Effect.map(({ thread, messages }) => ({
                    autoModel: thread.autoModel,
                    messages,
                  })),
                ),
            hook: Option.getOrUndefined(modelRouting),
          }).pipe(Effect.tap(() => rememberChoice(command))),
        [ORCHESTRATION_V2_WS_METHODS.launchThread]: (input) =>
          Effect.tap(launchUnmarked(input), (result) =>
            // Auto chose this chat's model and level, so neither is a choice to learn from.
            result.resumed || input.autoModel === true
              ? Effect.void
              : rememberChoice(input, result.threadId).pipe(
                  Effect.andThen(
                    rememberSentLevel(
                      input,
                      result.projection.runs.find(
                        (run) => run.userMessageId === input.initialMessage?.messageId,
                      ),
                      Effect.succeed(result.projection.thread),
                    ),
                  ),
                ),
          ),
      };
      // Build the handlers once; infer the requirements for each group separately.
      return Layer.mergeAll(
        ServerOperationsRpcGroup.toLayer(handlers),
        ServerWorkspaceRpcGroup.toLayer(handlers),
        ServerSessionRpcGroup.toLayer(handlers),
      );
    }),
  );

// A defect in a handler's effect fails only its own request. RpcServer's default
// sends a socket-level Defect frame instead, and the client ends every pending
// request on the socket with it. DefectReporter logs these defects.
export const WS_RPC_SERVER_OPTIONS = {
  disableTracing: true,
  disableFatalDefects: true,
} as const;

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const serverScope = yield* Effect.scope;
    const previewAutomationBroker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const serverBrowser = yield* ServerBrowser.ServerBrowser;
    const serverSelfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
    const maintenance = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
    yield* ProviderMaintenanceRunner.startAutoUpdates(maintenance);
    const pullRequests = yield* PullRequestService.PullRequestService;
    const reviewGuides = yield* PullRequestReviewGuideService.PullRequestReviewGuideService;
    const sql = yield* SqlClient.SqlClient;
    const threadUsage = yield* ThreadUsageService.ThreadUsageService;
    const agentTokenCost = yield* AgentTokenCost.AgentTokenCost;
    return registerRoute(
      "rpcWebSocket",
      "GET",
      "/ws",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const requestUrl = HttpServerRequest.toURL(request);
        if (Option.isNone(requestUrl) || !hasCompatibleOrchestrationProtocol(requestUrl.value)) {
          return HttpServerResponse.jsonUnsafe(
            {
              code: "orchestration_protocol_incompatible",
              message:
                "This device has another SSHCode version than the computer. Update SSHCode here.",
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            },
            { status: 426 },
          );
        }
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const analytics = yield* AnalyticsService.AnalyticsService;
        const session = yield* serverAuth.authenticateWebSocketUpgrade(request, "rpc").pipe(
          Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
            failEnvironmentAuthInvalid(
              EnvironmentAuth.serverAuthCredentialReason(error),
              EnvironmentAuth.serverAuthDpopFailureReason(error),
            ),
          ),
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("internal_error", error),
          ),
        );
        // Desktop bootstrap sessions connect to their own backend, so compression only costs CPU.
        if (session.subject === "desktop-bootstrap") {
          delete NodeHttpServerRequest.toIncomingMessage(request).headers[
            "sec-websocket-extensions"
          ];
        }
        const clientOrigin = readClientConnectionOrigin(request);
        const clientAnalyticsProps = readClientAnalyticsProps(request);
        yield* sessions.recordClientConnection(session.sessionId, clientOrigin);
        yield* analytics.record("client.connected", clientAnalyticsProps);
        noteOwnerPhone(session);
        const directOwner = canManageApiKeys(session, httpRequestProvenance(request));
        const rpcWebSocketHttpEffect = yield* Effect.gen(function* () {
          const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
          yield* RpcServer.make(AllWsRpcGroup, WS_RPC_SERVER_OPTIONS).pipe(
            Effect.provide(
              Layer.mergeAll(
                layerModelRoutingExtensionRpc(session),
                RpcAuthorization.layer(session.scopes, directOwner),
                rpcInstrumentationLayer,
              ),
            ),
            OwnerSession.withAuthenticatedSession(session, "plaintext"),
            Effect.provideService(RpcServer.Protocol, withOutputWindow(protocol)),
            Effect.forkScoped,
          );
          // @effect-diagnostics-next-line returnEffectInGen:off
          return httpEffect.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              withChunkedMessages(request, requestUrl.value),
            ),
          );
        }).pipe(
          Effect.provide(
            layerWsRpc(
              session,
              clientOrigin,
              clientAnalyticsProps,
              previewAutomationBroker,
              serverBrowser,
              TerminalHandoffService.isLocalTerminalClient({
                provenance: httpRequestProvenance(request),
                surface: clientOrigin.surface,
                connectionMethod: clientAnalyticsProps.connectionMethod,
                subject: session.subject,
              }),
              directOwner,
              serverScope,
              isDirectNetworkRequest(request),
              yield* Effect.scope,
            ).pipe(
              Layer.provide(Layer.succeed(ThreadUsageService.ThreadUsageService, threadUsage)),
              Layer.provide(Layer.succeed(AgentTokenCost.AgentTokenCost, agentTokenCost)),
              Layer.provideMerge(
                ownerRpcSerializationLayerFor(
                  requestUrl.value,
                  request.headers["sec-websocket-extensions"],
                ),
              ),
              // Request fibers run in the handlers' context, so this reporter sees
              // their defects, not the rest of the server's.
              Layer.provide(DefectReporter.layer),
              Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
              Layer.provide(AgentSessionScanner.layer),
              Layer.provide(AcpRegistrySessions.layer),
              Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
              Layer.provide(
                Layer.succeed(ProviderMaintenanceRunner.ProviderMaintenanceRunner, maintenance),
              ),
              Layer.provide(Layer.succeed(ServerSelfUpdate.ServerSelfUpdate, serverSelfUpdate)),
              // One server-lifetime service means clients share the same PR caches, and a WS
              // mutation invalidates the HTTP diff cache that every client reads from.
              Layer.provide(Layer.succeed(PullRequestService.PullRequestService, pullRequests)),
              Layer.provide(OtlpEndpointCheck.layer),
              // Shared like the pull request service, so concurrent generations single-flight.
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
        return yield* Effect.acquireUseRelease(
          sessions.markConnected(session.sessionId),
          () =>
            Effect.raceFirst(
              rpcWebSocketHttpEffect,
              SessionInvalidation.awaitFor(session).pipe(
                Effect.as(HttpServerResponse.empty()),
                Effect.catchTags({
                  SessionCredentialVerificationError: (error) =>
                    failEnvironmentInternal("internal_error", error),
                }),
              ),
            ),
          () => sessions.markDisconnected(session.sessionId),
        );
      }).pipe(
        Effect.catchTags({
          EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
          EnvironmentInternalError: HttpServerRespondable.toResponse,
        }),
      ),
    );
  }),
);
