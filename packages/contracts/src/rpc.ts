import { ThreadAppearanceCommand, ThreadAppearanceError } from "./threadAppearance.ts";
import {
  AutoModelAdvice,
  AutoModelDecisionInput,
  AutoModelFeedback,
  AutoModelReport,
} from "./autoModel.ts";
import { XPostPreview, XPostUnreachableError } from "./xPostPreview.ts";
import { BenchmarkFeed } from "./benchmarkFeed.ts";
import {
  ReplaceProviderCredentialInput,
  ReplaceProviderCredentialResult,
  ProviderCredentialReplaceError,
} from "./providerCredential.ts";
import { ModelRankings, ModelRankingsSaveError } from "./modelRankings.ts";
import { ComputerUseError, ComputerUseStatus } from "./computerUse.ts";
import { AgentToolsState } from "./agentTools.ts";
import {
  TeamBoardError,
  TeamBoardPostInput,
  TeamBoardSnapshot,
  TeamBoardSubscribeInput,
} from "./teamBoard.ts";
import { OutsideAgentsCommand, OutsideAgentsError, OutsideAgentsState } from "./outsideAgents.ts";
import { CasualVoiceRequest, CasualVoiceReply, CasualVoiceError } from "./casualVoice.ts";
import { ModelManagerError, ModelManagerReply, ModelManagerRequest } from "./modelManager.ts";
import {
  ClaudeRcSelection,
  ClaudeRcSessions,
  ClaudeRcEvent,
  ClaudeRcCommand,
  ClaudeRcError,
} from "./claudeRc.ts";
import { ApiKeyMetadata, ApiKeyManageInput, ApiKeyError } from "./apiKey.ts";
import {
  ThreadLinkCommand,
  ThreadLinkError,
  ThreadLinkEditsCommand,
  ThreadLinkEditsResult,
  ThreadRemoteLinkCommand,
  ThreadRemoteLinkResult,
} from "./threadLinks.ts";
import { ChatTabsCommand, ChatTabsError } from "./chatTabs.ts";
import {
  ChatControlsCommand,
  ChatControlsError,
  FirstSubagentVerdictInput,
} from "./chatControls.ts";
import { MonitorError, MonitorInfo, MonitorStopResult } from "./monitor.ts";
import {
  OrchestrationV2SearchThreadError,
  OrchestrationV2SearchThreadInput,
  OrchestrationV2SearchThreadResult,
} from "./orchestrationV2.ts";
import { OrchestrationDispatchCommandError } from "./orchestrationDispatch.ts";
import {
  AgentMcpServers,
  McpServerCheck,
  McpServerCheckInput,
  AgentToolsList,
  AgentToolsListError,
  AgentToolsListInput,
} from "./mcpServers.ts";
import {
  McpAppCallToolInput,
  McpAppCallToolResult,
  McpAppReadResourceInput,
  McpAppReadResourceResult,
  McpAppRequestError,
  McpAppToolInfo,
  McpAppToolInfoInput,
  McpAppUpdateModelContextInput,
} from "./mcpApps.ts";
import {
  ChatGptReconnectProfileInput,
  ChatGptReconnectProfile,
  ChatGptImportProfileInput,
  ChatGptHandoffInput,
  ChatGptHandoffState,
} from "./providerSetup.ts";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  CodexAuthCallbackInput,
  CodexAuthCallbackState,
  ProviderAuthCancelInput,
  ProviderAuthCompleteInput,
  ProviderAuthState,
  ProviderAuthStartInput,
  ProviderAuthRespondInput,
  ProviderInstallCancelInput,
  ProviderInstallState,
  ProviderSetupError,
  ProviderSetupInput,
} from "./providerSetup.ts";

import {
  AcpRegistryAcceptUrlAuthInput,
  AcpRegistryAcceptUrlAuthResult,
  AcpRegistryDeleteSessionInput,
  AcpRegistryDeleteSessionResult,
  AcpRegistryDisableProviderInput,
  AcpRegistryDisableProviderResult,
  AcpRegistryImportSessionInput,
  AcpRegistryImportSessionResult,
  AcpRegistryListSessionsInput,
  AcpRegistryListSessionsResult,
  AcpRegistryListProvidersInput,
  AcpRegistryListProvidersResult,
  AcpRegistryLogoutInput,
  AcpRegistryLogoutResult,
  AcpRegistryManagedBinaryUninstallInput,
  AcpRegistryManagedBinaryUninstallResult,
  AcpRegistryOperationError,
  AcpRegistryPrepareInput,
  AcpRegistryPrepareResult,
  AcpRegistrySearchInput,
  AcpRegistrySearchResult,
  AcpRegistrySetProviderInput,
  AcpRegistrySetProviderResult,
} from "./acpRegistry.ts";
import { ExternalLauncherError, LaunchEditorInput } from "./editor.ts";
import {
  AuthAccessStreamError,
  AuthAccessStreamEvent,
  EnvironmentAuthorizationError,
} from "./auth.ts";
import {
  E2eDeviceError,
  E2eDeviceListResult,
  E2eDeviceRemoveInput,
  E2eDeviceRemoveResult,
} from "./e2eDevices.ts";
import {
  EncryptedOnlySetInput,
  EncryptedOnlySetResult,
  EncryptedOnlyStatusResult,
  OwnerPhoneClaimInput,
  OwnerPhoneClaimResult,
  OwnerPhoneError,
  OwnerPhoneListResult,
  OwnerPhonePairingCode,
  OwnerPhoneRemoveInput,
  OwnerPhoneRemoveResult,
  OwnerPhoneSyncInput,
  OwnerPhoneSyncResult,
} from "./ownerPhones.ts";
import {
  BackgroundPolicySnapshot,
  ClientActivityReportInput,
  HostPowerSnapshot,
} from "./background.ts";
import {
  FilesystemGetMetadataInput,
  FilesystemGetMetadataResult,
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  FilesystemBrowseError,
} from "./filesystem.ts";
import {
  TerminalHandoffInput,
  TerminalHandoffStatus,
  TerminalHandoffError,
  NativeSessionDiscoverInput,
  NativeSessionDiscoverResult,
  NativeSessionSelectionInput,
  NativeSessionPreviewResult,
  NativeSessionOpenInput,
  NativeSessionOpenResult,
  NativeSessionError,
  AgentSessionImportInput,
  AgentSessionImportProjectChangedError,
  AgentSessionImportProjectNotFoundError,
  AgentSessionImportResult,
  AgentSessionScanInput,
  AgentSessionScanResult,
  AgentSessionScanError,
} from "./agentSessions.ts";
import {
  AssetAccessError,
  AssetCreateUrlInput,
  AssetCreateUrlsInput,
  AssetCreateUrlsResult,
  AssetCreateUrlResult,
  AttachmentCreateUploadUrlInput,
  AttachmentCreateUploadUrlResult,
  AttachmentDeleteInput,
  AttachmentUploadSigningKeyError,
} from "./assets.ts";
import {
  PersistChatAttachmentsError,
  PersistChatAttachmentsInput,
  PersistChatAttachmentsResult,
} from "./chatAttachment.ts";
import {
  OrchestrationGetFullThreadDiffError,
  OrchestrationGetTurnDiffError,
} from "./checkpointDiff.ts";
import {
  WorktreeSetupCancelInput,
  WorktreeSetupCancelResult,
  WorktreeSetupStreamEvent,
  WorktreeSetupSubscribeInput,
} from "./worktreeSetup.ts";
import {
  GitActionProgressEvent,
  VcsSwitchRefInput,
  VcsSwitchRefResult,
  VcsUndoCommitInput,
  VcsUndoCommitResult,
  GitCommandError,
  VcsCreateRefInput,
  VcsCreateRefResult,
  VcsCreateWorktreeInput,
  VcsCreateWorktreeResult,
  VcsInitInput,
  VcsListRefsInput,
  VcsListRefsResult,
  GitManagerServiceError,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  VcsPullInput,
  GitPullRequestRefInput,
  VcsPullResult,
  VcsRemoveWorktreeInput,
  GitResolvePullRequestResult,
  GitRunStackedActionInput,
  VcsStatusInput,
  VcsStatusSubscriptionInput,
  VcsStatusResult,
  VcsStatusStreamEvent,
} from "./git.ts";
import {
  ReviewDiffFileContentsInput,
  ReviewDiffFileContentsResult,
  ReviewDiffPreviewError,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewResult,
} from "./review.ts";
import { KeybindingsConfigError } from "./keybindings.ts";
import {
  OrchestrationSearchThreadsError,
  OrchestrationSearchThreadsInput,
  OrchestrationSearchThreadsResult,
  ThreadSearchStatus,
} from "./threadSearch.ts";
import {
  ProviderUploadFeedbackError,
  ProviderUploadFeedbackInput,
  ProviderUploadFeedbackResult,
} from "./provider.ts";
import {
  HarnessDefaultsState,
  HarnessDefaultsPatch,
  HarnessDefaultsError,
} from "./harnessDefaults.ts";
import { ComposerPersonalWords, DraftFrame, DraftSyncError, WriteDraft } from "./composerSync.ts";
import { MacAppError, MacAppInput, MacAppStatus } from "./macApps.ts";
import { NoteOperation, NotesError, NotesState } from "./notes.ts";
import {
  SubagentRankingsSnapshot,
  SubagentRankingsError,
  SubagentRankingsThumbInput,
} from "./subagentRankings.ts";
import { SharedSkillsCommand, SharedSkillsError, SharedSkillsList } from "./sharedSkills.ts";
import {
  WorkflowCompileRequest,
  WorkflowCompileResult,
  WorkflowOperation,
  WorkflowStartRequest,
  WorkflowStartResult,
  WorkflowsError,
  WorkflowsState,
} from "./workflows.ts";
import { BotOperation, BotOperationResult, BotsError, BotsState } from "./bots.ts";
import {
  SideChatError,
  SideChatOpenInput,
  SideChatRefInput,
  SideChatSendInput,
  SideChatState,
  SideChatStreamValue,
  SideChatSubscribeInput,
} from "./sideChat.ts";
import { ProviderInstanceId, ProviderInstanceMutation } from "./providerInstance.ts";
import { PullRequestReviewGuideResult } from "./pullRequestReviewGuide.ts";
import {
  PullRequestActionInput,
  PullRequestActivity,
  PullRequestCommentInput,
  PullRequestCommentUpdateInput,
  PullRequestDetail,
  PullRequestPreview,
  PullRequestChecks,
  PullRequestDiffFileContentsInput,
  PullRequestDiffFileContentsResult,
  PullRequestFilesViewedResult,
  PullRequestInvalidateInput,
  PullRequestReportStateInput,
  PullRequestListInput,
  PullRequestListResult,
  PullRequestListStatsInput,
  PullRequestListStatsResult,
  PullRequestOperationError,
  PullRequestReactionInput,
  PullRequestRef,
  PullRequestRoutingResult,
  PullRequestRoutingIdentityInput,
  PullRequestRoutingIdentityResult,
  PullRequestStack,
  PullRequestLinkedThreadsResult,
  PullRequestSummary,
  PullRequestReviewerCandidateList,
  PullRequestReviewerRequestInput,
  PullRequestLabelCandidateList,
  PullRequestLabelChangeInput,
  PullRequestSetFilesViewedInput,
  PullRequestSubmitReviewInput,
  PullRequestThreadCommentsInput,
  PullRequestThreadCommentsResult,
  PullRequestThreadReplyInput,
  PullRequestThreadResolutionInput,
  PullRequestUnavailableError,
  PullRequestUpdateInput,
} from "./pullRequest.ts";
import {
  RelayClientInstallFailedError,
  RelayClientInstallProgressEventSchema,
  RelayClientStatusSchema,
} from "./relayClient.ts";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationGetWorkflowScriptError,
  OrchestrationV2StopWorkflowError,
  OrchestrationV2BackgroundToolCallError,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2GetShellSnapshotError,
  OrchestrationV2CommandOutputError,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2RpcSchemas,
  OrchestrationV2ThreadLaunchError,
  OrchestrationV2StartSubagentError,
  OrchestrationV2TakeOverSubagentsError,
} from "./orchestrationV2.ts";
import {
  ProjectCreateNewInput,
  ProjectCreateNewResult,
  ProjectEnsureScratchResult,
  ProjectListEntriesError,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectReadFileError,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectSearchContentsError,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesError,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
  ProjectWriteFileError,
  ProjectSaveFileInput,
  ProjectChangeEntryError,
  ProjectChangeEntryInput,
  ProjectChangeEntryResult,
  ProjectWriteFileResult,
} from "./project.ts";
import {
  TerminalAttachInput,
  TerminalObserveInput,
  TerminalAttachStreamEvent,
  TerminalClearInput,
  TerminalCloseInput,
  TerminalError,
  TerminalEvent,
  TerminalMetadataStreamEvent,
  TerminalOpenInput,
  TerminalResizeInput,
  TerminalRestartInput,
  TerminalSessionSnapshot,
  TerminalWriteInput,
} from "./terminal.ts";
import {
  DiscoveredLocalServerList,
  ConfiguredLocalServerUrls,
  PreviewCloseInput,
  PreviewError,
  PreviewEvent,
  PreviewListInput,
  PreviewListResult,
  PreviewClearProfileError,
  PreviewClearProfileInput,
  PreviewReportProfilesInput,
  PreviewNavigateInput,
  PreviewOpenInput,
  PreviewRefreshInput,
  PreviewReportStatusInput,
  PreviewResizeInput,
  PreviewAdjustInput,
  PreviewSessionSnapshot,
} from "./preview.ts";
import {
  DeviceActionInput,
  DeviceCloseInput,
  DeviceConfigureInput,
  DeviceDetail,
  DeviceDetailInput,
  DeviceError,
  DeviceListInput,
  SshDeviceHostConfig,
  DeviceHostSummary,
  DeviceOpenInput,
  DeviceServiceState,
  DeviceSession,
  DeviceShutdownInput,
} from "./device.ts";
import {} from "./previewAutomation.ts";
import {
  DesktopUpdateCommitInput,
  OtlpEndpointCheckInput,
  OtlpEndpointCheckResult,
  ServerConfig,
  ServerProviderUpdateError,
  ServerProviderUpdateInput,
  ServerLifecycleStreamEvent,
  ServerRemoveKeybindingInput,
  ServerRemoveKeybindingResult,
  ServerProviderUpdatedPayload,
  ServerSelfUpdateError,
  ServerSelfUpdateInput,
  ServerSelfUpdateProgressEvent,
  ServerSelfUpdateResult,
  ServerTraceDiagnosticsResult,
  ServerProcessDiagnosticsResult,
  ServerProcessResourceHistoryInput,
  ServerProcessResourceHistoryResult,
  ServerSignalProcessInput,
  ServerSignalProcessResult,
  ServerUpsertKeybindingInput,
  ServerUpsertKeybindingResult,
} from "./server.ts";
import { ServerConfigStreamWireEvent } from "./serverConfigWire.ts";
import {
  BusyChatsSnapshot,
  HostResourcesSnapshot,
  ResourceTelemetryHistory,
  ResourceTelemetryHistoryInput,
  ResourceTelemetryRetryResult,
  ResourceTelemetrySnapshot,
} from "./resourceTelemetry.ts";
import {
  UsageLimitSourceError,
  ProviderConsumeResetCreditInput,
  ProviderConsumeResetCreditResult,
} from "./providerUsageLimits.ts";
import {
  AgentTokenCost,
  UsageContributors,
  UsageContributorsInput,
  ThreadUsage,
  ThreadUsageInput,
  UsagePricing,
  UsageReadError,
  UsageSummary,
  UsageSummaryInput,
} from "./usage.ts";
import { WrappedReadError, WrappedReadInput, WrappedYear } from "./wrapped.ts";
import {
  StorageCleanupReport,
  StorageUse,
  StorageCleanupInput,
  StorageMaintenanceError,
  ServerSettings,
  ServerSettingsError,
  ServerSettingsPatch,
} from "./settings.ts";
import {
  ScheduledTaskDeleteInput,
  ScheduledTaskDeleteResult,
  ScheduledTaskError,
  ScheduledTaskListRunsInput,
  ScheduledTaskListRunsResult,
  ScheduledTaskPreviewWebhookInput,
  ScheduledTaskPreviewWebhookResult,
  ScheduledTaskListInput,
  ScheduledTaskListResult,
  ScheduledTaskRunNowInput,
  ScheduledTaskRotateWebhookTokenInput,
  ScheduledTaskListWebhookDeliveriesInput,
  ScheduledTaskListWebhookDeliveriesResult,
  ScheduledTaskGetWebhookDeliveryInput,
  ScheduledTaskGetWebhookDeliveryResult,
  ScheduledTaskRunNowResult,
  ScheduledTaskSetEnabledInput,
  ScheduledTaskUpsertInput,
  ScheduledTaskMutationResult,
} from "./scheduledTask.ts";
import { SecretRequestAnswerInput, SecretRequestError } from "./secretRequest.ts";
import {
  ProjectCloneActionInput,
  ProjectCloneActionResult,
  ProjectCloneListEvent,
  ProjectCloneStartInput,
  ProjectCloneStartResult,
  ProjectCloneSubscribeInput,
} from "./projectClone.ts";
import {
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
  SourceControlDiscoveryInput,
  SourceControlDiscoveryResult,
  SourceControlPublishRepositoryInput,
  SourceControlPublishRepositoryResult,
  SourceControlRepositoryError,
  SourceControlRepositoryInfo,
  SourceControlRepositoryLookupInput,
} from "./sourceControl.ts";
import { VcsError } from "./vcs.ts";
import { NeedsYouError, NeedsYouInput, NeedsYouSnapshot } from "./needsYou.ts";
import { OverviewSummaryInput, OverviewSummary } from "./overview.ts";
import { Project, ProjectMutation, ProjectMutationError } from "./project.ts";

export const WS_METHODS = {
  // Project registry methods
  projectsList: "projects.list",
  projectsAdd: "projects.add",
  projectsRemove: "projects.remove",
  projectsListEntries: "projects.listEntries",
  projectsReadFile: "projects.readFile",
  projectsSearchContents: "projects.searchContents",
  projectsSearchEntries: "projects.searchEntries",
  projectsWriteFile: "projects.writeFile",
  projectsChangeEntry: "projects.changeEntry",
  projectsMutate: "projects.mutate",
  projectsEnsureScratch: "projects.ensureScratch",
  projectsCreateNew: "projects.createNew",

  // Shell methods
  shellOpenInEditor: "shell.openInEditor",
  shellMacAppStatus: "shell.macAppStatus",
  shellOpenMacApp: "shell.openMacApp",

  // Filesystem methods
  filesystemBrowse: "filesystem.browse",
  filesystemGetMetadata: "filesystem.getMetadata",
  nativeSessionsDiscover: "agentSessions.discoverNative",
  claudeRcSessions: "claudeRc.sessions",
  claudeRcWatch: "claudeRc.watch",
  claudeRcCommand: "claudeRc.command",
  nativeSessionsPreview: "agentSessions.previewNative",
  terminalHandoffStatus: "agentSessions.terminalStatus",
  terminalHandoffOpen: "agentSessions.openInTerminal",
  terminalHandoffReturn: "agentSessions.bringBack",
  nativeSessionsOpen: "agentSessions.openNative",
  agentSessionsScan: "agentSessions.scan",
  agentSessionsImport: "agentSessions.import",
  threadAppearanceSet: "threadAppearance.set",
  assetsCreateUrl: "assets.createUrl",
  assetsCreateUrls: "assets.createUrls",
  assetsPersistChatAttachments: "assets.persistChatAttachments",
  attachmentsCreateUploadUrl: "attachments.createUploadUrl",
  attachmentsDelete: "attachments.delete",

  // MCP Apps methods
  mcpAppsCallTool: "mcpApps.callTool",
  mcpAppsToolInfo: "mcpApps.toolInfo",
  mcpAppsReadResource: "mcpApps.readResource",
  mcpAppsUpdateModelContext: "mcpApps.updateModelContext",

  harnessDefaultsSubscribe: "harnessDefaults.subscribe",
  harnessDefaultsUpdate: "harnessDefaults.update",

  draftsSubscribe: "drafts.subscribe",
  draftsWrite: "drafts.write",
  composerPersonalWords: "composer.personalWords",
  // Notes
  outsideAgentsSubscribe: "outsideAgents.subscribe",
  outsideAgentsCommand: "outsideAgents.command",
  notesSubscribe: "notes.subscribe",
  notesMutate: "notes.mutate",
  subagentRankingsSubscribe: "subagentRankings.subscribe",
  subagentRankingsToggleThumb: "subagentRankings.toggleThumb",
  teamBoardSubscribe: "teamBoard.subscribe",
  teamBoardPost: "teamBoard.post",
  threadLinksCommand: "threadLinks.command",
  threadLinksRemote: "threadLinks.remote",
  threadLinksEdits: "threadLinks.edits",
  sharedSkillsList: "sharedSkills.list",
  overviewNeedsYou: "overview.needsYou",
  overviewGetSummary: "overview.getSummary",
  sharedSkillsCommand: "sharedSkills.command",

  // Workflows (Beta)
  workflowsSubscribe: "workflows.subscribe",
  workflowsMutate: "workflows.mutate",
  workflowsCompile: "workflows.compile",
  workflowsStart: "workflows.start",

  // Bots
  botsSubscribe: "bots.subscribe",
  botsMutate: "bots.mutate",

  // Provider methods
  providerUploadFeedback: "provider.uploadFeedback",
  sideChatOpen: "sideChat.open",
  sideChatSend: "sideChat.send",
  sideChatClose: "sideChat.close",
  sideChatSubscribe: "sideChat.subscribe",
  providerAuthStart: "provider.auth.start",
  providerConsumeResetCredit: "provider.consumeResetCredit",
  providerAuthComplete: "provider.auth.complete",
  chatGptReconnectProfile: "provider.chatgpt.reconnect-profile",
  chatGptImportProfile: "provider.chatgpt.import-profile",
  chatGptHandoffSubscribe: "provider.chatgpt.handoff.subscribe",
  codexAuthCallbackSubscribe: "provider.codex.auth-callback.subscribe",
  providerAuthRespond: "provider.auth.respond",
  providerAuthCancel: "provider.auth.cancel",
  providerAuthLogout: "provider.auth.logout",
  providerAuthSubscribe: "provider.auth.subscribe",
  providerInstallStart: "provider.install.start",
  providerInstallCancel: "provider.install.cancel",
  providerInstallSubscribe: "provider.install.subscribe",
  providerInstallRemove: "provider.install.remove",

  // VCS methods
  vcsPull: "vcs.pull",
  vcsRefreshStatus: "vcs.refreshStatus",
  vcsListRefs: "vcs.listRefs",
  vcsCreateWorktree: "vcs.createWorktree",
  vcsRemoveWorktree: "vcs.removeWorktree",
  vcsCreateRef: "vcs.createRef",
  vcsSwitchRef: "vcs.switchRef",
  vcsUndoCommit: "vcs.undoCommit",
  vcsInit: "vcs.init",

  // Git workflow methods
  gitRunStackedAction: "git.runStackedAction",
  gitResolvePullRequest: "git.resolvePullRequest",
  gitPreparePullRequestThread: "git.preparePullRequestThread",

  // Review methods
  reviewGetDiffPreview: "review.getDiffPreview",
  reviewGetDiffFileContents: "review.getDiffFileContents",

  // Terminal methods
  terminalOpen: "terminal.open",
  terminalAttach: "terminal.attach",
  terminalObserve: "terminal.observe",
  terminalWrite: "terminal.write",
  terminalResize: "terminal.resize",
  terminalClear: "terminal.clear",
  terminalRestart: "terminal.restart",
  terminalClose: "terminal.close",

  // Preview methods
  previewOpen: "preview.open",
  previewNavigate: "preview.navigate",
  previewResize: "preview.resize",
  previewAdjust: "preview.adjust",
  previewRefresh: "preview.refresh",
  previewClose: "preview.close",
  previewList: "preview.list",
  previewClearProfile: "preview.clearProfile",
  previewReportProfiles: "preview.reportProfiles",
  previewReportStatus: "preview.reportStatus",

  // Device methods
  computerStatus: "computer.status",
  computerStop: "computer.stop",
  computerResume: "computer.resume",
  computerSetup: "computer.setup",
  subscribeComputerUse: "computer.subscribeState",
  deviceConfigure: "device.configure",
  deviceList: "device.list",
  deviceTestHost: "device.testHost",
  deviceOpen: "device.open",
  deviceClose: "device.close",
  deviceShutdown: "device.shutdown",
  deviceDetail: "device.detail",
  deviceAction: "device.action",

  // Server meta
  serverProbe: "server.probe",
  chatTabsCommand: "chatTabs.command",
  chatControlsCommand: "chatControls.command",
  chatControlsFirstSubagentVerdict: "chatControls.firstSubagentVerdict",
  casualVoice: "casualVoice.request",
  modelManagerRequest: "modelManager.request",
  serverGetConfig: "server.getConfig",
  serverGetAgentTools: "server.getAgentTools",
  serverRefreshProviders: "server.refreshProviders",
  toolsList: "tools.list",
  toolsAgentMcpServers: "tools.agentMcpServers",
  toolsCheckMcpServer: "tools.checkMcpServer",
  serverUpdateProvider: "server.updateProvider",
  serverUpdateServer: "server.updateServer",
  serverUpdateServerWithProgress: "server.updateServerWithProgress",
  serverCommitDesktopUpdate: "server.commitDesktopUpdate",
  serverUpsertKeybinding: "server.upsertKeybinding",
  serverRemoveKeybinding: "server.removeKeybinding",
  serverRunStorageCleanup: "server.runStorageCleanup",
  serverGetStorageCleanupReport: "server.getStorageCleanupReport",
  serverGetStorageUse: "server.getStorageUse",
  serverGetSettings: "server.getSettings",
  serverGetXPostPreview: "server.getXPostPreview",
  serverGetBenchmarkFeed: "server.getBenchmarkFeed",
  serverRecordAutoModelFeedback: "server.recordAutoModelFeedback",
  serverDecideAutoModelTask: "server.decideAutoModelTask",
  serverPrepareAutoModel: "server.prepareAutoModel",
  serverGetAutoModelReport: "server.getAutoModelReport",
  serverUpdateSettings: "server.updateSettings",
  serverReplaceProviderCredential: "server.replaceProviderCredential",
  serverDiscoverSourceControl: "server.discoverSourceControl",
  serverSearchAcpRegistry: "server.searchAcpRegistry",
  serverPrepareAcpRegistryAgent: "server.prepareAcpRegistryAgent",
  serverUninstallAcpRegistryManagedBinary: "server.uninstallAcpRegistryManagedBinary",
  serverAcceptAcpRegistryUrlAuth: "server.acceptAcpRegistryUrlAuth",
  serverListAcpRegistrySessions: "server.listAcpRegistrySessions",
  serverImportAcpRegistrySession: "server.importAcpRegistrySession",
  serverDeleteAcpRegistrySession: "server.deleteAcpRegistrySession",
  serverListAcpRegistryProviders: "server.listAcpRegistryProviders",
  serverSetAcpRegistryProvider: "server.setAcpRegistryProvider",
  serverDisableAcpRegistryProvider: "server.disableAcpRegistryProvider",
  serverLogoutAcpRegistry: "server.logoutAcpRegistry",
  serverGetTraceDiagnostics: "server.getTraceDiagnostics",
  serverGetProcessDiagnostics: "server.getProcessDiagnostics",
  serverGetHostResources: "server.getHostResources",
  serverGetProcessResourceHistory: "server.getProcessResourceHistory",
  serverGetResourceTelemetryHistory: "server.getResourceTelemetryHistory",
  serverRetryResourceTelemetry: "server.retryResourceTelemetry",
  serverCheckOtlpEndpoint: "server.checkOtlpEndpoint",
  serverSignalProcess: "server.signalProcess",
  serverReportClientActivity: "server.reportClientActivity",
  serverReportHostPowerState: "server.reportHostPowerState",
  serverGetBackgroundPolicy: "server.getBackgroundPolicy",
  serverGetUsageSummary: "server.getUsageSummary",
  serverGetUsageContributors: "server.getUsageContributors",
  serverGetThreadUsage: "server.getThreadUsage",
  serverGetAgentTokenCost: "server.getAgentTokenCost",
  serverRefreshUsageRates: "server.refreshUsageRates",
  wrappedRead: "wrapped.read",

  // Scheduled tasks
  scheduledTasksList: "scheduledTasks.list",
  scheduledTasksListRuns: "scheduledTasks.listRuns",
  scheduledTasksPreviewWebhook: "scheduledTasks.previewWebhook",
  scheduledTasksSubscribe: "scheduledTasks.subscribe",
  scheduledTasksUpsert: "scheduledTasks.upsert",
  scheduledTasksSetEnabled: "scheduledTasks.setEnabled",
  scheduledTasksDelete: "scheduledTasks.delete",
  scheduledTasksRunNow: "scheduledTasks.runNow",
  scheduledTasksRotateWebhookToken: "scheduledTasks.rotateWebhookToken",
  apiKeysManage: "apiKeys.manage",
  secretsAnswerRequest: "secrets.answerRequest",
  e2eDevicesList: "e2eDevices.list",
  e2eDevicesRemove: "e2eDevices.remove",
  ownerPhonesList: "ownerPhones.list",
  ownerPhonesRemove: "ownerPhones.remove",
  ownerPhonesStartPairing: "ownerPhones.startPairing",
  ownerPhonesClaim: "ownerPhones.claim",
  ownerPhonesSync: "ownerPhones.sync",
  ownerPhonesEncryptedOnlyGet: "ownerPhones.encryptedOnlyGet",
  ownerPhonesEncryptedOnlySet: "ownerPhones.encryptedOnlySet",
  scheduledTasksListWebhookDeliveries: "scheduledTasks.listWebhookDeliveries",
  scheduledTasksGetWebhookDelivery: "scheduledTasks.getWebhookDelivery",

  // Cloud environment methods
  cloudGetRelayClientStatus: "cloud.getRelayClientStatus",
  cloudInstallRelayClient: "cloud.installRelayClient",

  // Pull request methods
  pullRequestsList: "pullRequests.list",
  pullRequestsListStats: "pullRequests.listStats",
  pullRequestsSummary: "pullRequests.summary",
  pullRequestsRouting: "pullRequests.routing",
  pullRequestsRoutingIdentity: "pullRequests.routingIdentity",
  pullRequestsStack: "pullRequests.stack",
  pullRequestsLinkedThreads: "pullRequests.linkedThreads",
  pullRequestsDetail: "pullRequests.detail",
  pullRequestsPreview: "pullRequests.preview",
  pullRequestsChecks: "pullRequests.checks",
  pullRequestsActivity: "pullRequests.activity",
  pullRequestsReviewGuide: "pullRequests.reviewGuide",
  pullRequestsGenerateReviewGuide: "pullRequests.generateReviewGuide",
  pullRequestsThreadComments: "pullRequests.threadComments",
  pullRequestsDiffFileContents: "pullRequests.diffFileContents",
  pullRequestsFilesViewed: "pullRequests.filesViewed",
  pullRequestsSetFilesViewed: "pullRequests.setFilesViewed",
  pullRequestsRunAction: "pullRequests.runAction",
  pullRequestsUpdate: "pullRequests.update",
  pullRequestsComment: "pullRequests.comment",
  pullRequestsUpdateComment: "pullRequests.updateComment",
  pullRequestsSubmitReview: "pullRequests.submitReview",
  pullRequestsReplyToThread: "pullRequests.replyToThread",
  pullRequestsSetThreadResolution: "pullRequests.setThreadResolution",
  pullRequestsSetReaction: "pullRequests.setReaction",
  pullRequestsInvalidate: "pullRequests.invalidate",
  pullRequestsReportState: "pullRequests.reportState",
  pullRequestsSubscribeRefreshes: "pullRequests.subscribeRefreshes",
  pullRequestsReviewerCandidates: "pullRequests.reviewerCandidates",
  pullRequestsRequestReviewers: "pullRequests.requestReviewers",
  pullRequestsLabelCandidates: "pullRequests.labelCandidates",
  pullRequestsSetLabels: "pullRequests.setLabels",

  // Source control methods
  sourceControlLookupRepository: "sourceControl.lookupRepository",
  sourceControlCloneRepository: "sourceControl.cloneRepository",
  sourceControlPublishRepository: "sourceControl.publishRepository",
  projectCloneStart: "projectClone.start",
  projectCloneCancel: "projectClone.cancel",
  projectCloneRetry: "projectClone.retry",
  subscribeProjectClones: "subscribeProjectClones",

  // Streaming subscriptions
  subscribeVcsStatus: "subscribeVcsStatus",
  subscribeWorktreeSetup: "subscribeWorktreeSetup",
  worktreeSetupCancel: "worktreeSetup.cancel",
  subscribeTerminalEvents: "subscribeTerminalEvents",
  subscribeTerminalMetadata: "subscribeTerminalMetadata",
  subscribePreviewEvents: "subscribePreviewEvents",
  subscribeDiscoveredLocalServers: "subscribeDiscoveredLocalServers",
  subscribeDeviceState: "subscribeDeviceState",
  subscribeServerConfig: "subscribeServerConfig",
  subscribeServerLifecycle: "subscribeServerLifecycle",
  subscribeAuthAccess: "subscribeAuthAccess",
  subscribeBackgroundPolicy: "subscribeBackgroundPolicy",
  subscribeResourceTelemetry: "subscribeResourceTelemetry",
  subscribeBusyChats: "subscribeBusyChats",
} as const;

const WsServerUpsertKeybindingRpc = Rpc.make(WS_METHODS.serverUpsertKeybinding, {
  payload: ServerUpsertKeybindingInput,
  success: ServerUpsertKeybindingResult,
  error: Schema.Union([KeybindingsConfigError, EnvironmentAuthorizationError]),
});

const WsServerRemoveKeybindingRpc = Rpc.make(WS_METHODS.serverRemoveKeybinding, {
  payload: ServerRemoveKeybindingInput,
  success: ServerRemoveKeybindingResult,
  error: Schema.Union([KeybindingsConfigError, EnvironmentAuthorizationError]),
});

const WsServerProbeRpc = Rpc.make(WS_METHODS.serverProbe, {
  payload: Schema.Struct({}),
  success: Schema.Struct({}),
  error: EnvironmentAuthorizationError,
});

const WsServerGetAgentToolsRpc = Rpc.make(WS_METHODS.serverGetAgentTools, {
  payload: Schema.Struct({}),
  success: AgentToolsState,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerGetConfigRpc = Rpc.make(WS_METHODS.serverGetConfig, {
  payload: Schema.Struct({}),
  success: ServerConfig,
  error: Schema.Union([KeybindingsConfigError, ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerRefreshProvidersRpc = Rpc.make(WS_METHODS.serverRefreshProviders, {
  payload: Schema.Struct({
    /**
     * When supplied, only refresh this specific provider instance. When
     * omitted, refresh all configured instances — the legacy `refresh()`
     * behaviour retained for transports that still dispatch untargeted
     * refreshes.
     */
    instanceId: Schema.optional(ProviderInstanceId),
    cwd: Schema.optional(TrimmedNonEmptyString),
    /** With `instanceId` and `cwd`: rescan the workspace's skills and slash
     * commands even when a snapshot for that cwd already exists. With no
     * target, a manual limits refresh reads quota again. */
    fresh: Schema.optional(Schema.Boolean),
    /** Explicit user request: bypass T3-owned caches and rediscover models.
     * Background status refreshes must not open agent sessions. */
    refreshModels: Schema.optional(Schema.Boolean),
    /** Model pickers stream catalog changes and do not need quota, disk or update checks. */
    catalogOnly: Schema.optional(Schema.Boolean),
    /** Usage-limits surfaces only need quota readings, not full CLI status probes on every provider. */
    limitsOnly: Schema.optional(Schema.Boolean),
    clearOutOfCredit: Schema.optional(Schema.Boolean),
    /** Return an empty provider list after refreshing, except for a targeted workspace refresh. */
    omitProviders: Schema.optional(Schema.Boolean),
    /** With `instanceId` and `cwd`, return only that provider's snapshot for that workspace. */
    workspaceSnapshotOnly: Schema.optional(Schema.Boolean),
  }),
  success: ServerProviderUpdatedPayload,
  error: Schema.Union([EnvironmentAuthorizationError, ProviderSetupError]),
});

const WsServerUpdateProviderRpc = Rpc.make(WS_METHODS.serverUpdateProvider, {
  payload: ServerProviderUpdateInput,
  success: ServerProviderUpdatedPayload,
  error: Schema.Union([ServerProviderUpdateError, EnvironmentAuthorizationError]),
});

const ProviderSetupRpcError = Schema.Union([ProviderSetupError, EnvironmentAuthorizationError]);

const WsProviderConsumeResetCreditRpc = Rpc.make(WS_METHODS.providerConsumeResetCredit, {
  payload: ProviderConsumeResetCreditInput,
  success: ProviderConsumeResetCreditResult,
  error: Schema.Union([ProviderSetupError, UsageLimitSourceError, EnvironmentAuthorizationError]),
});

const WsProviderAuthStartRpc = Rpc.make(WS_METHODS.providerAuthStart, {
  payload: ProviderAuthStartInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthRespondRpc = Rpc.make(WS_METHODS.providerAuthRespond, {
  payload: ProviderAuthRespondInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthCompleteRpc = Rpc.make(WS_METHODS.providerAuthComplete, {
  payload: ProviderAuthCompleteInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsChatGptReconnectProfileRpc = Rpc.make(WS_METHODS.chatGptReconnectProfile, {
  payload: ChatGptReconnectProfileInput,
  success: Schema.NullOr(ChatGptReconnectProfile),
  error: ProviderSetupRpcError,
});
const WsChatGptImportProfileRpc = Rpc.make(WS_METHODS.chatGptImportProfile, {
  payload: ChatGptImportProfileInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});
const WsChatGptHandoffSubscribeRpc = Rpc.make(WS_METHODS.chatGptHandoffSubscribe, {
  payload: ChatGptHandoffInput,
  success: ChatGptHandoffState,
  error: ProviderSetupRpcError,
  stream: true,
});
const WsCodexAuthCallbackSubscribeRpc = Rpc.make(WS_METHODS.codexAuthCallbackSubscribe, {
  payload: CodexAuthCallbackInput,
  success: CodexAuthCallbackState,
  error: ProviderSetupRpcError,
  stream: true,
});

const WsProviderAuthCancelRpc = Rpc.make(WS_METHODS.providerAuthCancel, {
  payload: ProviderAuthCancelInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthLogoutRpc = Rpc.make(WS_METHODS.providerAuthLogout, {
  payload: ProviderSetupInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthSubscribeRpc = Rpc.make(WS_METHODS.providerAuthSubscribe, {
  payload: ProviderSetupInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
  stream: true,
});

const WsProviderInstallStartRpc = Rpc.make(WS_METHODS.providerInstallStart, {
  payload: ProviderSetupInput,
  success: ProviderInstallState,
  error: ProviderSetupRpcError,
});

const WsProviderInstallCancelRpc = Rpc.make(WS_METHODS.providerInstallCancel, {
  payload: ProviderInstallCancelInput,
  success: ProviderInstallState,
  error: ProviderSetupRpcError,
});

const WsProviderInstallSubscribeRpc = Rpc.make(WS_METHODS.providerInstallSubscribe, {
  payload: ProviderSetupInput,
  success: ProviderInstallState,
  error: ProviderSetupRpcError,
  stream: true,
});

const WsProviderInstallRemoveRpc = Rpc.make(WS_METHODS.providerInstallRemove, {
  payload: ProviderSetupInput,
  success: ProviderInstallState,
  error: ProviderSetupRpcError,
});

const WsServerUpdateServerRpc = Rpc.make(WS_METHODS.serverUpdateServer, {
  payload: ServerSelfUpdateInput,
  success: ServerSelfUpdateResult,
  error: Schema.Union([ServerSelfUpdateError, EnvironmentAuthorizationError]),
});

const WsServerUpdateServerWithProgressRpc = Rpc.make(WS_METHODS.serverUpdateServerWithProgress, {
  payload: ServerSelfUpdateInput,
  success: ServerSelfUpdateProgressEvent,
  error: Schema.Union([ServerSelfUpdateError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsServerCommitDesktopUpdateRpc = Rpc.make(WS_METHODS.serverCommitDesktopUpdate, {
  payload: DesktopUpdateCommitInput,
  success: ServerSelfUpdateResult,
  error: Schema.Union([ServerSelfUpdateError, EnvironmentAuthorizationError]),
});

const WsAgentMcpServersRpc = Rpc.make(WS_METHODS.toolsAgentMcpServers, {
  payload: Schema.Struct({}),
  success: AgentMcpServers,
  error: EnvironmentAuthorizationError,
});

const WsCheckMcpServerRpc = Rpc.make(WS_METHODS.toolsCheckMcpServer, {
  payload: McpServerCheckInput,
  success: McpServerCheck,
  error: Schema.Union([AgentToolsListError, ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsToolsListRpc = Rpc.make(WS_METHODS.toolsList, {
  payload: AgentToolsListInput,
  success: AgentToolsList,
  error: Schema.Union([AgentToolsListError, ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerRunStorageCleanupRpc = Rpc.make(WS_METHODS.serverRunStorageCleanup, {
  payload: StorageCleanupInput,
  success: StorageCleanupReport,
  error: Schema.Union([
    ServerSettingsError,
    StorageMaintenanceError,
    EnvironmentAuthorizationError,
  ]),
});
const WsServerGetStorageUseRpc = Rpc.make(WS_METHODS.serverGetStorageUse, {
  /** `measure` also reads the size of every folder, which can take minutes. */
  payload: Schema.Struct({ measure: Schema.optionalKey(Schema.Boolean) }),
  success: StorageUse,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});
const WsServerGetStorageCleanupReportRpc = Rpc.make(WS_METHODS.serverGetStorageCleanupReport, {
  payload: Schema.Struct({}),
  success: Schema.NullOr(StorageCleanupReport),
  stream: true,
  error: EnvironmentAuthorizationError,
});

/** The card a chat shows for a linked X post. Null when there is nothing to show. */
const WsServerGetXPostPreviewRpc = Rpc.make(WS_METHODS.serverGetXPostPreview, {
  payload: Schema.Struct({ url: Schema.String.check(Schema.isMaxLength(300)) }),
  success: Schema.NullOr(XPostPreview),
  error: Schema.Union([EnvironmentAuthorizationError, XPostUnreachableError]),
});

/** Current public model figures for the Usage picks. Null without a saved key or before the first read. */
const WsServerRecordAutoModelFeedbackRpc = Rpc.make(WS_METHODS.serverRecordAutoModelFeedback, {
  payload: AutoModelFeedback,
  success: Schema.Void,
  error: EnvironmentAuthorizationError,
});

/** Without a decision, clients that requested local preferences can still use them. */
const WsServerDecideAutoModelTaskRpc = Rpc.make(WS_METHODS.serverDecideAutoModelTask, {
  payload: AutoModelDecisionInput,
  success: Schema.NullOr(AutoModelAdvice),
  error: EnvironmentAuthorizationError,
});

/**
 * A new chat is on Auto: gets the model router ready, so its first pick needn't wait for it to
 * load. Only on servers with the `autoModelRouting` capability.
 */
const WsServerPrepareAutoModelRpc = Rpc.make(WS_METHODS.serverPrepareAutoModel, {
  payload: Schema.Struct({}),
  success: Schema.Void,
  error: EnvironmentAuthorizationError,
});

/** Null without a router. Only on servers with the `autoModelRouting` capability. */
const WsServerGetAutoModelReportRpc = Rpc.make(WS_METHODS.serverGetAutoModelReport, {
  payload: Schema.Struct({ since: IsoDateTime, forPicks: Schema.optionalKey(Schema.Boolean) }),
  success: Schema.NullOr(AutoModelReport),
  error: EnvironmentAuthorizationError,
});

const WsServerGetBenchmarkFeedRpc = Rpc.make(WS_METHODS.serverGetBenchmarkFeed, {
  payload: Schema.Struct({}),
  success: Schema.NullOr(BenchmarkFeed),
  error: EnvironmentAuthorizationError,
});

const WsE2eDevicesListRpc = Rpc.make(WS_METHODS.e2eDevicesList, {
  payload: Schema.Struct({}),
  success: E2eDeviceListResult,
  error: Schema.Union([E2eDeviceError, EnvironmentAuthorizationError]),
});

const WsE2eDevicesRemoveRpc = Rpc.make(WS_METHODS.e2eDevicesRemove, {
  payload: E2eDeviceRemoveInput,
  success: E2eDeviceRemoveResult,
  error: Schema.Union([E2eDeviceError, EnvironmentAuthorizationError]),
});
const WsOwnerPhonesListRpc = Rpc.make(WS_METHODS.ownerPhonesList, {
  payload: Schema.Struct({}),
  success: OwnerPhoneListResult,
  error: Schema.Union([OwnerPhoneError, EnvironmentAuthorizationError]),
});

const WsOwnerPhonesRemoveRpc = Rpc.make(WS_METHODS.ownerPhonesRemove, {
  payload: OwnerPhoneRemoveInput,
  success: OwnerPhoneRemoveResult,
  error: Schema.Union([OwnerPhoneError, EnvironmentAuthorizationError]),
});

const WsOwnerPhonesStartPairingRpc = Rpc.make(WS_METHODS.ownerPhonesStartPairing, {
  payload: Schema.Struct({}),
  success: OwnerPhonePairingCode,
  error: Schema.Union([OwnerPhoneError, EnvironmentAuthorizationError]),
});

const WsOwnerPhonesClaimRpc = Rpc.make(WS_METHODS.ownerPhonesClaim, {
  payload: OwnerPhoneClaimInput,
  success: OwnerPhoneClaimResult,
  error: Schema.Union([OwnerPhoneError, EnvironmentAuthorizationError]),
});

const WsOwnerPhonesSyncRpc = Rpc.make(WS_METHODS.ownerPhonesSync, {
  payload: OwnerPhoneSyncInput,
  success: OwnerPhoneSyncResult,
  error: Schema.Union([OwnerPhoneError, EnvironmentAuthorizationError]),
});

const WsOwnerPhonesEncryptedOnlyGetRpc = Rpc.make(WS_METHODS.ownerPhonesEncryptedOnlyGet, {
  payload: Schema.Struct({}),
  success: EncryptedOnlyStatusResult,
  error: Schema.Union([OwnerPhoneError, EnvironmentAuthorizationError]),
});

const WsOwnerPhonesEncryptedOnlySetRpc = Rpc.make(WS_METHODS.ownerPhonesEncryptedOnlySet, {
  payload: EncryptedOnlySetInput,
  success: EncryptedOnlySetResult,
  error: Schema.Union([OwnerPhoneError, EnvironmentAuthorizationError]),
});
const WsServerGetSettingsRpc = Rpc.make(WS_METHODS.serverGetSettings, {
  payload: Schema.Struct({}),
  success: ServerSettings,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerReplaceProviderCredentialRpc = Rpc.make(WS_METHODS.serverReplaceProviderCredential, {
  payload: ReplaceProviderCredentialInput,
  success: ReplaceProviderCredentialResult,
  error: Schema.Union([ProviderCredentialReplaceError, EnvironmentAuthorizationError]),
});

const WsServerUpdateSettingsRpc = Rpc.make(WS_METHODS.serverUpdateSettings, {
  payload: Schema.Struct({
    patch: ServerSettingsPatch,
    expectedModelRankings: Schema.optionalKey(ModelRankings),
    providerInstanceMutation: Schema.optionalKey(ProviderInstanceMutation),
  }),
  success: ServerSettings,
  error: Schema.Union([ServerSettingsError, ModelRankingsSaveError, EnvironmentAuthorizationError]),
});

const WsServerDiscoverSourceControlRpc = Rpc.make(WS_METHODS.serverDiscoverSourceControl, {
  payload: SourceControlDiscoveryInput,
  success: SourceControlDiscoveryResult,
  error: EnvironmentAuthorizationError,
});

const WsServerSearchAcpRegistryRpc = Rpc.make(WS_METHODS.serverSearchAcpRegistry, {
  payload: AcpRegistrySearchInput,
  success: AcpRegistrySearchResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerPrepareAcpRegistryAgentRpc = Rpc.make(WS_METHODS.serverPrepareAcpRegistryAgent, {
  payload: AcpRegistryPrepareInput,
  success: AcpRegistryPrepareResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerUninstallAcpRegistryManagedBinaryRpc = Rpc.make(
  WS_METHODS.serverUninstallAcpRegistryManagedBinary,
  {
    payload: AcpRegistryManagedBinaryUninstallInput,
    success: AcpRegistryManagedBinaryUninstallResult,
    error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
  },
);

const WsServerAcceptAcpRegistryUrlAuthRpc = Rpc.make(WS_METHODS.serverAcceptAcpRegistryUrlAuth, {
  payload: AcpRegistryAcceptUrlAuthInput,
  success: AcpRegistryAcceptUrlAuthResult,
  error: EnvironmentAuthorizationError,
});

const WsServerListAcpRegistrySessionsRpc = Rpc.make(WS_METHODS.serverListAcpRegistrySessions, {
  payload: AcpRegistryListSessionsInput,
  success: AcpRegistryListSessionsResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerImportAcpRegistrySessionRpc = Rpc.make(WS_METHODS.serverImportAcpRegistrySession, {
  payload: AcpRegistryImportSessionInput,
  success: AcpRegistryImportSessionResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerDeleteAcpRegistrySessionRpc = Rpc.make(WS_METHODS.serverDeleteAcpRegistrySession, {
  payload: AcpRegistryDeleteSessionInput,
  success: AcpRegistryDeleteSessionResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerListAcpRegistryProvidersRpc = Rpc.make(WS_METHODS.serverListAcpRegistryProviders, {
  payload: AcpRegistryListProvidersInput,
  success: AcpRegistryListProvidersResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerSetAcpRegistryProviderRpc = Rpc.make(WS_METHODS.serverSetAcpRegistryProvider, {
  payload: AcpRegistrySetProviderInput,
  success: AcpRegistrySetProviderResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerDisableAcpRegistryProviderRpc = Rpc.make(
  WS_METHODS.serverDisableAcpRegistryProvider,
  {
    payload: AcpRegistryDisableProviderInput,
    success: AcpRegistryDisableProviderResult,
    error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
  },
);

const WsServerLogoutAcpRegistryRpc = Rpc.make(WS_METHODS.serverLogoutAcpRegistry, {
  payload: AcpRegistryLogoutInput,
  success: AcpRegistryLogoutResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerGetTraceDiagnosticsRpc = Rpc.make(WS_METHODS.serverGetTraceDiagnostics, {
  payload: Schema.Struct({}),
  success: ServerTraceDiagnosticsResult,
  error: EnvironmentAuthorizationError,
});

const WsServerGetProcessDiagnosticsRpc = Rpc.make(WS_METHODS.serverGetProcessDiagnostics, {
  payload: Schema.Struct({}),
  success: ServerProcessDiagnosticsResult,
  error: EnvironmentAuthorizationError,
});

const WsServerGetHostResourcesRpc = Rpc.make(WS_METHODS.serverGetHostResources, {
  payload: Schema.Struct({}),
  success: HostResourcesSnapshot,
  error: EnvironmentAuthorizationError,
});

const WsServerGetProcessResourceHistoryRpc = Rpc.make(WS_METHODS.serverGetProcessResourceHistory, {
  payload: ServerProcessResourceHistoryInput,
  success: ServerProcessResourceHistoryResult,
  error: EnvironmentAuthorizationError,
});

const WsServerGetResourceTelemetryHistoryRpc = Rpc.make(
  WS_METHODS.serverGetResourceTelemetryHistory,
  {
    payload: ResourceTelemetryHistoryInput,
    success: ResourceTelemetryHistory,
    error: EnvironmentAuthorizationError,
  },
);

const WsServerRetryResourceTelemetryRpc = Rpc.make(WS_METHODS.serverRetryResourceTelemetry, {
  payload: Schema.Struct({}),
  success: ResourceTelemetryRetryResult,
  error: EnvironmentAuthorizationError,
});

const WsServerCheckOtlpEndpointRpc = Rpc.make(WS_METHODS.serverCheckOtlpEndpoint, {
  payload: OtlpEndpointCheckInput,
  success: OtlpEndpointCheckResult,
  error: EnvironmentAuthorizationError,
});

const WsServerGetUsageContributorsRpc = Rpc.make(WS_METHODS.serverGetUsageContributors, {
  payload: UsageContributorsInput,
  success: UsageContributors,
  error: Schema.Union([EnvironmentAuthorizationError, UsageReadError]),
});

const WsServerGetThreadUsageRpc = Rpc.make(WS_METHODS.serverGetThreadUsage, {
  payload: ThreadUsageInput,
  success: ThreadUsage,
  error: Schema.Union([EnvironmentAuthorizationError, UsageReadError]),
});

const WsServerGetAgentTokenCostRpc = Rpc.make(WS_METHODS.serverGetAgentTokenCost, {
  payload: Schema.Struct({}),
  success: AgentTokenCost,
  error: Schema.Union([EnvironmentAuthorizationError, UsageReadError]),
});

const WsServerGetUsageSummaryRpc = Rpc.make(WS_METHODS.serverGetUsageSummary, {
  payload: UsageSummaryInput,
  success: UsageSummary,
  error: Schema.Union([EnvironmentAuthorizationError, UsageReadError]),
});

/**
 * Refetches the model rate table ahead of its daily TTL, so a model released
 * since the last fetch gets priced. The next usage summary uses the new table.
 */
const WsServerRefreshUsageRatesRpc = Rpc.make(WS_METHODS.serverRefreshUsageRates, {
  payload: Schema.Struct({}),
  success: UsagePricing,
  error: EnvironmentAuthorizationError,
});

const WsWrappedReadRpc = Rpc.make(WS_METHODS.wrappedRead, {
  payload: WrappedReadInput,
  success: WrappedYear,
  error: Schema.Union([EnvironmentAuthorizationError, WrappedReadError]),
});

const WsServerSignalProcessRpc = Rpc.make(WS_METHODS.serverSignalProcess, {
  payload: ServerSignalProcessInput,
  success: ServerSignalProcessResult,
  error: EnvironmentAuthorizationError,
});

const WsCloudGetRelayClientStatusRpc = Rpc.make(WS_METHODS.cloudGetRelayClientStatus, {
  payload: Schema.Struct({}),
  success: RelayClientStatusSchema,
  error: EnvironmentAuthorizationError,
});

const WsCloudInstallRelayClientRpc = Rpc.make(WS_METHODS.cloudInstallRelayClient, {
  payload: Schema.Struct({}),
  success: RelayClientInstallProgressEventSchema,
  error: Schema.Union([RelayClientInstallFailedError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsServerReportClientActivityRpc = Rpc.make(WS_METHODS.serverReportClientActivity, {
  payload: ClientActivityReportInput,
  error: EnvironmentAuthorizationError,
});

const WsServerReportHostPowerStateRpc = Rpc.make(WS_METHODS.serverReportHostPowerState, {
  payload: HostPowerSnapshot,
  error: EnvironmentAuthorizationError,
});

const WsServerGetBackgroundPolicyRpc = Rpc.make(WS_METHODS.serverGetBackgroundPolicy, {
  payload: Schema.Struct({}),
  success: BackgroundPolicySnapshot,
  error: EnvironmentAuthorizationError,
});

const PullRequestRpcError = Schema.Union([
  PullRequestUnavailableError,
  PullRequestOperationError,
  EnvironmentAuthorizationError,
]);

const WsPullRequestsListRpc = Rpc.make(WS_METHODS.pullRequestsList, {
  payload: PullRequestListInput,
  success: PullRequestListResult,
  error: PullRequestRpcError,
});

/**
 * The line counts for rows already on the page. Its own call because on GitHub the pair costs
 * 40-60% of the listing read that answers everything else on the row, so the rows arrive first
 * and their stats a moment later.
 */
const WsPullRequestsListStatsRpc = Rpc.make(WS_METHODS.pullRequestsListStats, {
  payload: PullRequestListStatsInput,
  success: PullRequestListStatsResult,
  error: PullRequestRpcError,
});

const WsPullRequestsRoutingRpc = Rpc.make(WS_METHODS.pullRequestsRouting, {
  payload: PullRequestRef,
  success: PullRequestRoutingResult,
  error: PullRequestRpcError,
});

const WsPullRequestsRoutingIdentityRpc = Rpc.make(WS_METHODS.pullRequestsRoutingIdentity, {
  payload: PullRequestRoutingIdentityInput,
  success: PullRequestRoutingIdentityResult,
  error: PullRequestRpcError,
});

const WsPullRequestsSummaryRpc = Rpc.make(WS_METHODS.pullRequestsSummary, {
  payload: PullRequestRef,
  success: PullRequestSummary,
  error: PullRequestRpcError,
});

const WsPullRequestsStackRpc = Rpc.make(WS_METHODS.pullRequestsStack, {
  payload: PullRequestRef,
  success: Schema.NullOr(PullRequestStack),
  error: PullRequestRpcError,
});

const WsPullRequestsLinkedThreadsRpc = Rpc.make(WS_METHODS.pullRequestsLinkedThreads, {
  payload: PullRequestRef,
  success: PullRequestLinkedThreadsResult,
  error: PullRequestRpcError,
});

const WsPullRequestsDetailRpc = Rpc.make(WS_METHODS.pullRequestsDetail, {
  payload: PullRequestRef,
  success: PullRequestDetail,
  error: PullRequestRpcError,
});

const WsPullRequestsPreviewRpc = Rpc.make(WS_METHODS.pullRequestsPreview, {
  payload: PullRequestRef,
  success: PullRequestPreview,
  error: PullRequestRpcError,
});

const WsPullRequestsChecksRpc = Rpc.make(WS_METHODS.pullRequestsChecks, {
  payload: PullRequestRef,
  success: Schema.NullOr(PullRequestChecks),
  error: PullRequestRpcError,
});

const WsPullRequestsActivityRpc = Rpc.make(WS_METHODS.pullRequestsActivity, {
  payload: PullRequestRef,
  success: PullRequestActivity,
  error: PullRequestRpcError,
});

const WsPullRequestsReviewGuideRpc = Rpc.make(WS_METHODS.pullRequestsReviewGuide, {
  payload: PullRequestRef,
  success: PullRequestReviewGuideResult,
  error: PullRequestRpcError,
});

const WsPullRequestsGenerateReviewGuideRpc = Rpc.make(WS_METHODS.pullRequestsGenerateReviewGuide, {
  payload: PullRequestRef,
  success: PullRequestReviewGuideResult,
  error: PullRequestRpcError,
});

const WsPullRequestsThreadCommentsRpc = Rpc.make(WS_METHODS.pullRequestsThreadComments, {
  payload: PullRequestThreadCommentsInput,
  success: PullRequestThreadCommentsResult,
  error: PullRequestRpcError,
});

const WsPullRequestsDiffFileContentsRpc = Rpc.make(WS_METHODS.pullRequestsDiffFileContents, {
  payload: PullRequestDiffFileContentsInput,
  success: PullRequestDiffFileContentsResult,
  error: PullRequestRpcError,
});

const WsPullRequestsFilesViewedRpc = Rpc.make(WS_METHODS.pullRequestsFilesViewed, {
  payload: PullRequestRef,
  success: PullRequestFilesViewedResult,
  error: PullRequestRpcError,
});

const WsPullRequestsSetFilesViewedRpc = Rpc.make(WS_METHODS.pullRequestsSetFilesViewed, {
  payload: PullRequestSetFilesViewedInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsRunActionRpc = Rpc.make(WS_METHODS.pullRequestsRunAction, {
  payload: PullRequestActionInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsUpdateRpc = Rpc.make(WS_METHODS.pullRequestsUpdate, {
  payload: PullRequestUpdateInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsCommentRpc = Rpc.make(WS_METHODS.pullRequestsComment, {
  payload: PullRequestCommentInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsUpdateCommentRpc = Rpc.make(WS_METHODS.pullRequestsUpdateComment, {
  payload: PullRequestCommentUpdateInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsSubmitReviewRpc = Rpc.make(WS_METHODS.pullRequestsSubmitReview, {
  payload: PullRequestSubmitReviewInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsReplyToThreadRpc = Rpc.make(WS_METHODS.pullRequestsReplyToThread, {
  payload: PullRequestThreadReplyInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsSetThreadResolutionRpc = Rpc.make(WS_METHODS.pullRequestsSetThreadResolution, {
  payload: PullRequestThreadResolutionInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsSetReactionRpc = Rpc.make(WS_METHODS.pullRequestsSetReaction, {
  payload: PullRequestReactionInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsInvalidateRpc = Rpc.make(WS_METHODS.pullRequestsInvalidate, {
  payload: PullRequestInvalidateInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsReportStateRpc = Rpc.make(WS_METHODS.pullRequestsReportState, {
  payload: PullRequestReportStateInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsSubscribeRefreshesRpc = Rpc.make(WS_METHODS.pullRequestsSubscribeRefreshes, {
  payload: Schema.Struct({}),
  success: NonNegativeInt,
  error: EnvironmentAuthorizationError,
  stream: true,
});

/**
 * Read on its own rather than as part of the detail: the people who may be asked are only wanted
 * once somebody opens the menu, and reading them with every change request would spend a request
 * per host on a list nobody looked at.
 */
const WsPullRequestsReviewerCandidatesRpc = Rpc.make(WS_METHODS.pullRequestsReviewerCandidates, {
  payload: PullRequestRef,
  success: PullRequestReviewerCandidateList,
  error: PullRequestRpcError,
});

const WsPullRequestsRequestReviewersRpc = Rpc.make(WS_METHODS.pullRequestsRequestReviewers, {
  payload: PullRequestReviewerRequestInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

/** Read when the label menu opens, for the same reason the reviewer candidates are. */
const WsPullRequestsLabelCandidatesRpc = Rpc.make(WS_METHODS.pullRequestsLabelCandidates, {
  payload: PullRequestRef,
  success: PullRequestLabelCandidateList,
  error: PullRequestRpcError,
});

const WsPullRequestsSetLabelsRpc = Rpc.make(WS_METHODS.pullRequestsSetLabels, {
  payload: PullRequestLabelChangeInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsSourceControlLookupRepositoryRpc = Rpc.make(WS_METHODS.sourceControlLookupRepository, {
  payload: SourceControlRepositoryLookupInput,
  success: SourceControlRepositoryInfo,
  error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
});

const WsSourceControlCloneRepositoryRpc = Rpc.make(WS_METHODS.sourceControlCloneRepository, {
  payload: SourceControlCloneRepositoryInput,
  success: SourceControlCloneRepositoryResult,
  error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
});

// Clone-backed project creation. `start` returns once the project exists and
// the clone is running; progress arrives on the subscription.
const WsProjectCloneStartRpc = Rpc.make(WS_METHODS.projectCloneStart, {
  payload: ProjectCloneStartInput,
  success: ProjectCloneStartResult,
  error: Schema.Union([
    SourceControlRepositoryError,
    OrchestrationDispatchCommandError,
    EnvironmentAuthorizationError,
  ]),
});

const WsProjectCloneCancelRpc = Rpc.make(WS_METHODS.projectCloneCancel, {
  payload: ProjectCloneActionInput,
  success: ProjectCloneActionResult,
  error: EnvironmentAuthorizationError,
});

const WsProjectCloneRetryRpc = Rpc.make(WS_METHODS.projectCloneRetry, {
  payload: ProjectCloneActionInput,
  success: ProjectCloneActionResult,
  error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
});

const WsSubscribeProjectClonesRpc = Rpc.make(WS_METHODS.subscribeProjectClones, {
  payload: ProjectCloneSubscribeInput,
  success: ProjectCloneListEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsSourceControlPublishRepositoryRpc = Rpc.make(WS_METHODS.sourceControlPublishRepository, {
  payload: SourceControlPublishRepositoryInput,
  success: SourceControlPublishRepositoryResult,
  error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
});

const WsProjectsSearchEntriesRpc = Rpc.make(WS_METHODS.projectsSearchEntries, {
  payload: ProjectSearchEntriesInput,
  success: ProjectSearchEntriesResult,
  error: Schema.Union([ProjectSearchEntriesError, EnvironmentAuthorizationError]),
});

const WsProjectsSearchContentsRpc = Rpc.make(WS_METHODS.projectsSearchContents, {
  payload: ProjectSearchContentsInput,
  success: ProjectSearchContentsResult,
  error: Schema.Union([ProjectSearchContentsError, EnvironmentAuthorizationError]),
});

const WsProjectsListEntriesRpc = Rpc.make(WS_METHODS.projectsListEntries, {
  payload: ProjectListEntriesInput,
  success: ProjectListEntriesResult,
  error: Schema.Union([ProjectListEntriesError, EnvironmentAuthorizationError]),
});

const WsProjectsReadFileRpc = Rpc.make(WS_METHODS.projectsReadFile, {
  payload: ProjectReadFileInput,
  success: ProjectReadFileResult,
  error: Schema.Union([ProjectReadFileError, EnvironmentAuthorizationError]),
});

const WsProjectsWriteFileRpc = Rpc.make(WS_METHODS.projectsWriteFile, {
  payload: ProjectSaveFileInput,
  success: ProjectWriteFileResult,
  error: Schema.Union([ProjectWriteFileError, EnvironmentAuthorizationError]),
});

const WsProjectsChangeEntryRpc = Rpc.make(WS_METHODS.projectsChangeEntry, {
  payload: ProjectChangeEntryInput,
  success: ProjectChangeEntryResult,
  error: Schema.Union([ProjectChangeEntryError, EnvironmentAuthorizationError]),
});

const WsProjectsMutateRpc = Rpc.make(WS_METHODS.projectsMutate, {
  payload: ProjectMutation,
  success: Project,
  error: Schema.Union([ProjectMutationError, EnvironmentAuthorizationError]),
});

// Finds or creates the Scratch project rooted at ServerConfig.scratchWorkspaceRoot.
const WsProjectsEnsureScratchRpc = Rpc.make(WS_METHODS.projectsEnsureScratch, {
  payload: Schema.Struct({}),
  success: ProjectEnsureScratchResult,
  error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
});

// Makes a folder under ServerConfig.newProjectsRoot with a first commit, then the project.
const WsProjectsCreateNewRpc = Rpc.make(WS_METHODS.projectsCreateNew, {
  payload: ProjectCreateNewInput,
  success: ProjectCreateNewResult,
  error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
});

const WsShellOpenInEditorRpc = Rpc.make(WS_METHODS.shellOpenInEditor, {
  payload: LaunchEditorInput,
  error: Schema.Union([ExternalLauncherError, EnvironmentAuthorizationError]),
});

const WsShellMacAppStatusRpc = Rpc.make(WS_METHODS.shellMacAppStatus, {
  payload: MacAppInput,
  success: MacAppStatus,
  error: Schema.Union([MacAppError, EnvironmentAuthorizationError]),
});

const WsShellOpenMacAppRpc = Rpc.make(WS_METHODS.shellOpenMacApp, {
  payload: MacAppInput,
  success: Schema.Struct({}),
  error: Schema.Union([MacAppError, EnvironmentAuthorizationError]),
});

const WsFilesystemGetMetadataRpc = Rpc.make(WS_METHODS.filesystemGetMetadata, {
  payload: FilesystemGetMetadataInput,
  success: FilesystemGetMetadataResult,
  error: EnvironmentAuthorizationError,
});

const WsFilesystemBrowseRpc = Rpc.make(WS_METHODS.filesystemBrowse, {
  payload: FilesystemBrowseInput,
  success: FilesystemBrowseResult,
  error: Schema.Union([FilesystemBrowseError, EnvironmentAuthorizationError]),
});

const WsClaudeRcSessionsRpc = Rpc.make(WS_METHODS.claudeRcSessions, {
  payload: Schema.Struct({}),
  success: ClaudeRcSessions,
  error: Schema.Union([ClaudeRcError, EnvironmentAuthorizationError]),
});
const WsClaudeRcWatchRpc = Rpc.make(WS_METHODS.claudeRcWatch, {
  payload: ClaudeRcSelection,
  success: ClaudeRcEvent,
  stream: true,
  error: Schema.Union([ClaudeRcError, EnvironmentAuthorizationError]),
});
const WsClaudeRcCommandRpc = Rpc.make(WS_METHODS.claudeRcCommand, {
  payload: ClaudeRcCommand,
  success: Schema.Void,
  error: Schema.Union([ClaudeRcError, EnvironmentAuthorizationError]),
});

const WsTerminalHandoffStatusRpc = Rpc.make(WS_METHODS.terminalHandoffStatus, {
  payload: TerminalHandoffInput,
  success: TerminalHandoffStatus,
  stream: true,
  error: Schema.Union([TerminalHandoffError, EnvironmentAuthorizationError]),
});
const WsTerminalHandoffOpenRpc = Rpc.make(WS_METHODS.terminalHandoffOpen, {
  payload: TerminalHandoffInput,
  success: Schema.Void,
  error: Schema.Union([TerminalHandoffError, EnvironmentAuthorizationError]),
});
const WsTerminalHandoffReturnRpc = Rpc.make(WS_METHODS.terminalHandoffReturn, {
  payload: TerminalHandoffInput,
  success: Schema.Void,
  error: Schema.Union([TerminalHandoffError, EnvironmentAuthorizationError]),
});

const WsNativeSessionsDiscoverRpc = Rpc.make(WS_METHODS.nativeSessionsDiscover, {
  payload: NativeSessionDiscoverInput,
  success: NativeSessionDiscoverResult,
  error: Schema.Union([NativeSessionError, EnvironmentAuthorizationError]),
});
const WsNativeSessionsPreviewRpc = Rpc.make(WS_METHODS.nativeSessionsPreview, {
  payload: NativeSessionSelectionInput,
  success: NativeSessionPreviewResult,
  error: Schema.Union([NativeSessionError, EnvironmentAuthorizationError]),
});
const WsNativeSessionsOpenRpc = Rpc.make(WS_METHODS.nativeSessionsOpen, {
  payload: NativeSessionOpenInput,
  success: NativeSessionOpenResult,
  error: Schema.Union([NativeSessionError, EnvironmentAuthorizationError]),
});

const WsAgentSessionsScanRpc = Rpc.make(WS_METHODS.agentSessionsScan, {
  payload: AgentSessionScanInput,
  success: AgentSessionScanResult,
  error: Schema.Union([AgentSessionScanError, EnvironmentAuthorizationError]),
});

const WsAgentSessionsImportRpc = Rpc.make(WS_METHODS.agentSessionsImport, {
  payload: AgentSessionImportInput,
  success: AgentSessionImportResult,
  error: Schema.Union([
    AgentSessionImportProjectChangedError,
    AgentSessionImportProjectNotFoundError,
    AgentSessionScanError,
    EnvironmentAuthorizationError,
  ]),
});

const WsThreadAppearanceSetRpc = Rpc.make(WS_METHODS.threadAppearanceSet, {
  payload: ThreadAppearanceCommand,
  error: Schema.Union([ThreadAppearanceError, EnvironmentAuthorizationError]),
});

const WsAssetsCreateUrlRpc = Rpc.make(WS_METHODS.assetsCreateUrl, {
  payload: AssetCreateUrlInput,
  success: AssetCreateUrlResult,
  error: Schema.Union([AssetAccessError, EnvironmentAuthorizationError]),
});

const WsAssetsCreateUrlsRpc = Rpc.make(WS_METHODS.assetsCreateUrls, {
  payload: AssetCreateUrlsInput,
  success: AssetCreateUrlsResult,
  error: EnvironmentAuthorizationError,
});

const WsAssetsPersistChatAttachmentsRpc = Rpc.make(WS_METHODS.assetsPersistChatAttachments, {
  payload: PersistChatAttachmentsInput,
  success: PersistChatAttachmentsResult,
  error: Schema.Union([PersistChatAttachmentsError, EnvironmentAuthorizationError]),
});

const WsAttachmentsCreateUploadUrlRpc = Rpc.make(WS_METHODS.attachmentsCreateUploadUrl, {
  payload: AttachmentCreateUploadUrlInput,
  success: AttachmentCreateUploadUrlResult,
  error: Schema.Union([AttachmentUploadSigningKeyError, EnvironmentAuthorizationError]),
});

const WsAttachmentsDeleteRpc = Rpc.make(WS_METHODS.attachmentsDelete, {
  payload: AttachmentDeleteInput,
  error: EnvironmentAuthorizationError,
});

const WsMcpAppsCallToolRpc = Rpc.make(WS_METHODS.mcpAppsCallTool, {
  payload: McpAppCallToolInput,
  success: McpAppCallToolResult,
  error: Schema.Union([McpAppRequestError, EnvironmentAuthorizationError]),
});

const WsMcpAppsToolInfoRpc = Rpc.make(WS_METHODS.mcpAppsToolInfo, {
  payload: McpAppToolInfoInput,
  success: McpAppToolInfo,
  error: Schema.Union([McpAppRequestError, EnvironmentAuthorizationError]),
});

const WsMcpAppsUpdateModelContextRpc = Rpc.make(WS_METHODS.mcpAppsUpdateModelContext, {
  payload: McpAppUpdateModelContextInput,
  error: Schema.Union([McpAppRequestError, EnvironmentAuthorizationError]),
});

const WsMcpAppsReadResourceRpc = Rpc.make(WS_METHODS.mcpAppsReadResource, {
  payload: McpAppReadResourceInput,
  success: McpAppReadResourceResult,
  error: Schema.Union([McpAppRequestError, EnvironmentAuthorizationError]),
});

const WsProviderUploadFeedbackRpc = Rpc.make(WS_METHODS.providerUploadFeedback, {
  payload: ProviderUploadFeedbackInput,
  success: ProviderUploadFeedbackResult,
  error: Schema.Union([ProviderUploadFeedbackError, EnvironmentAuthorizationError]),
});

const WsHarnessDefaultsSubscribeRpc = Rpc.make(WS_METHODS.harnessDefaultsSubscribe, {
  payload: Schema.Struct({}),
  success: HarnessDefaultsState,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsHarnessDefaultsUpdateRpc = Rpc.make(WS_METHODS.harnessDefaultsUpdate, {
  payload: HarnessDefaultsPatch,
  error: Schema.Union([HarnessDefaultsError, EnvironmentAuthorizationError]),
});

const WsOutsideAgentsSubscribeRpc = Rpc.make(WS_METHODS.outsideAgentsSubscribe, {
  payload: Schema.Struct({}),
  success: OutsideAgentsState,
  error: Schema.Union([OutsideAgentsError, EnvironmentAuthorizationError]),
  stream: true,
});
const WsOutsideAgentsCommandRpc = Rpc.make(WS_METHODS.outsideAgentsCommand, {
  payload: OutsideAgentsCommand,
  success: OutsideAgentsState,
  error: Schema.Union([OutsideAgentsError, EnvironmentAuthorizationError]),
});

const WsDraftsSubscribeRpc = Rpc.make(WS_METHODS.draftsSubscribe, {
  payload: Schema.Struct({}),
  success: DraftFrame,
  error: Schema.Union([DraftSyncError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsDraftsWriteRpc = Rpc.make(WS_METHODS.draftsWrite, {
  payload: WriteDraft,
  success: Schema.Boolean,
  error: Schema.Union([DraftSyncError, EnvironmentAuthorizationError]),
});

const WsComposerPersonalWordsRpc = Rpc.make(WS_METHODS.composerPersonalWords, {
  payload: Schema.Struct({ preview: Schema.optionalKey(Schema.Boolean) }),
  success: ComposerPersonalWords,
  error: Schema.Union([DraftSyncError, EnvironmentAuthorizationError]),
});

const WsNotesSubscribeRpc = Rpc.make(WS_METHODS.notesSubscribe, {
  payload: Schema.Struct({}),
  success: NotesState,
  error: Schema.Union([NotesError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsNotesMutateRpc = Rpc.make(WS_METHODS.notesMutate, {
  payload: NoteOperation,
  error: Schema.Union([NotesError, EnvironmentAuthorizationError]),
});

const WsSubagentRankingsSubscribeRpc = Rpc.make(WS_METHODS.subagentRankingsSubscribe, {
  payload: Schema.Struct({}),
  success: SubagentRankingsSnapshot,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsSubagentRankingsToggleThumbRpc = Rpc.make(WS_METHODS.subagentRankingsToggleThumb, {
  payload: SubagentRankingsThumbInput,
  error: Schema.Union([SubagentRankingsError, EnvironmentAuthorizationError]),
});

const WsTeamBoardSubscribeRpc = Rpc.make(WS_METHODS.teamBoardSubscribe, {
  payload: TeamBoardSubscribeInput,
  success: TeamBoardSnapshot,
  error: Schema.Union([TeamBoardError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsTeamBoardPostRpc = Rpc.make(WS_METHODS.teamBoardPost, {
  payload: TeamBoardPostInput,
  error: Schema.Union([TeamBoardError, EnvironmentAuthorizationError]),
});

const WsThreadLinksCommandRpc = Rpc.make(WS_METHODS.threadLinksCommand, {
  payload: ThreadLinkCommand,
  error: Schema.Union([ThreadLinkError, EnvironmentAuthorizationError]),
});

const WsThreadLinksRemoteRpc = Rpc.make(WS_METHODS.threadLinksRemote, {
  payload: ThreadRemoteLinkCommand,
  success: ThreadRemoteLinkResult,
  error: Schema.Union([ThreadLinkError, EnvironmentAuthorizationError]),
});

const WsThreadLinksEditsRpc = Rpc.make(WS_METHODS.threadLinksEdits, {
  payload: ThreadLinkEditsCommand,
  success: ThreadLinkEditsResult,
  error: Schema.Union([ThreadLinkError, EnvironmentAuthorizationError]),
});

const WsOverviewNeedsYouRpc = Rpc.make(WS_METHODS.overviewNeedsYou, {
  payload: NeedsYouInput,
  success: NeedsYouSnapshot,
  error: Schema.Union([NeedsYouError, EnvironmentAuthorizationError]),
});

const WsOverviewGetSummaryRpc = Rpc.make(WS_METHODS.overviewGetSummary, {
  payload: OverviewSummaryInput,
  success: OverviewSummary,
  error: EnvironmentAuthorizationError,
});
const WsSharedSkillsListRpc = Rpc.make(WS_METHODS.sharedSkillsList, {
  payload: Schema.Struct({}),
  success: SharedSkillsList,
  error: Schema.Union([SharedSkillsError, EnvironmentAuthorizationError]),
});

const WsSharedSkillsCommandRpc = Rpc.make(WS_METHODS.sharedSkillsCommand, {
  payload: SharedSkillsCommand,
  success: SharedSkillsList,
  error: Schema.Union([SharedSkillsError, EnvironmentAuthorizationError]),
});

const WsWorkflowsSubscribeRpc = Rpc.make(WS_METHODS.workflowsSubscribe, {
  payload: Schema.Struct({ leadThreadId: Schema.optionalKey(ThreadId) }),
  success: WorkflowsState,
  error: Schema.Union([EnvironmentAuthorizationError, WorkflowsError]),
  stream: true,
});

const WsWorkflowsMutateRpc = Rpc.make(WS_METHODS.workflowsMutate, {
  payload: WorkflowOperation,
  error: Schema.Union([WorkflowsError, EnvironmentAuthorizationError]),
});

const WsWorkflowsCompileRpc = Rpc.make(WS_METHODS.workflowsCompile, {
  payload: WorkflowCompileRequest,
  success: WorkflowCompileResult,
  error: Schema.Union([WorkflowsError, EnvironmentAuthorizationError]),
});

const WsWorkflowsStartRpc = Rpc.make(WS_METHODS.workflowsStart, {
  payload: WorkflowStartRequest,
  success: WorkflowStartResult,
  error: Schema.Union([WorkflowsError, EnvironmentAuthorizationError]),
});

const WsBotsSubscribeRpc = Rpc.make(WS_METHODS.botsSubscribe, {
  payload: Schema.Struct({}),
  success: BotsState,
  error: Schema.Union([EnvironmentAuthorizationError, BotsError]),
  stream: true,
});

const WsBotsMutateRpc = Rpc.make(WS_METHODS.botsMutate, {
  payload: BotOperation,
  success: BotOperationResult,
  error: Schema.Union([BotsError, EnvironmentAuthorizationError]),
});

const WsSideChatOpenRpc = Rpc.make(WS_METHODS.sideChatOpen, {
  payload: SideChatOpenInput,
  success: SideChatState,
  error: Schema.Union([SideChatError, EnvironmentAuthorizationError]),
});

const WsSideChatSendRpc = Rpc.make(WS_METHODS.sideChatSend, {
  payload: SideChatSendInput,
  error: Schema.Union([SideChatError, EnvironmentAuthorizationError]),
});

const WsSideChatCloseRpc = Rpc.make(WS_METHODS.sideChatClose, {
  payload: SideChatRefInput,
  error: Schema.Union([SideChatError, EnvironmentAuthorizationError]),
});

const WsSideChatSubscribeRpc = Rpc.make(WS_METHODS.sideChatSubscribe, {
  payload: SideChatSubscribeInput,
  success: SideChatStreamValue,
  error: Schema.Union([SideChatError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsSubscribeVcsStatusRpc = Rpc.make(WS_METHODS.subscribeVcsStatus, {
  payload: VcsStatusSubscriptionInput,
  success: VcsStatusStreamEvent,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsVcsPullRpc = Rpc.make(WS_METHODS.vcsPull, {
  payload: VcsPullInput,
  success: VcsPullResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsRefreshStatusRpc = Rpc.make(WS_METHODS.vcsRefreshStatus, {
  payload: VcsStatusInput,
  success: VcsStatusResult,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
});

const WsSubscribeWorktreeSetupRpc = Rpc.make(WS_METHODS.subscribeWorktreeSetup, {
  payload: WorktreeSetupSubscribeInput,
  success: WorktreeSetupStreamEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsWorktreeSetupCancelRpc = Rpc.make(WS_METHODS.worktreeSetupCancel, {
  payload: WorktreeSetupCancelInput,
  success: WorktreeSetupCancelResult,
  error: EnvironmentAuthorizationError,
});

const WsGitRunStackedActionRpc = Rpc.make(WS_METHODS.gitRunStackedAction, {
  payload: GitRunStackedActionInput,
  success: GitActionProgressEvent,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsGitResolvePullRequestRpc = Rpc.make(WS_METHODS.gitResolvePullRequest, {
  payload: GitPullRequestRefInput,
  success: GitResolvePullRequestResult,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
});

const WsGitPreparePullRequestThreadRpc = Rpc.make(WS_METHODS.gitPreparePullRequestThread, {
  payload: GitPreparePullRequestThreadInput,
  success: GitPreparePullRequestThreadResult,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
});

const WsVcsListRefsRpc = Rpc.make(WS_METHODS.vcsListRefs, {
  payload: VcsListRefsInput,
  success: VcsListRefsResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsCreateWorktreeRpc = Rpc.make(WS_METHODS.vcsCreateWorktree, {
  payload: VcsCreateWorktreeInput,
  success: VcsCreateWorktreeResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsRemoveWorktreeRpc = Rpc.make(WS_METHODS.vcsRemoveWorktree, {
  payload: VcsRemoveWorktreeInput,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsCreateRefRpc = Rpc.make(WS_METHODS.vcsCreateRef, {
  payload: VcsCreateRefInput,
  success: VcsCreateRefResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsSwitchRefRpc = Rpc.make(WS_METHODS.vcsSwitchRef, {
  payload: VcsSwitchRefInput,
  success: VcsSwitchRefResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsUndoCommitRpc = Rpc.make(WS_METHODS.vcsUndoCommit, {
  payload: VcsUndoCommitInput,
  success: VcsUndoCommitResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsInitRpc = Rpc.make(WS_METHODS.vcsInit, {
  payload: VcsInitInput,
  error: Schema.Union([VcsError, EnvironmentAuthorizationError]),
});

/**
 * Ephemeral live diff preview for compact/mobile surfaces.
 * Not the persisted T3 Review model. Future review sessions should use
 * review.open* + review.getSnapshot.
 */
const WsReviewGetDiffPreviewRpc = Rpc.make(WS_METHODS.reviewGetDiffPreview, {
  payload: ReviewDiffPreviewInput,
  success: ReviewDiffPreviewResult,
  error: Schema.Union([ReviewDiffPreviewError, EnvironmentAuthorizationError]),
});

const WsReviewGetDiffFileContentsRpc = Rpc.make(WS_METHODS.reviewGetDiffFileContents, {
  payload: ReviewDiffFileContentsInput,
  success: ReviewDiffFileContentsResult,
  error: Schema.Union([ReviewDiffPreviewError, EnvironmentAuthorizationError]),
});

const WsTerminalOpenRpc = Rpc.make(WS_METHODS.terminalOpen, {
  payload: TerminalOpenInput,
  success: TerminalSessionSnapshot,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

const WsTerminalAttachRpc = Rpc.make(WS_METHODS.terminalAttach, {
  payload: TerminalAttachInput,
  success: TerminalAttachStreamEvent,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsTerminalObserveRpc = Rpc.make(WS_METHODS.terminalObserve, {
  payload: TerminalObserveInput,
  success: TerminalAttachStreamEvent,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsTerminalWriteRpc = Rpc.make(WS_METHODS.terminalWrite, {
  payload: TerminalWriteInput,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

const WsTerminalResizeRpc = Rpc.make(WS_METHODS.terminalResize, {
  payload: TerminalResizeInput,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

const WsTerminalClearRpc = Rpc.make(WS_METHODS.terminalClear, {
  payload: TerminalClearInput,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

const WsTerminalRestartRpc = Rpc.make(WS_METHODS.terminalRestart, {
  payload: TerminalRestartInput,
  success: TerminalSessionSnapshot,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

const WsTerminalCloseRpc = Rpc.make(WS_METHODS.terminalClose, {
  payload: TerminalCloseInput,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

const WsPreviewOpenRpc = Rpc.make(WS_METHODS.previewOpen, {
  payload: PreviewOpenInput,
  success: PreviewSessionSnapshot,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsPreviewNavigateRpc = Rpc.make(WS_METHODS.previewNavigate, {
  payload: PreviewNavigateInput,
  success: PreviewSessionSnapshot,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsPreviewResizeRpc = Rpc.make(WS_METHODS.previewResize, {
  payload: PreviewResizeInput,
  success: PreviewSessionSnapshot,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsPreviewAdjustRpc = Rpc.make(WS_METHODS.previewAdjust, {
  payload: PreviewAdjustInput,
  success: PreviewSessionSnapshot,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsPreviewRefreshRpc = Rpc.make(WS_METHODS.previewRefresh, {
  payload: PreviewRefreshInput,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsPreviewCloseRpc = Rpc.make(WS_METHODS.previewClose, {
  payload: PreviewCloseInput,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsPreviewListRpc = Rpc.make(WS_METHODS.previewList, {
  payload: PreviewListInput,
  success: PreviewListResult,
  error: EnvironmentAuthorizationError,
});

const WsPreviewClearProfileRpc = Rpc.make(WS_METHODS.previewClearProfile, {
  payload: PreviewClearProfileInput,
  error: Schema.Union([PreviewClearProfileError, EnvironmentAuthorizationError]),
});

const WsPreviewReportProfilesRpc = Rpc.make(WS_METHODS.previewReportProfiles, {
  payload: PreviewReportProfilesInput,
  error: EnvironmentAuthorizationError,
});

const WsPreviewReportStatusRpc = Rpc.make(WS_METHODS.previewReportStatus, {
  payload: PreviewReportStatusInput,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsSubscribePreviewEventsRpc = Rpc.make(WS_METHODS.subscribePreviewEvents, {
  payload: Schema.Struct({}),
  success: PreviewEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsSubscribeDiscoveredLocalServersRpc = Rpc.make(WS_METHODS.subscribeDiscoveredLocalServers, {
  payload: Schema.Struct({
    configuredUrls: Schema.optional(ConfiguredLocalServerUrls),
  }),
  success: DiscoveredLocalServerList,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsComputerStatusRpc = Rpc.make(WS_METHODS.computerStatus, {
  payload: Schema.Struct({}),
  success: ComputerUseStatus,
  error: Schema.Union([ComputerUseError, EnvironmentAuthorizationError]),
});
const WsComputerStopRpc = Rpc.make(WS_METHODS.computerStop, {
  payload: Schema.Struct({}),
  success: ComputerUseStatus,
  error: Schema.Union([ComputerUseError, EnvironmentAuthorizationError]),
});
const WsComputerResumeRpc = Rpc.make(WS_METHODS.computerResume, {
  payload: Schema.Struct({}),
  success: ComputerUseStatus,
  error: Schema.Union([ComputerUseError, EnvironmentAuthorizationError]),
});
const WsComputerSetupRpc = Rpc.make(WS_METHODS.computerSetup, {
  payload: Schema.Struct({}),
  success: ComputerUseStatus,
  error: Schema.Union([ComputerUseError, EnvironmentAuthorizationError]),
});
const WsComputerSubscribeRpc = Rpc.make(WS_METHODS.subscribeComputerUse, {
  payload: Schema.Struct({}),
  success: ComputerUseStatus,
  error: Schema.Union([ComputerUseError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsDeviceTestHostRpc = Rpc.make(WS_METHODS.deviceTestHost, {
  payload: SshDeviceHostConfig,
  success: DeviceHostSummary,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceListRpc = Rpc.make(WS_METHODS.deviceList, {
  payload: DeviceListInput,
  success: DeviceServiceState,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceConfigureRpc = Rpc.make(WS_METHODS.deviceConfigure, {
  payload: DeviceConfigureInput,
  success: DeviceServiceState,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceOpenRpc = Rpc.make(WS_METHODS.deviceOpen, {
  payload: DeviceOpenInput,
  success: DeviceSession,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceCloseRpc = Rpc.make(WS_METHODS.deviceClose, {
  payload: DeviceCloseInput,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceShutdownRpc = Rpc.make(WS_METHODS.deviceShutdown, {
  payload: DeviceShutdownInput,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceDetailRpc = Rpc.make(WS_METHODS.deviceDetail, {
  payload: DeviceDetailInput,
  success: DeviceDetail,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceActionRpc = Rpc.make(WS_METHODS.deviceAction, {
  payload: DeviceActionInput,
  success: DeviceDetail,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsSubscribeDeviceStateRpc = Rpc.make(WS_METHODS.subscribeDeviceState, {
  payload: Schema.Struct({}),
  success: DeviceServiceState,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsOrchestrationV2DispatchCommandRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
  payload: OrchestrationV2RpcSchemas.dispatchCommand.input,
  success: OrchestrationV2RpcSchemas.dispatchCommand.output,
  error: Schema.Union([OrchestrationV2DispatchCommandError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetTurnDiffRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.getTurnDiff, {
  payload: OrchestrationV2RpcSchemas.getTurnDiff.input,
  success: OrchestrationV2RpcSchemas.getTurnDiff.output,
  error: Schema.Union([OrchestrationGetTurnDiffError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetFullThreadDiffRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff,
  {
    payload: OrchestrationV2RpcSchemas.getFullThreadDiff.input,
    success: OrchestrationV2RpcSchemas.getFullThreadDiff.output,
    error: Schema.Union([OrchestrationGetFullThreadDiffError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2SearchThreadRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.searchThread, {
  payload: OrchestrationV2SearchThreadInput,
  success: OrchestrationV2SearchThreadResult,
  error: Schema.Union([OrchestrationV2SearchThreadError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2SearchThreadStreamRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.searchThreadStream,
  {
    payload: OrchestrationV2SearchThreadInput,
    success: OrchestrationV2SearchThreadResult,
    error: Schema.Union([OrchestrationV2SearchThreadError, EnvironmentAuthorizationError]),
    stream: true,
  },
);

const WsSearchIndexStatusRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.searchIndexStatus, {
  payload: Schema.Struct({}),
  success: ThreadSearchStatus,
  error: Schema.Union([OrchestrationSearchThreadsError, EnvironmentAuthorizationError]),
});
const WsRebuildSearchIndexRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.rebuildSearchIndex, {
  payload: Schema.Struct({}),
  success: Schema.Void,
  error: Schema.Union([OrchestrationSearchThreadsError, EnvironmentAuthorizationError]),
});

const WsSearchThreadsStreamRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.searchThreadsStream, {
  payload: OrchestrationSearchThreadsInput,
  success: OrchestrationSearchThreadsResult,
  error: Schema.Union([OrchestrationSearchThreadsError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsOrchestrationV2SearchThreadsRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.searchThreads, {
  payload: OrchestrationSearchThreadsInput,
  success: OrchestrationSearchThreadsResult,
  error: Schema.Union([OrchestrationSearchThreadsError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetArchivedShellSnapshotRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot,
  {
    payload: OrchestrationV2RpcSchemas.getArchivedShellSnapshot.input,
    success: OrchestrationV2RpcSchemas.getArchivedShellSnapshot.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetThreadCatchUpRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getThreadCatchUp,
  {
    payload: OrchestrationV2RpcSchemas.getThreadCatchUp.input,
    success: OrchestrationV2RpcSchemas.getThreadCatchUp.output,
    error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetThreadShellRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.getThreadShell, {
  payload: OrchestrationV2RpcSchemas.getThreadShell.input,
  success: OrchestrationV2RpcSchemas.getThreadShell.output,
  error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetThreadFamilyRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
  payload: OrchestrationV2RpcSchemas.getThreadFamily.input,
  success: OrchestrationV2RpcSchemas.getThreadFamily.output,
  error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetWorktreeThreadIdsRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds,
  {
    payload: OrchestrationV2RpcSchemas.getWorktreeThreadIds.input,
    success: OrchestrationV2RpcSchemas.getWorktreeThreadIds.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetThreadProjectionRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
  {
    payload: OrchestrationV2RpcSchemas.getThreadProjection.input,
    success: OrchestrationV2RpcSchemas.getThreadProjection.output,
    error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2StopMonitorRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.stopMonitor, {
  payload: Schema.Struct({ threadId: ThreadId, monitorId: TrimmedNonEmptyString }),
  success: MonitorStopResult,
  error: Schema.Union([MonitorError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2SubscribeMonitorsRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.subscribeMonitors,
  {
    payload: Schema.Struct({ threadId: ThreadId }),
    success: Schema.Array(MonitorInfo),
    error: EnvironmentAuthorizationError,
    stream: true,
  },
);

const WsOrchestrationV2StopWorkflowRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.stopWorkflow, {
  payload: OrchestrationV2RpcSchemas.stopWorkflow.input,
  success: OrchestrationV2RpcSchemas.stopWorkflow.output,
  error: Schema.Union([OrchestrationV2StopWorkflowError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2BackgroundToolCallRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.backgroundToolCall,
  {
    payload: OrchestrationV2RpcSchemas.backgroundToolCall.input,
    success: OrchestrationV2RpcSchemas.backgroundToolCall.output,
    error: Schema.Union([OrchestrationV2BackgroundToolCallError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetWorkflowScriptRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getWorkflowScript,
  {
    payload: OrchestrationV2RpcSchemas.getWorkflowScript.input,
    success: OrchestrationV2RpcSchemas.getWorkflowScript.output,
    error: Schema.Union([OrchestrationGetWorkflowScriptError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetTurnItemRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.getTurnItem, {
  payload: OrchestrationV2RpcSchemas.getTurnItem.input,
  success: OrchestrationV2RpcSchemas.getTurnItem.output,
  error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2LaunchThreadRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.launchThread, {
  payload: OrchestrationV2RpcSchemas.launchThread.input,
  success: OrchestrationV2RpcSchemas.launchThread.output,
  error: Schema.Union([OrchestrationV2ThreadLaunchError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2StartSubagentRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.startSubagent, {
  payload: OrchestrationV2RpcSchemas.startSubagent.input,
  success: OrchestrationV2RpcSchemas.startSubagent.output,
  error: Schema.Union([OrchestrationV2StartSubagentError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2SubagentTakeoverSourcesRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.subagentTakeoverSources,
  {
    payload: OrchestrationV2RpcSchemas.subagentTakeoverSources.input,
    success: OrchestrationV2RpcSchemas.subagentTakeoverSources.output,
    error: Schema.Union([OrchestrationV2TakeOverSubagentsError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2TakeOverSubagentsRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.takeOverSubagents,
  {
    payload: OrchestrationV2RpcSchemas.takeOverSubagents.input,
    success: OrchestrationV2RpcSchemas.takeOverSubagents.output,
    error: Schema.Union([OrchestrationV2TakeOverSubagentsError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2SubscribeArchivedShellRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.subscribeArchivedShell,
  {
    payload: OrchestrationV2RpcSchemas.subscribeArchivedShell.input,
    success: OrchestrationV2RpcSchemas.subscribeArchivedShell.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
    stream: true,
  },
);

const WsOrchestrationV2SubscribeShellRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.subscribeShell, {
  payload: OrchestrationV2RpcSchemas.subscribeShell.input,
  success: OrchestrationV2RpcSchemas.subscribeShell.output,
  error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsOrchestrationV2SubscribeThreadRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.subscribeThread, {
  payload: OrchestrationV2RpcSchemas.subscribeThread.input,
  success: OrchestrationV2RpcSchemas.subscribeThread.output,
  error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsOrchestrationV2SubscribeCommandOutputRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput,
  {
    payload: OrchestrationV2RpcSchemas.subscribeCommandOutput.input,
    success: OrchestrationV2RpcSchemas.subscribeCommandOutput.output,
    error: Schema.Union([OrchestrationV2CommandOutputError, EnvironmentAuthorizationError]),
    stream: true,
  },
);

const WsSubscribeTerminalEventsRpc = Rpc.make(WS_METHODS.subscribeTerminalEvents, {
  payload: Schema.Struct({}),
  success: TerminalEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsSubscribeTerminalMetadataRpc = Rpc.make(WS_METHODS.subscribeTerminalMetadata, {
  payload: Schema.Struct({}),
  success: TerminalMetadataStreamEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsSubscribeServerConfigRpc = Rpc.make(WS_METHODS.subscribeServerConfig, {
  payload: Schema.Struct({
    /** Understands owner-only tab metadata updates, including empty tabs and icons. */
    chatTabs: Schema.optional(Schema.Boolean),
    /**
     * Whether this client understands `environmentThemesUpdated` events.
     * Already-shipped clients decode the stream against the old event union
     * and would die on an unknown member, so the server emits the theme
     * stream only to subscribers that ask for it. Absent on old clients;
     * dropped by old servers.
     */
    environmentThemes: Schema.optional(Schema.Boolean),
    /** Whether this client understands `usageLimitSourcesUpdated` events. */
    usageLimitSources: Schema.optional(Schema.Boolean),
    /**
     * Whether this client answers `/usage-limits` itself. The server injects
     * that command into provider catalogs only for such clients; an older
     * client would send it to the provider as an ordinary prompt.
     */
    usageLimitsCommand: Schema.optional(Schema.Boolean),
    /** Accept workspace catalog inheritance and provider-status deltas on this subscription. */
    compactProviders: Schema.optional(Schema.Boolean),
    /**
     * With `compactProviders`, a provider-status delta may leave out the
     * models, skills and slash commands this subscription already received.
     */
    reuseProviderCatalogs: Schema.optional(Schema.Boolean),
    /** Reuse unchanged per-workspace catalogs from this subscription's previous provider record. */
    reuseWorkspaceCatalogs: Schema.optional(Schema.Boolean),
    /**
     * With `compactProviders`, the `catalogDigest` of each provider whose catalogs
     * this client still holds from an earlier session. A snapshot leaves out the
     * matching catalogs, and every provider sent carries its digest.
     */
    heldCatalogs: Schema.optional(
      Schema.Array(
        Schema.Struct({ instanceId: ProviderInstanceId, catalogDigest: TrimmedNonEmptyString }),
      ),
    ),
    /**
     * SHA-256 digest of the last `ServerConfig` snapshot this client holds. When it matches the
     * server's current snapshot digest, the server sends a compact `snapshotUnchanged: true`
     * snapshot frame instead of the full config payload.
     */
    knownConfigDigest: Schema.optional(TrimmedNonEmptyString),
  }),
  success: ServerConfigStreamWireEvent,
  error: Schema.Union([KeybindingsConfigError, ServerSettingsError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsSubscribeServerLifecycleRpc = Rpc.make(WS_METHODS.subscribeServerLifecycle, {
  payload: Schema.Struct({}),
  success: ServerLifecycleStreamEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsScheduledTasksListRunsRpc = Rpc.make(WS_METHODS.scheduledTasksListRuns, {
  payload: ScheduledTaskListRunsInput,
  success: ScheduledTaskListRunsResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
});
const WsScheduledTasksPreviewWebhookRpc = Rpc.make(WS_METHODS.scheduledTasksPreviewWebhook, {
  payload: ScheduledTaskPreviewWebhookInput,
  success: ScheduledTaskPreviewWebhookResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksListRpc = Rpc.make(WS_METHODS.scheduledTasksList, {
  payload: ScheduledTaskListInput,
  success: ScheduledTaskListResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
});

/** Streams the full scheduled-task list: one snapshot on subscribe, then a fresh list after every change. */
const WsScheduledTasksSubscribeRpc = Rpc.make(WS_METHODS.scheduledTasksSubscribe, {
  payload: ScheduledTaskListInput,
  success: ScheduledTaskListResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsScheduledTasksUpsertRpc = Rpc.make(WS_METHODS.scheduledTasksUpsert, {
  payload: ScheduledTaskUpsertInput,
  success: ScheduledTaskMutationResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksSetEnabledRpc = Rpc.make(WS_METHODS.scheduledTasksSetEnabled, {
  payload: ScheduledTaskSetEnabledInput,
  success: ScheduledTaskMutationResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksDeleteRpc = Rpc.make(WS_METHODS.scheduledTasksDelete, {
  payload: ScheduledTaskDeleteInput,
  success: ScheduledTaskDeleteResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksRunNowRpc = Rpc.make(WS_METHODS.scheduledTasksRunNow, {
  payload: ScheduledTaskRunNowInput,
  success: ScheduledTaskRunNowResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksRotateWebhookTokenRpc = Rpc.make(
  WS_METHODS.scheduledTasksRotateWebhookToken,
  {
    payload: ScheduledTaskRotateWebhookTokenInput,
    success: ScheduledTaskMutationResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  },
);

const WsApiKeysManageRpc = Rpc.make(WS_METHODS.apiKeysManage, {
  payload: ApiKeyManageInput,
  success: Schema.Array(ApiKeyMetadata),
  error: Schema.Union([ApiKeyError, EnvironmentAuthorizationError]),
});

const WsSecretsAnswerRequestRpc = Rpc.make(WS_METHODS.secretsAnswerRequest, {
  payload: SecretRequestAnswerInput,
  error: Schema.Union([SecretRequestError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksListWebhookDeliveriesRpc = Rpc.make(
  WS_METHODS.scheduledTasksListWebhookDeliveries,
  {
    payload: ScheduledTaskListWebhookDeliveriesInput,
    success: ScheduledTaskListWebhookDeliveriesResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  },
);

const WsScheduledTasksGetWebhookDeliveryRpc = Rpc.make(
  WS_METHODS.scheduledTasksGetWebhookDelivery,
  {
    payload: ScheduledTaskGetWebhookDeliveryInput,
    success: ScheduledTaskGetWebhookDeliveryResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  },
);

const WsSubscribeAuthAccessRpc = Rpc.make(WS_METHODS.subscribeAuthAccess, {
  payload: Schema.Struct({}),
  success: AuthAccessStreamEvent,
  error: Schema.Union([AuthAccessStreamError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsSubscribeBackgroundPolicyRpc = Rpc.make(WS_METHODS.subscribeBackgroundPolicy, {
  payload: Schema.Struct({}),
  success: BackgroundPolicySnapshot,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsSubscribeBusyChatsRpc = Rpc.make(WS_METHODS.subscribeBusyChats, {
  payload: Schema.Struct({}),
  success: BusyChatsSnapshot,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsSubscribeResourceTelemetryRpc = Rpc.make(WS_METHODS.subscribeResourceTelemetry, {
  payload: Schema.Struct({}),
  success: ResourceTelemetrySnapshot,
  error: EnvironmentAuthorizationError,
  stream: true,
});

/**
 * Checks the connection's scopes against the scope each RPC declares, before
 * the handler runs. Every RPC in `WsRpcGroup` carries it, so a handler cannot
 * be added without authorization.
 */
export class RpcScopeAuthorization extends RpcMiddleware.Service<RpcScopeAuthorization>()(
  "t3/contracts/RpcScopeAuthorization",
  { error: EnvironmentAuthorizationError },
) {}

const WsCasualVoiceRpc = Rpc.make(WS_METHODS.casualVoice, {
  payload: CasualVoiceRequest,
  success: CasualVoiceReply,
  error: Schema.Union([CasualVoiceError, EnvironmentAuthorizationError]),
});

const WsModelManagerRequestRpc = Rpc.make(WS_METHODS.modelManagerRequest, {
  payload: ModelManagerRequest,
  success: ModelManagerReply,
  error: Schema.Union([ModelManagerError, EnvironmentAuthorizationError]),
});

const WsChatTabsCommandRpc = Rpc.make(WS_METHODS.chatTabsCommand, {
  payload: ChatTabsCommand,
  error: Schema.Union([ChatTabsError, EnvironmentAuthorizationError]),
});

const WsChatControlsCommandRpc = Rpc.make(WS_METHODS.chatControlsCommand, {
  payload: ChatControlsCommand,
  error: Schema.Union([ChatControlsError, EnvironmentAuthorizationError]),
});

const WsChatControlsFirstSubagentVerdictRpc = Rpc.make(
  WS_METHODS.chatControlsFirstSubagentVerdict,
  {
    payload: FirstSubagentVerdictInput,
    error: Schema.Union([ChatControlsError, EnvironmentAuthorizationError]),
  },
);

// Keep the server handler groups bounded so their requirements remain tractable to infer.
const WsServerOperationsRpcGroup = RpcGroup.make(
  WsServerProbeRpc,
  WsServerGetConfigRpc,
  WsServerGetAgentToolsRpc,
  WsServerRefreshProvidersRpc,
  WsToolsListRpc,
  WsAgentMcpServersRpc,
  WsCheckMcpServerRpc,
  WsServerUpdateProviderRpc,
  WsProviderConsumeResetCreditRpc,
  WsProviderAuthStartRpc,
  WsProviderAuthCompleteRpc,
  WsChatGptReconnectProfileRpc,
  WsChatGptImportProfileRpc,
  WsChatGptHandoffSubscribeRpc,
  WsCodexAuthCallbackSubscribeRpc,
  WsProviderAuthRespondRpc,
  WsProviderAuthCancelRpc,
  WsProviderAuthLogoutRpc,
  WsProviderAuthSubscribeRpc,
  WsProviderInstallStartRpc,
  WsProviderInstallCancelRpc,
  WsProviderInstallSubscribeRpc,
  WsProviderInstallRemoveRpc,
  WsServerUpdateServerRpc,
  WsServerUpdateServerWithProgressRpc,
  WsServerCommitDesktopUpdateRpc,
  WsServerUpsertKeybindingRpc,
  WsServerRemoveKeybindingRpc,
  WsServerRunStorageCleanupRpc,
  WsServerGetStorageCleanupReportRpc,
  WsServerGetStorageUseRpc,
  WsServerGetSettingsRpc,
  WsServerGetXPostPreviewRpc,
  WsServerGetBenchmarkFeedRpc,
  WsServerRecordAutoModelFeedbackRpc,
  WsServerDecideAutoModelTaskRpc,
  WsServerPrepareAutoModelRpc,
  WsServerGetAutoModelReportRpc,
  WsServerUpdateSettingsRpc,
  WsServerReplaceProviderCredentialRpc,
  WsServerDiscoverSourceControlRpc,
  WsServerSearchAcpRegistryRpc,
  WsServerPrepareAcpRegistryAgentRpc,
  WsChatTabsCommandRpc,
  WsChatControlsCommandRpc,
  WsChatControlsFirstSubagentVerdictRpc,
  WsCasualVoiceRpc,
  WsModelManagerRequestRpc,
  WsServerUninstallAcpRegistryManagedBinaryRpc,
  WsServerAcceptAcpRegistryUrlAuthRpc,
  WsServerListAcpRegistrySessionsRpc,
  WsServerImportAcpRegistrySessionRpc,
  WsServerDeleteAcpRegistrySessionRpc,
  WsServerListAcpRegistryProvidersRpc,
  WsServerSetAcpRegistryProviderRpc,
  WsServerDisableAcpRegistryProviderRpc,
  WsServerLogoutAcpRegistryRpc,
  WsServerGetTraceDiagnosticsRpc,
  WsServerGetProcessDiagnosticsRpc,
  WsServerGetHostResourcesRpc,
  WsServerGetProcessResourceHistoryRpc,
  WsServerGetResourceTelemetryHistoryRpc,
  WsServerRetryResourceTelemetryRpc,
  WsServerCheckOtlpEndpointRpc,
  WsServerGetUsageSummaryRpc,
  WsServerGetUsageContributorsRpc,
  WsServerGetThreadUsageRpc,
  WsServerGetAgentTokenCostRpc,
  WsServerRefreshUsageRatesRpc,
  WsWrappedReadRpc,
  WsServerSignalProcessRpc,
  WsScheduledTasksListRpc,
  WsScheduledTasksListRunsRpc,
  WsScheduledTasksPreviewWebhookRpc,
  WsScheduledTasksSubscribeRpc,
  WsScheduledTasksUpsertRpc,
  WsScheduledTasksSetEnabledRpc,
  WsScheduledTasksDeleteRpc,
  WsScheduledTasksRunNowRpc,
  WsScheduledTasksRotateWebhookTokenRpc,
  WsSecretsAnswerRequestRpc,
  WsApiKeysManageRpc,
  WsE2eDevicesListRpc,
  WsE2eDevicesRemoveRpc,
  WsOwnerPhonesListRpc,
  WsOwnerPhonesRemoveRpc,
  WsOwnerPhonesStartPairingRpc,
  WsOwnerPhonesClaimRpc,
  WsOwnerPhonesSyncRpc,
  WsOwnerPhonesEncryptedOnlyGetRpc,
  WsOwnerPhonesEncryptedOnlySetRpc,
  WsScheduledTasksListWebhookDeliveriesRpc,
  WsScheduledTasksGetWebhookDeliveryRpc,
  WsServerReportClientActivityRpc,
  WsServerReportHostPowerStateRpc,
  WsServerGetBackgroundPolicyRpc,
  WsCloudGetRelayClientStatusRpc,
  WsCloudInstallRelayClientRpc,
);

const WsWorkspaceRpcGroup = RpcGroup.make(
  WsPullRequestsListRpc,
  WsPullRequestsListStatsRpc,
  WsPullRequestsSummaryRpc,
  WsPullRequestsRoutingRpc,
  WsPullRequestsRoutingIdentityRpc,
  WsPullRequestsStackRpc,
  WsPullRequestsLinkedThreadsRpc,
  WsPullRequestsDetailRpc,
  WsPullRequestsPreviewRpc,
  WsPullRequestsChecksRpc,
  WsPullRequestsActivityRpc,
  WsPullRequestsReviewGuideRpc,
  WsPullRequestsGenerateReviewGuideRpc,
  WsPullRequestsThreadCommentsRpc,
  WsPullRequestsDiffFileContentsRpc,
  WsPullRequestsFilesViewedRpc,
  WsPullRequestsSetFilesViewedRpc,
  WsPullRequestsRunActionRpc,
  WsPullRequestsUpdateRpc,
  WsPullRequestsCommentRpc,
  WsPullRequestsUpdateCommentRpc,
  WsPullRequestsSubmitReviewRpc,
  WsPullRequestsReplyToThreadRpc,
  WsPullRequestsSetThreadResolutionRpc,
  WsPullRequestsSetReactionRpc,
  WsPullRequestsInvalidateRpc,
  WsPullRequestsReportStateRpc,
  WsPullRequestsSubscribeRefreshesRpc,
  WsPullRequestsReviewerCandidatesRpc,
  WsPullRequestsRequestReviewersRpc,
  WsPullRequestsLabelCandidatesRpc,
  WsPullRequestsSetLabelsRpc,
  WsSourceControlLookupRepositoryRpc,
  WsSourceControlCloneRepositoryRpc,
  WsSourceControlPublishRepositoryRpc,
  WsProjectCloneStartRpc,
  WsProjectCloneCancelRpc,
  WsProjectCloneRetryRpc,
  WsSubscribeProjectClonesRpc,
  WsProjectsListEntriesRpc,
  WsProjectsReadFileRpc,
  WsProjectsSearchContentsRpc,
  WsProjectsSearchEntriesRpc,
  WsProjectsEnsureScratchRpc,
  WsProjectsCreateNewRpc,
  WsProjectsWriteFileRpc,
  WsProjectsChangeEntryRpc,
  WsProjectsMutateRpc,
  WsShellOpenInEditorRpc,
  WsShellMacAppStatusRpc,
  WsShellOpenMacAppRpc,
  WsFilesystemBrowseRpc,
  WsFilesystemGetMetadataRpc,
  WsTerminalHandoffStatusRpc,
  WsClaudeRcSessionsRpc,
  WsClaudeRcWatchRpc,
  WsClaudeRcCommandRpc,
  WsTerminalHandoffOpenRpc,
  WsTerminalHandoffReturnRpc,
  WsNativeSessionsDiscoverRpc,
  WsNativeSessionsPreviewRpc,
  WsNativeSessionsOpenRpc,
  WsAgentSessionsScanRpc,
  WsAgentSessionsImportRpc,
  WsThreadAppearanceSetRpc,
  WsAssetsCreateUrlRpc,
  WsAssetsCreateUrlsRpc,
  WsAssetsPersistChatAttachmentsRpc,
  WsAttachmentsCreateUploadUrlRpc,
  WsAttachmentsDeleteRpc,
  WsMcpAppsCallToolRpc,
  WsMcpAppsToolInfoRpc,
  WsMcpAppsReadResourceRpc,
  WsMcpAppsUpdateModelContextRpc,
  WsProviderUploadFeedbackRpc,
  WsHarnessDefaultsSubscribeRpc,
  WsHarnessDefaultsUpdateRpc,
  WsOutsideAgentsSubscribeRpc,
  WsOutsideAgentsCommandRpc,
  WsDraftsSubscribeRpc,
  WsDraftsWriteRpc,
  WsComposerPersonalWordsRpc,
  WsNotesSubscribeRpc,
  WsNotesMutateRpc,
  WsSubagentRankingsSubscribeRpc,
  WsSubagentRankingsToggleThumbRpc,
  WsTeamBoardSubscribeRpc,
  WsTeamBoardPostRpc,
  WsThreadLinksCommandRpc,
  WsThreadLinksRemoteRpc,
  WsThreadLinksEditsRpc,
  WsSharedSkillsListRpc,
  WsOverviewNeedsYouRpc,
  WsOverviewGetSummaryRpc,
  WsSharedSkillsCommandRpc,
  WsWorkflowsSubscribeRpc,
  WsWorkflowsMutateRpc,
  WsBotsSubscribeRpc,
  WsBotsMutateRpc,
  WsWorkflowsCompileRpc,
  WsWorkflowsStartRpc,
  WsSideChatOpenRpc,
  WsSideChatSendRpc,
  WsSideChatCloseRpc,
  WsSideChatSubscribeRpc,
  WsSubscribeVcsStatusRpc,
  WsSubscribeWorktreeSetupRpc,
  WsWorktreeSetupCancelRpc,
  WsVcsPullRpc,
  WsVcsRefreshStatusRpc,
  WsGitRunStackedActionRpc,
  WsGitResolvePullRequestRpc,
  WsGitPreparePullRequestThreadRpc,
  WsVcsListRefsRpc,
  WsVcsCreateWorktreeRpc,
  WsVcsRemoveWorktreeRpc,
  WsVcsCreateRefRpc,
  WsVcsSwitchRefRpc,
  WsVcsUndoCommitRpc,
  WsVcsInitRpc,
  WsReviewGetDiffPreviewRpc,
  WsReviewGetDiffFileContentsRpc,
);

const WsSessionRpcGroup = RpcGroup.make(
  WsTerminalOpenRpc,
  WsTerminalAttachRpc,
  WsTerminalObserveRpc,
  WsTerminalWriteRpc,
  WsTerminalResizeRpc,
  WsTerminalClearRpc,
  WsTerminalRestartRpc,
  WsTerminalCloseRpc,
  WsSubscribeTerminalEventsRpc,
  WsSubscribeTerminalMetadataRpc,
  WsPreviewOpenRpc,
  WsPreviewNavigateRpc,
  WsPreviewResizeRpc,
  WsPreviewAdjustRpc,
  WsPreviewRefreshRpc,
  WsPreviewCloseRpc,
  WsPreviewListRpc,
  WsPreviewClearProfileRpc,
  WsPreviewReportProfilesRpc,
  WsPreviewReportStatusRpc,
  WsSubscribePreviewEventsRpc,
  WsSubscribeDiscoveredLocalServersRpc,
  WsComputerStatusRpc,
  WsComputerStopRpc,
  WsComputerResumeRpc,
  WsComputerSetupRpc,
  WsComputerSubscribeRpc,
  WsDeviceConfigureRpc,
  WsDeviceListRpc,
  WsDeviceTestHostRpc,
  WsDeviceOpenRpc,
  WsDeviceCloseRpc,
  WsDeviceShutdownRpc,
  WsDeviceDetailRpc,
  WsDeviceActionRpc,
  WsSubscribeDeviceStateRpc,
  WsSubscribeServerConfigRpc,
  WsSubscribeServerLifecycleRpc,
  WsSubscribeAuthAccessRpc,
  WsSubscribeBackgroundPolicyRpc,
  WsSubscribeResourceTelemetryRpc,
  WsSubscribeBusyChatsRpc,
  WsOrchestrationV2DispatchCommandRpc,
  WsOrchestrationV2GetWorkflowScriptRpc,
  WsOrchestrationV2StopWorkflowRpc,
  WsOrchestrationV2BackgroundToolCallRpc,
  WsOrchestrationV2StopMonitorRpc,
  WsOrchestrationV2SubscribeMonitorsRpc,
  WsOrchestrationV2GetTurnItemRpc,
  WsOrchestrationV2GetTurnDiffRpc,
  WsOrchestrationV2GetFullThreadDiffRpc,
  WsOrchestrationV2SearchThreadsRpc,
  WsSearchThreadsStreamRpc,
  WsSearchIndexStatusRpc,
  WsRebuildSearchIndexRpc,
  WsOrchestrationV2SearchThreadRpc,
  WsOrchestrationV2SearchThreadStreamRpc,
  WsOrchestrationV2GetArchivedShellSnapshotRpc,
  WsOrchestrationV2GetThreadCatchUpRpc,
  WsOrchestrationV2GetThreadShellRpc,
  WsOrchestrationV2GetThreadFamilyRpc,
  WsOrchestrationV2GetWorktreeThreadIdsRpc,
  WsOrchestrationV2GetThreadProjectionRpc,
  WsOrchestrationV2LaunchThreadRpc,
  WsOrchestrationV2StartSubagentRpc,
  WsOrchestrationV2SubagentTakeoverSourcesRpc,
  WsOrchestrationV2TakeOverSubagentsRpc,
  WsOrchestrationV2SubscribeArchivedShellRpc,
  WsOrchestrationV2SubscribeShellRpc,
  WsOrchestrationV2SubscribeThreadRpc,
  WsOrchestrationV2SubscribeCommandOutputRpc,
);

export const WsServerRpcGroups = [
  WsServerOperationsRpcGroup.middleware(RpcScopeAuthorization),
  WsWorkspaceRpcGroup.middleware(RpcScopeAuthorization),
  WsSessionRpcGroup.middleware(RpcScopeAuthorization),
] as const;

export const WsRpcGroup = WsServerOperationsRpcGroup.merge(
  WsWorkspaceRpcGroup,
  WsSessionRpcGroup,
).middleware(RpcScopeAuthorization);
