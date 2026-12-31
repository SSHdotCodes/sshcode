import { displayBot } from "./bots/botName";
import { privateNameNow, usePrivacyLabel, usePrivacyMode } from "../hooks/usePrivacyMode";
import { isPersonalPickerThread, rememberedOptionsForModel } from "@t3tools/shared/harnessDefaults";
import { getThreadMovedFrom } from "@t3tools/contracts";
import { isForkComposerCommand } from "@t3tools/shared/composerTrigger";
import { autoTaskKind } from "@t3tools/shared/autoModel/taskKind";
import {
  approvalRedirectProblem,
  prepareApprovalRedirect,
  REQUEST_BEFORE_SEND,
} from "@t3tools/client-runtime/state/approval-redirect";
import { NO_SCOPE_ANSWER_MESSAGE } from "@t3tools/client-runtime/state/session";
import { chatAccounts } from "@t3tools/client-runtime/account-routes";
import type { AccountTipThread } from "@t3tools/client-runtime/plan-tip";
import { toastCommandFailure } from "../state/commandFailureToast";
import { useBranchSwitches } from "../state/branchSwitches";
import { beforeBranchChange } from "../lib/branchChangeQuestion";
import { copyLinkedFile } from "../lib/copyFile";
import { downloadEnvironmentFile } from "../lib/environmentDownload";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { copyAttachment } from "./chat/attachmentMenu";
import { isEncryptedEnvironmentUrl } from "../lib/environmentFetch";
import { answeredRequestsAtom, forgetResolvedAnswers } from "./chat/answeredRequests";
import { notifyClosedAnswer } from "./chat/closedAnswerNotice";
import {
  canWaitForComposerConnection,
  waitForComposerDraftConnection,
} from "./chat/composerConnection";
import { OpeningImageSizes } from "./chat/OpeningImageSizes";
import { useChatTranscript, useChatHasMedia } from "./chat/useChatTranscript";
import {
  forgetModelSwitch,
  isUndoableModelSwitch,
  noteModelPick,
  putBackModelSwitch,
  rememberedModels,
  restoreRememberedModels,
  revertModelPick,
  useModelSwitches,
} from "../lib/modelSwitchUndo";
import { createThreadProjectionCache } from "../lib/threadProjectionCache";
import { resolveRelatedThreadRef } from "@t3tools/client-runtime/state/thread-relationships";
import {
  deriveMessageRewindPlan,
  newestRunOrdinal,
  REWIND_FILE_NOTICE,
  REWIND_STARTS_NEW_SESSION_NOTICE,
} from "@t3tools/client-runtime/state/thread-checkpoints";
import { describeThreadHelpers } from "@t3tools/client-runtime/stop-helpers";
import { scheduledMessageUnavailableReason } from "@t3tools/client-runtime/scheduled-message";
import { useBranchMismatchBanner } from "./chat/useBranchMismatchBanner";
import { useThreadSearchJump } from "./chat/useThreadSearchJump";
import {
  matchesTimelineJump,
  type TimelineJumpRequest,
} from "@t3tools/client-runtime/state/thread-search";
import { useTerminalHandoff } from "../state/terminalHandoff";
import { TerminalHandoffBanner } from "./chat/TerminalHandoffBanner";
import { isRenderedElement } from "./chat/keptChatViews";
import {
  comparisonSelectionError,
  comparisonThreadInput,
} from "@t3tools/client-runtime/state/model-comparison";
import { DiscordTypingIndicator } from "./chat/DiscordTypingIndicator";
import { ICloudFolderNotice } from "./chat/ICloudFolderNotice";
import { readServerConfigs, readThreadShell, readThreadShells } from "../state/entities";
import { ChatHeaderAura } from "./sessionAura/ChatHeaderAura";
import { openQuestThread, questPanelRole } from "../questBridge";
import {
  HarnessMascotDriver,
  HarnessMascotAgentId,
  HarnessMascotTurnDuration,
} from "./HarnessMascot";
import {
  harnessMascotForDriver,
  harnessMascotAgentId,
  harnessMascotCompletedTurnDuration,
} from "@t3tools/shared/harnessMascots";
import { DesktopMascot } from "./chat/DesktopMascot";
import { useTurnMascotMoments } from "./chat/useTurnMascotState";
import { ThreadFind, ThreadFindCanvas, type ThreadFindControls } from "./chat/ThreadFindProvider";
import { THREAD_FIND_BAR_RESERVED_HEIGHT } from "./chat/ThreadFindBar";
import { useTimelineMessageArrivals } from "./chat/useTimelineMessageArrivals";
import type { TimelinePromptNavigation } from "./chat/useTimelinePromptNavigation";
import { PendingAccountMoveNotice } from "./chat/PendingAccountMoveNotice";
import { usageLimitRecoveryBannerItem } from "./chat/UsageLimitRecoveryBanner";
import { environmentRecoveryBannerItem } from "./chat/EnvironmentRecovery";
import { useConnectionIssue } from "../state/presentation";
import {
  reconcileHeldWorktreeSetup,
  resolveBackgroundDraftWorkspaceOptions,
  resolveDraftHeroState,
  shouldDockDraftHeroForSubmission,
  threadErrorIsServerRuntime,
  type HeldWorktreeSetup,
  resolveVisibleWorktreeSetup,
  resolveWorktreeSetupProgress,
  threadHasStarted,
  threadShellHasStarted,
  createChatKeepers,
} from "./ChatView.logic";
import * as DateTime from "effect/DateTime";
import {
  completeQueuedEditSave,
  restorePlanFollowUpComposer,
  threadStatusLineKind,
} from "./ChatView.logic";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { harnessMascotIdentity, harnessThemeDriver } from "@t3tools/shared/harnessThemes";
import {
  discardQueuedEditDraft,
  prepareQueuedEditAttachments,
  persistQueuedEditImages,
} from "./chat/queuedMessageEdit";
import { EMPTY_COMPOSER_CONTEXT_RECORDS } from "./composerContextPresentation";
import {
  promptWithoutQueuedAttachment,
  queuedEditContextRecords,
} from "./chat/queuedEditContextRecords";
import {
  isUnchangedQueuedEdit,
  queuedEditFromNewerMessage,
  useRecoveredQueuedEdits,
  type RecoveredQueuedEdit,
} from "./chat/recoveredQueuedEdits";
import { UnsentQueuedEdits } from "./chat/UnsentQueuedEdits";
import { restoreQueuedEdit } from "./chat/restoreQueuedEdit";
import { pendingDraftWork } from "./chat/pendingDraftWork";
import { approvalRedirectDraftFingerprint } from "./chat/approvalRedirect";
import {
  claimSendInFlight,
  connectedGeneration,
  idsForSend,
  isUnconfirmedSendFailure,
  localDispatchIsAbandoned,
  releaseSendInFlight,
  sendInFlightBlocks,
  SendTimeoutError,
  settleWithinSession,
  type SendConnection,
  type SendInFlight,
  type UnconfirmedSend,
  unconfirmedSendToastId,
} from "./chat/sendInFlight";
import {
  type HeldThreadTimeline,
  isPaintOnlyThreadTimeline,
  peekHeldThreadTimeline,
  peekRememberedThreadTimeline,
  rememberReadyThreadTimeline,
  resolveThreadSwitchTimeline,
  timelineHasEphemeralPreviewUrls,
  recallCheckoutIsRepo,
  rememberCheckoutIsRepo,
} from "./ChatView.logic";
import { useDelayedStatus } from "../hooks/useDelayedStatus";
import { useKeepQuestionOpen } from "../hooks/useKeepQuestionOpen";
import { useLoadBalancedEnvironment } from "../hooks/useLoadBalancedEnvironment";
import {
  draftHasUserChoices,
  resolveRememberedNewChatComputer,
  useLateNewChatComputer,
} from "../hooks/useNewChatComputer";
import { useScratchProject } from "../hooks/useScratchProject";
import { pickedScratchFolder } from "../lib/scratchFolder";
import { SideChatControl, useSideChat } from "./chat/SideChatPanel";
import { ChatVisit } from "./chat/ChatReadMark";
import { useCommittedRef } from "../hooks/useCommittedRef";
import { useElementState } from "../hooks/useElementState";
import { useStableCallback } from "../hooks/useStableCallback";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import { generationsByRun } from "@t3tools/shared/generationRate";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts";
import {
  collectProviderUsageLimits,
  hasProviderUsageLimits,
  isUsageLimitsCommand,
} from "@t3tools/shared/usageLimits";
import {
  carryClosedQuestionDrafts,
  putBackUnsentAnswers,
  questionDraftKey,
} from "../closedQuestionDrafts";
import { feedbackBannerItem } from "./chat/ComposerFeedback";
import { usageLimitsBannerItem } from "./chat/ComposerUsageLimits";
import { getTerminalLabel } from "@t3tools/shared/terminalLabels";
import {
  questionAttachmentDraftId,
  questionAttachmentDraftPrefix,
  clearQuestionAttachmentDraft,
  useQuestionAttachmentPreparation,
} from "../questionAttachments";
import { useAttachmentUploadStore } from "../lib/attachmentUploadQueue";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthPreviewOperateScope,
  AuthTerminalReadScope,
  AuthTerminalOperateScope,
  type AssistantCitation,
  botForThread,
  type ChatFileAttachment,
  CommandId,
  DEFAULT_MODEL,
  isProviderNativeSubagentThread,
  EnvironmentAuthorizationError,
  type EnvironmentId,
  type MessageId,
  type ModelSelection,
  type ModelPickerChoice,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type ProjectScript,
  type ProjectId,
  type ProviderApprovalDecision,
  type PreviewAnnotationPayload,
  ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerProvider,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
  type ScheduledTaskUpsertInput,
  ThreadId,
  type ThreadLinkedPullRequest,
  type RunId,
  type RuntimeRequestId,
  type KeybindingCommand,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  ProviderInteractionMode,
  ProviderDriverKind,
  resolveEnvironmentMachineKind,
  resolveProjectProviderInstanceEnabled,
  RuntimeMode,
  parseSideChatCommand,
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
  SIDE_CHAT_COMMAND_BY_KIND,
  sideChatKindForDriver,
  TerminalOpenInput,
  TurnItemId,
} from "@t3tools/contracts";
import {
  connectionWorkStatus,
  type EnvironmentConnectionPresentation,
} from "@t3tools/client-runtime/connection";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import { secretRequestApproval } from "@t3tools/client-runtime/secret-request";
import {
  wasBootstrapThreadDeleted,
  wasBootstrapThreadNotCreated,
} from "@t3tools/client-runtime/errors";
import { readPastedComposerContext } from "./composerInlineTokenPaste";
import { isPasteAsTextShortcut } from "@t3tools/client-runtime/text-paste";
import { effectiveSnoozed, threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { checkoutFailure } from "./checkoutFailure";
import { vcsGitChangesAtom } from "@t3tools/client-runtime/state/vcs";
import { childThreadInputsTitle } from "@t3tools/client-runtime/state/threads";
import { useAcknowledgeThreadWoke, useThreadActions } from "../hooks/useThreadActions";
import {
  antigravityCommandWaitMessage,
  antigravityCommandWaitMinutes,
  deriveProviderSubagentStatus,
  deriveReportedModelSelection,
  formatModelSelectionEffort,
  deriveRunlessWorkStartedAt,
  deriveThreadActivityRun,
  deriveLatestThreadRun,
  deriveThreadRuntime,
  presentPendingBackgroundWork,
  waitingChatProgress,
  formatPendingBackgroundWorkItem,
  presentProviderGoal,
  providerSubagentRelayText,
  optionsKeptOnAccountSwitch,
  runToStop,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  deriveThreadQueueWorkflowState,
  getUserQueuedThreadRuns,
  threadSupportsProviderHandoff,
} from "@t3tools/client-runtime/state/thread-workflows";
import { canContinueConversation, resolvePendingHandoff } from "@t3tools/client-runtime/handoff";
import { HandoffRow } from "./chat/V2LifecycleRow";
import {
  codexFeedbackMessage,
  FORK_UNAVAILABLE,
  HISTORY_TARGET_UNAVAILABLE,
  parseCodexFeedbackCommand,
  resolveLatestForkTarget,
  shouldShowLoadEarlierControl,
  submitCodexFeedback,
  type CodexFeedbackSubmission,
} from "@t3tools/client-runtime/state/threads";
import { resolveThreadLastVisitedAt } from "./Sidebar.logic";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  applyClaudePromptEffortPrefix,
  createModelSelection,
  formatModelSlugName,
  resolvePromptInjectedEffort,
  resolveSelectableModel,
  modelSelectionsEqual,
} from "@t3tools/shared/model";
import {
  projectScriptCwd,
  projectScriptRuntimeEnv,
  resolveProjectScripts,
} from "@t3tools/shared/projectScripts";
import { CHAT_LIST_ANCHOR_OFFSET } from "@t3tools/shared/chatList";
import {
  deriveBackgroundWorkDuringRun,
  derivePendingBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  latestUnheldRun,
  usageLimitRunPresentedAsLatest,
} from "@t3tools/shared/orchestrationV2ThreadError";
import {
  resolveNewChatModelSelection,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { accountAcceptsModel, pickAccountForNewSession } from "@t3tools/shared/accountBalance";
import { accountPinAfterPick } from "@t3tools/client-runtime/account-routes";
import {
  autoModelAvailable,
  autoModelNote,
  draftUsesAutoModel,
} from "@t3tools/client-runtime/auto-model";
import { sourceControlRepositorySelector } from "@t3tools/shared/sourceControl";
import { forkTitle, truncate } from "@t3tools/shared/String";
import { resolveThreadReferenceCopyTarget } from "@t3tools/shared/threadReference";
import { nextTerminalId, resolveTerminalSessionLabel } from "@t3tools/shared/terminalLabels";
import { Debouncer } from "@tanstack/react-pacer";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import {
  Fragment,
  memo,
  type ComponentProps,
  type SetStateAction,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ChatColumn } from "./chat/ChatColumn";
import { SplitChatDock, useSplitChatPane } from "./chat/SplitChatPaneContext";
import { useWorkspaceControlsWidthRef } from "./chat/useWorkspaceControlsWidth";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { assistantCitationFromLocation } from "../lib/assistantCitationNavigation";
import { isMacPlatform } from "../lib/utils";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { createStore, useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import {
  setPendingUserInputComposerAnswer,
  usePendingUserInputDraftStore,
} from "../pendingUserInputDraftStore";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
  type AtomCommandSuccess,
} from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { isElectron } from "../env";
import { readLocalApi } from "../localApi";
import { requestConfirmDialog } from "../confirmDialog";
import { rerouteStickyModel } from "../modelRouteMemory";
import { workspaceFileDiff } from "../fileContextMenu";
import { useDiffPanelStore } from "../diffPanelStore";
import { useActiveThreadRef } from "../hooks/useActiveThreadRef";
import {
  type ComposerSubmissionIntent,
  collapseExpandedComposerCursor,
  parseStandaloneComposerSlashCommand,
  sentPromptText,
} from "../composer-logic";
import {
  derivePendingApprovals,
  derivePendingUserInputs,
  derivePhase,
  deriveTimelineEntriesFromVisibleTurnItemsWithState,
  selectHandoffImageResources,
  deriveActivePlanState,
  deriveActiveWorkStartedAt,
  deriveCanInterruptRunningThread,
  isLatestRunSettled,
  type PendingUserInput,
  type TimelineEntry,
} from "../session-logic";
import { type LegendListRef } from "@legendapp/list/react";
import {
  CHAT_TIMELINE_ANCHOR_OFFSET,
  timelineContentOverflowsViewport,
  readTimelinePosition,
  observeTimelineRun,
  type TimelineRunObservation,
  shouldFollowTimelineInsetGrowth,
  type TimelineScrollMode,
} from "./chat/timelineScrollAnchoring";
import {
  buildPendingUserInputAnswers,
  carryDisplacedCustomAnswerIntoPrompt,
  derivePendingUserInputProgress,
  holdsText,
  projectPendingUserInputAnswer,
  initializePendingUserInputDraft,
  pendingUserInputAnswersForSend,
  promptAfterPendingUserInputSubmit,
  promptHoldsSentAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "../pendingUserInput";
import { seedUserInputDraftAnswers } from "@t3tools/client-runtime/state/thread-requests";
import { useUiStateStore } from "../uiStateStore";
import { useWorkspaceMutationRefresh } from "../hooks/useWorkspaceMutationRefresh";
import { deriveWorkspaceMutationId, openFileChange } from "../lib/workspaceMutationId";
import {
  findLatestProposedPlan,
  hasActionableProposedPlan,
  shouldShowPlanFollowUpPrompt,
} from "@t3tools/client-runtime/state/proposed-plan";
import {
  buildPlanImplementationPrompt,
  buildPlanImplementationThreadTitle,
} from "@t3tools/shared/proposedPlanText";
import { resolvePlanFollowUpSubmission } from "../proposedPlan";
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_THREAD_TERMINAL_ID,
  MAX_TERMINALS_PER_GROUP,
  type ChatMessage,
} from "../types";
import { HarnessThemeClaim, useResolvedTheme, useUiMode } from "../hooks/useTheme";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { isCommandPaletteOpen } from "../commandPaletteBus";
import { resultWalkState } from "../subagentResults";
import { settleAndAdvance } from "../settleAndAdvance";
import { subscribeSnapShotComposerFocus } from "../lib/desktopSnapShot";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useTurnDiffSummaries } from "../hooks/useTurnDiffSummaries";
import { FileMetadataThreadProvider } from "../hooks/FileMetadataThreadProvider";
import { usePreviewPanelInlineSize } from "../hooks/usePreviewPanelInlineSize";
import {
  RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY,
  type ThreadPanelPresentation,
} from "../rightPanelLayout";
import { Popover, PopoverTrigger, PopoverPopup, PopoverCreateHandle } from "./ui/popover";
import {
  pullRequestSurface,
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  selectThreadPanelOpen,
  selectThreadRightPanelState,
  type RightPanelSurface,
  useRightPanelStore,
} from "../rightPanelStore";
import {
  isPreviewSupportedInRuntime,
  setActivePreviewTab,
  useThreadPreviewState,
} from "../previewStateStore";
import { openUrlInPreview } from "../browser/openFileInPreview";
import { resolveDiscoveredServerUrl } from "../browser/browserTargetResolver";
import { usePreviewAvailable } from "../browser/previewRuntime";
import { previewRuntimeTabId } from "../browser/previewRuntimeTabId";
import { addBrowserSurface } from "./preview/addBrowserSurface";
import { closePreviewSession } from "./preview/closePreviewSession";
import { usePreviewSession } from "./preview/usePreviewSession";
import { subscribePreviewAction } from "./preview/previewActionBus";
import { getConfiguredPreviewUrls } from "./preview/previewEmptyStateLogic";

import {
  browserMiniPlayerSource,
  previewMiniPlayerSourceKey,
  selectThreadPreviewMiniPlayer,
  usePreviewMiniPlayerStore,
} from "../previewMiniPlayerStore";
import {
  pullRequestPanelContext,
  threadPullRequestPanelTarget,
} from "./pullRequest/pullRequestDetail.logic";
import { PullRequestDetailPanel } from "./pullRequest/LazyPullRequestDetailPanel";
import { PullRequestDetailGhost } from "./pullRequest/PullRequestGhosts";
import { PullRequestsUnavailableState } from "./pullRequest/PullRequestsUnavailableState";
import { RightPanelTabs } from "./RightPanelTabs";
import { LinkPullRequestDialogHost } from "./pullRequest/LinkPullRequestDialog";
import { lazyWithPreload } from "../lib/lazyWithPreload";
import { DiffPanel, FilePreviewPanel } from "./chat/lazyPanels";
import { readLoadedDeviceState, useDeviceState } from "~/state/device";
import { DeviceSetup } from "./device/DeviceSetup";
import { Dialog } from "./ui/dialog";
import { WizardPopup } from "./ui/wizard";
import { BranchToolbar, type BranchToolbarHandle } from "./BranchToolbar";
import { makeWorkspaceFileDropHandlers } from "./chat/workspaceFileDrop";
import { isEditableFocused } from "../lib/editableFocus";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { resolveChatShortcutCommand, shortcutLabelForCommand } from "../keybindings";
import ThreadTerminalDrawer from "./LazyThreadTerminalDrawer";
import type { TerminalSessionEnd } from "./ThreadTerminalDrawer";
import {
  AlarmClockIcon,
  ArchiveIcon,
  CheckCircle2Icon,
  MessageCircleIcon,
  PaperclipIcon,
  ChevronDownIcon,
  DownloadIcon,
  GitBranchIcon,
  KeyRoundIcon,
  ShieldQuestionIcon,
  SquareIcon,
  TargetIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { cn, randomUUID } from "~/lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";
import { arriveAtChat, arriveAtComparison, startCompared } from "./ModelComparisonView.logic";
import { stackedThreadToast, toastManager } from "./ui/toast";
import {
  decodeProjectScriptKeybindingRule,
  keybindingValueForCommand,
} from "~/lib/projectScriptKeybindings";
import { type NewProjectScriptInput } from "./ProjectScriptsControl";
import {
  buildProjectScript,
  commandForProjectScript,
  nextProjectScriptId,
  projectScriptIdFromCommand,
  releaseClaimedRoles,
} from "~/projectScripts";
import { newDraftId, newMessageId, newThreadId } from "~/lib/utils";
import { registerFaviconProjectForThread } from "~/browserFaviconStore";
import { getProviderModelCapabilities } from "../providerModels";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  NO_PROVIDER_MODEL_SELECTION,
  shouldShowInstanceBadge,
  sortProviderInstanceEntries,
} from "../providerInstances";
import {
  useClientSettings,
  useClientSettingsHydrated,
  useEnvironmentSettings,
} from "../hooks/useSettings";
import { useDeadlineClock } from "../hooks/useDeadlineClock";
import { useNowMinuteMs } from "../hooks/useNowMinute";
import { usePanelAnimationSettings, usePanelPresence } from "../panelAnimations";
import { readHarnessDefaults, useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useRemoveClonedProject } from "../hooks/useRemoveClonedProject";
import { useOpenPanelPullRequestUrl } from "../hooks/useOpenPanelPullRequestUrl";
import { resolveAppModelSelectionForInstance } from "../modelSelection";
import {
  getComposerPromptInjectionState,
  getComposerProviderState,
} from "./chat/composerProviderState";
import { confirmTerminalClose, isTerminalCloseConfirmPending } from "../lib/terminalCloseConfirm";
import { CHAT_PANEL_WIDTH } from "../lib/forgetChatPanels";
import { isPreviewFocused } from "../lib/previewFocus";
import { getTerminalFocusOwner } from "../lib/terminalFocus";
import {
  preventRepeatedTerminalCloseShortcut,
  preventTerminalCloseShortcut,
} from "../lib/terminalCloseShortcut";
import { resolveNewDraftStartFromOrigin } from "../lib/chatThreadActions";
import { deriveLogicalProjectKeyFromSettings } from "../logicalProject";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "../threadRoutes";
import {
  isSameSidebarThreadRef,
  useSidebarPendingFileDropStore,
} from "../sidebarPendingFileDropStore";
import {
  beginBackgroundDraftSubmissionByRef,
  clearBackgroundDraftSubmissionByRef,
  finalizePromotedDraftThreadByRef,
  markPromotedDraftThreadByRef,
  discardDeliveredSentDraft,
  discardDeliveredSentParts,
  holdSentDraft,
  readRestoredSentDraft,
  readUnsentPrompt,
  restoreFailedBackgroundDraftThread,
  settleSentDraft,
  composerDraftHasUserContent,
  composerTargetKey,
  readComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  type DraftThreadEnvMode,
  useComposerDraftStore,
  DraftId,
} from "../composerDraftStore";
import {
  formatTerminalContextLabel,
  type TerminalContextDraft,
  type TerminalChatInput,
} from "../lib/terminalContext";
import {
  ensureInlineContextReferences,
  removeInlineContextReference,
  stripInlineContextReferences,
} from "../lib/composerContextReferences";
import { serializeLegacyContextMessage } from "@t3tools/shared/composerContextLegacySend";
import {
  buildMessageContext,
  previewAnnotationContextLabel,
  previewAnnotationContextReference,
  reviewCommentContextLabel,
  terminalContextReference,
} from "../lib/composerContextRecords";
import { type ReviewCommentContext } from "../reviewCommentContext";
import { environmentCatalog } from "../connection/catalog";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { useEnvironmentDisconnectDelay } from "../hooks/useEnvironmentDisconnectDelay";
import {
  selectThreadTerminalUiState,
  useForgetClosedTerminalIds,
  useReconcileTerminalIds,
  useTerminalUiStateStore,
} from "../terminalUiStateStore";
import {
  useKnownTerminalSessions,
  useTerminalServerStart,
  useThreadRunningTerminalIds,
} from "../state/terminalSessions";
import { orchestrationEnvironment } from "../state/orchestration";
import { useEnvironmentQuery } from "../state/query";
import {
  CANNOT_CHANGE_CHATS_MESSAGE,
  useEnvironmentScope,
  useEnvironmentScopesPending,
} from "~/state/session";
import {
  environmentServerConfigsAtom,
  primaryServerAvailableEditorsAtom,
  primaryServerKeybindingsAtom,
  serverEnvironment,
} from "../state/server";
import type { KnownTerminalSession } from "@t3tools/client-runtime/state/terminal";
import { terminalEnvironment } from "../state/terminal";
import { HeldBackgroundWorkActions } from "./chat/HeldBackgroundWorkActions";
import {
  environmentThreadDetails,
  threadEnvironment,
  threadMediaPageCommand,
  useThreadFamily,
} from "../state/threads";
import { backgroundWorkCandidates } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import { workspacePreparationRetryRunIds } from "@t3tools/client-runtime/state/turn-item-presentation";
import { resolveProviderSkillsForCwd } from "@t3tools/client-runtime/providerSkills";
import { useSharedSkillsCatalog } from "../state/useSharedSkills";
import { vcsEnvironment } from "../state/vcs";
import { sourceControlEnvironment } from "../state/sourceControl";
import { useProjectClone } from "../state/projectClones";
import { projectCloneDisplayName, projectCloneProgressSummary } from "@t3tools/contracts";
import { useEnvironments, usePrimaryEnvironment } from "../state/environments";
import {
  useSteadyThreadShell,
  useThreadBootstrap,
  useEnvironmentShellLoaded,
  useEnvironmentSupportsServerBrowser,
  useProject,
  useProjects,
  useServerConfig,
  useThreadLoadFailed,
  useThreadStatus,
  useThreadHistory,
  useThreadShell,
  useChildThreadInputs,
  useThreadRefs,
  useThreadVisibleTurnItems,
  waitForThreadShell,
} from "../state/entities";
import { ChatComposer, type ChatComposerHandle } from "./chat/ChatComposer";
import { createPageScrollController, type PageScrollKey } from "./chat/pageScrollController";
import {
  createUpwardScrollDetector,
  createUpwardWheelIntent,
  isLongTimelineJump,
  isTimelineScrollTarget,
  timelineFrameHasInput,
} from "./chat/timelineScrollTarget";
import newChatStyles from "./chat/NewChatDashboard.module.css";
import { ChatDitherBackdrop, NewChatBackdrop, NewChatDashboard } from "./chat/NewChatDashboard";
import { chatBackdropMood } from "@t3tools/client-runtime/new-chat-dashboard";
import { DraftHeroHeadline } from "./chat/DraftHeroHeadline";
import { ImageMarkupComposerProvider } from "./chat/ImageMarkupComposerProvider";
import { ExpandedImageDialog } from "./chat/ExpandedImageDialog";
import { PullRequestThreadDialog } from "./PullRequestThreadDialog";
import type { AssistantCitationRequest } from "./chat/AssistantCitationSource";
import {
  MessagesTimeline,
  type MessagesTimelineHistoryControls,
  type TimelineContinueOnModel,
} from "./chat/MessagesTimeline";
import {
  deriveSteerWait,
  sameSteerWait,
  sendSteerNow as requestSendSteerNow,
  type SteerWait,
} from "./chat/steerWait";
import { ProviderSubagentBar } from "./chat/ProviderSubagentBar";
import {
  rememberRelayedSubagentMessage,
  useRelayedSubagentMessages,
} from "./chat/relayedSubagentMessages";
import { getTriggerDisplayModelName } from "./chat/providerIconUtils";
import {
  draftComputerModelFallbackMessage,
  draftComputerModelLabel,
  draftComputerUsedModels,
  resolveDraftComputerModel,
  type DraftComputerModelFallback,
} from "./chat/draftComputerModelSwitch";
import { resolveTimelineIsAtEnd, worktreeSetupAgentStarted } from "./chat/MessagesTimeline.logic";
import {
  overlayComposerIsResting,
  resolveComposerTimelineInset,
  resolveScrollToEndClearance,
} from "./composerFooterLayout";
import { ChatHeader } from "./chat/ChatHeader";
import { ChatStatusAnnouncement } from "./chat/ChatStatusAnnouncement";
import { sessionConfiguration } from "@t3tools/client-runtime/state/harness-comparison";
import { galleryHistoryRows } from "./chat/timelineHistoryGaps";
import { threadMediaIndex, type ThreadMediaItem } from "@t3tools/client-runtime/thread-media";
import type { ThreadWebLink } from "@t3tools/client-runtime/thread-web-links";
import { ThreadLinksDialog } from "./chat/ThreadLinksDialog";
import { subscribeThreadLinksOpen } from "./chat/threadLinksActionBus";
import { ThreadMediaGallery } from "./chat/ThreadMediaGallery";
import { answerToChange, ChangeAnswerDialog } from "./chat/ChangeAnswerDialog";
import { ModelSwitchNotice } from "./chat/ModelSwitchNotice";
import { useRemoteOpenState } from "~/remoteOpen";
import { shouldShowOpenInPicker } from "./chat/OpenInPicker.logic";
import { useOpenFavoriteEditorShortcut } from "./chat/OpenInPickerShortcut";
import {
  PanelLayoutControls,
  type PanelLayoutControlsProps,
  RightPanelMaximizeControl,
} from "./chat/PanelLayoutControls";
import { expandedImageKey, type ExpandedImagePreview } from "./chat/ExpandedImagePreview";
import { ThreadDetailsPanel, type ThreadDetailsPanelProps } from "./chat/ThreadDetailsPanel";
import {
  BotChatHeader,
  BotEmptyState,
  BotInfoPanel,
  BotParkedHeader,
  BotsOffBar,
} from "./bots/BotChat";
import {
  botComposerPlaceholder,
  botWakeNotesByRun,
  parkedBotForThread,
  serverBotsView,
} from "@t3tools/client-runtime/state/bots";
import { NoActiveThreadState } from "./NoActiveThreadState";
import {
  type EnvironmentOption,
  resolveEffectiveEnvMode,
  resolveLocalCheckoutBranchMismatch,
  shouldShowComposerContextStrip,
  shouldShowEnvironmentIndicator,
} from "./BranchToolbar.logic";
import { agentToSetUpInWelcome } from "../onboarding/providerReadiness.logic";
import {
  getProviderStatusBannerKey,
  ProviderStatusBanner,
  shouldShowProviderStatusBanner,
} from "./chat/ProviderStatusBanner";
import {
  dismissThreadErrorBannerForSession,
  getThreadErrorBannerKey,
  isThreadErrorBannerDismissedForSession,
  isThreadErrorShownInTimeline,
  shouldShowThreadErrorBanner,
  ThreadErrorBanner,
} from "./chat/ThreadErrorBanner";
import {
  type ContinueCandidate,
  continueOnModelCandidates,
  resolveContinueOnModelDispatch,
} from "./chat/continueOnModel";
import {
  QueuedRunsControl,
  type QueuedRunsControlHandle,
  type EditQueuedRunRequest,
} from "./chat/QueuedRunsControl";
import { useLinkedThreadPullRequest } from "./ThreadStatusIndicators";
import { SwarmStampede } from "./SwarmStampede";
import type { ComposerBannerStackEntry, ComposerBannerStackItem } from "./chat/ComposerBannerStack";
import { LiveProgressPanel } from "./chat/LiveProgress";
import { TeamBoardDialog } from "./chat/TeamBoard";
import { ThreadStatusLine } from "./chat/ThreadStatusLine";
import {
  clockTimeCallback,
  formatRelativeTimeLabel,
  formatRelativeTimeUntilLabel,
} from "../timestampFormat";
import { ComposerSurface } from "./chat/ComposerSurface";
import { rememberSubagentLead } from "../state/subagentStart";
import { resolveThreadSyncPhase } from "../threadSync";
import { hasAvailableCompactionProvider } from "./chat/ContextWindowMeter.logic";
import { latestProviderTurnTokenUsage } from "@t3tools/shared/orchestrationV2Timeline";
import { deriveLatestContextWindowSnapshot } from "../lib/contextWindow";
import {
  DRAFT_HERO_TRANSITION_ANIMATION_ID,
  DRAFT_HERO_TRANSITION_EASING,
  MOBILE_COMPOSER_VIEW_TRANSITION_NAME,
  MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME,
  runMobileComposerTransition,
} from "./chat/draftHeroTransition";
import {
  resolveComposerDispatchMode,
  type ComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { restoreDraftAttachments } from "./chat/restoreDraftAttachments";
import {
  MAX_HIDDEN_MOUNTED_TERMINAL_THREADS,
  agentControlledBrowserCloseConfirmation,
  branchMismatchKey,
  buildExpiredTerminalContextToastCopy,
  buildLocalDraftThread,
  handedOffPreviewUrlById,
  previewUrlsToHandOff,
  APP_MONITOR_TASK_PREFIX,
  projectVisibleUserItems,
  hasCompactableConversation,
  deriveServerAcknowledgedUserMessageIds,
  backgroundLineStopsTurn,
  resolveBackgroundWorkBannerStops,
  backgroundWorkDetails,
  mergeBackgroundTasks,
  deriveComposerSendState,
  dismissBranchMismatchForSession,
  hasEnvironmentReconnectWarningGraceElapsed,
  scheduleEnvironmentReconnectWarning,
  deriveTimelineWorking,
  isOnlySending,
  SENDING_SHOW_DELAY_MS,
  isBranchMismatchDismissedForSession,
  shouldOpenProactivePullRequest,
  shouldRetargetThreadPullRequestPanel,
  shouldOpenProactiveTurnDiff,
  shouldReleaseTimelineAnchor,
  shouldRenderPreviewMiniPlayer,
  getStartedThreadModelChangeBlockReason,
  LAST_INVOKED_SCRIPT_BY_PROJECT_KEY,
  LastInvokedScriptByProjectSchema,
  PullRequestDialogState,
  restoreFailedComposerSendDraft,
  deriveLockedProvider,
  readFileAsDataUrl,
  resolveFileAttachmentUrl,
  isRewindUnheard,
  prepareRevertedMessageAttachments,
  waitForRevertedMessage,
  reconcileMountedTerminalThreadIds,
  resolveComposerInteractionMode,
  composerProviderCandidates,
  resolveComposerProviderSelection,
  getAntigravitySendBlockReason,
  observeProactivePanelUserChoice,
  resolveProactiveTurnDiffAction,
  resolveThreadMetadataUpdateForNextTurn,
  resolveSendEnvMode,
  scheduledMessageConfirmation,
  revokeBlobPreviewUrl,
  revokeUserMessagePreviewUrls,
  startNewThreadForProject,
  codexArtifactTemplatePromptToAppend,
  waitForStartedServerThread,
  shouldRefocusComposerOnWindowFocus,
} from "./ChatView.logic";
import { prepareComposerSendAttachments } from "./chat/composerSendAttachments.logic";
import { useOptimisticUserMessages } from "./chat/optimisticUserMessages";
import { useFollowUpSend } from "./chat/useFollowUpSend";
import { useLocalDispatchState } from "./chat/useLocalDispatchState";
import { useSendWhenLoaded } from "./chat/useSendWhenLoaded";
import { useCarryMovedDraft } from "./chat/useCarryMovedDraft";
import { Boolean as BooleanSchema } from "effect/Schema";
import { DiscordMemberList } from "./discord/DiscordMemberList";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { ComposerHandleContext, useComposerHandleContext } from "../composerHandleContext";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  releaseDraftAttachments,
  readAttachmentUpload,
  retryAttachmentUpload,
  startAttachmentUpload,
} from "../lib/attachmentUploadQueue";
import {
  CONNECTION_DROPPED_MESSAGE,
  isTransportConnectionErrorMessage,
} from "@t3tools/client-runtime/errors";
import { RightPanelSheet } from "./RightPanelSheet";
import { isChatWindow } from "../chatWindow/chatWindowRole";
import { setRepeatedMessage, type RepeatedMessage } from "./settings/repeatedMessage";
import { previewEnvironment } from "../state/preview";
import { streamedFileUploadBytes } from "@t3tools/client-runtime/state/attachments";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { fileAttachmentCapabilityBlockReason } from "./chat/composerAttachmentFiles";
import { assetEnvironment } from "../state/assets";
import { readEnvironmentScope, readPreparedConnection } from "../state/session";
import { isUnanswered } from "@t3tools/client-runtime/state/send-once";
import { scheduleMessageOnce, sendOnce, sentMessageIds } from "../state/sendOnce";
import { useAtomCommand } from "../state/use-atom-command";
import { usePickChatRuntimeMode } from "../hooks/usePickChatRuntimeMode";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { Button, InlineButton } from "./ui/button";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { ServerUpdateAction } from "./ServerUpdateAction";
import { useAutoBalanceUpdateBanner } from "./chat/useAutoBalanceUpdateBanner";
import { useBannerRoom } from "./chat/useBannerRoom";
import {
  ComposerServerUpdateIcon,
  ComposerServerUpdateStatus,
} from "./chat/ComposerServerUpdateStatus";
import {
  buildVersionMismatchDismissalKey,
  dismissServerUpdateFailure,
  dismissVersionMismatch,
  isServerUpdateFailureDismissed,
  isVersionMismatchDismissed,
  resolveServerConfigVersionMismatch,
  resolveServerSelfUpdateCapability,
  serverUpdateGuidance,
  supportsDesktopAppUpdate,
  supportsServerUpdateThreadContinuation,
} from "../versionSkew";
import { useAssetUrls } from "../assets/assetUrls";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { isSurfaceLauncherShortcut } from "./chat/composerEventScope";
import {
  backUpRewind,
  leftRewind,
  rewindEnd,
  takeRewind,
  type RewindBackup,
} from "./chat/rewindBackup";
import { flushDrafts } from "../chatWindow/sharedDrafts";
import { focusSecretRequestWhenSeen, useSecretRequestHidden } from "./chat/secretRequestView";
import { sentMessageDraft } from "./chat/sentMessageDraft";
import { observeResize } from "~/lib/observeResize";

const EMPTY_PROVIDERS: ServerProvider[] = [];
const EMPTY_PROVIDER_MODELS: ServerProvider["models"] = [];
const EMPTY_USAGE_LIMIT_SOURCES: UsageLimitSourceSnapshots = [];
import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";

const TIMELINE_SCROLL_CANCEL_SENTINEL = Object.freeze({});
const EMPTY_FEEDBACK_SUBMISSIONS: ReadonlyArray<CodexFeedbackSubmission> = [];
const EMPTY_PROVIDER_SKILLS: ServerProvider["skills"] = [];
const EMPTY_COMPOSER_BANNER_ITEMS: ReadonlyArray<ComposerBannerStackItem> = [];
const EMPTY_PENDING_REQUESTS_ATOM = Atom.make(null);
const EMPTY_PENDING_REQUESTS: PendingThreadRequests = { approvals: [], userInputs: [] };
const EMPTY_PENDING_USER_INPUT_ANSWERS: Record<string, PendingUserInputDraftAnswer> = {};

const NO_MONITORS = Atom.make(AsyncResult.initial<never>());
function useThreadMonitors(environmentId: EnvironmentId, threadId: ThreadId | null) {
  const subscription =
    threadId === null
      ? NO_MONITORS
      : orchestrationEnvironment.monitors({ environmentId, input: { threadId } });
  // A new chat usually gets an empty first report. Nothing on screen changes until a task appears.
  return useAtomValue(subscription, (result) => {
    const monitors = AsyncResult.getOrElse(result, () => null);
    return monitors?.length ? monitors : null;
  });
}

function useDraftHeroLayoutTransition(
  isDraftHeroState: boolean,
  animationsActive: boolean,
  animationDurationMs: number,
) {
  const transitionGroupRef = useRef<HTMLDivElement | null>(null);
  const composerAnchorRef = useRef<HTMLDivElement | null>(null);
  const previousStateRef = useRef(isDraftHeroState);
  const previousComposerRectRef = useRef<DOMRect | null>(null);
  const animationRef = useRef<Animation | null>(null);
  const attachTransitionGroupRef = (element: HTMLDivElement | null) => {
    transitionGroupRef.current = element;
  };
  const attachComposerAnchorRef = (element: HTMLDivElement | null) => {
    composerAnchorRef.current = element;
  };

  const captureComposerRect = () => {
    previousComposerRectRef.current = composerAnchorRef.current?.getBoundingClientRect() ?? null;
  };

  useLayoutEffect(() => {
    const transitionGroup = transitionGroupRef.current;
    const stateChanged = previousStateRef.current !== isDraftHeroState;
    // Measuring lays out the whole view at once. A chat that is only being shown again has
    // nothing to animate, so it skips that and lets the frame do its one layout.
    const nextComposerRect =
      stateChanged || isDraftHeroState
        ? (composerAnchorRef.current?.getBoundingClientRect() ?? null)
        : null;
    const mobileComposerTransitionActive =
      typeof document !== "undefined" &&
      document.documentElement.dataset.mobileComposerRouteTransition === "true";

    animationRef.current?.cancel();
    animationRef.current = null;
    const previousComposerRect = previousComposerRectRef.current;
    if (
      stateChanged &&
      animationsActive &&
      !mobileComposerTransitionActive &&
      transitionGroup &&
      previousComposerRect &&
      nextComposerRect &&
      typeof transitionGroup.animate === "function"
    ) {
      const translateX = previousComposerRect.left - nextComposerRect.left;
      const translateY = previousComposerRect.top - nextComposerRect.top;
      if (Math.abs(translateX) >= 0.5 || Math.abs(translateY) >= 0.5) {
        const animation = transitionGroup.animate(
          [
            { transform: `translate3d(${translateX}px, ${translateY}px, 0)` },
            { transform: "translate3d(0, 0, 0)" },
          ],
          {
            duration: animationDurationMs,
            easing: DRAFT_HERO_TRANSITION_EASING,
          },
        );
        animation.id = DRAFT_HERO_TRANSITION_ANIMATION_ID;
        animationRef.current = animation;
        void animation.finished
          .catch(() => undefined)
          .then(() => {
            if (animationRef.current === animation) animationRef.current = null;
          });
      }
    }
    previousStateRef.current = isDraftHeroState;
    previousComposerRectRef.current = nextComposerRect;
  }, [animationDurationMs, animationsActive, isDraftHeroState]);

  return {
    transitionGroupRef: attachTransitionGroupRef,
    composerAnchorRef: attachComposerAnchorRef,
    captureComposerRect,
  } as const;
}

const RepeatedMessageDialog = lazyWithPreload(
  () => import("./settings/ScheduledTasksSettings").then((module) => module.RepeatedMessageDialog),
  { dismiss: (props) => props.onClose() },
);
const PreviewPanel = lazyWithPreload(() =>
  import("./preview/PreviewPanel").then((module) => module.PreviewPanel),
);
const selectAutoShowFloatingPreview = (settings: { browserAutoShowFloatingPreview: boolean }) =>
  settings.browserAutoShowFloatingPreview;
const DevicePanel = lazyWithPreload(() =>
  import("./device/DevicePanel").then((module) => module.DevicePanel),
);
const ThreadPullRequestsPanel = lazyWithPreload(() =>
  import("./pullRequest/ThreadPullRequestsPanel").then((module) => module.ThreadPullRequestsPanel),
);
const ThreadPreviewMiniPlayer = lazyWithPreload(() =>
  import("./preview/ThreadPreviewMiniPlayer").then((module) => module.ThreadPreviewMiniPlayer),
);
const NO_TERMINAL_SESSIONS: ReadonlyArray<KnownTerminalSession> = [];
const EMPTY_PENDING_FILE_SURFACE_IDS: ReadonlySet<string> = new Set();
const TYPE_TO_FOCUS_EDITABLE_SELECTOR = [
  "input",
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="textbox"]',
].join(",");
const TYPE_TO_FOCUS_INTERACTIVE_SELECTOR = [
  // A viewer can focus a streamed page even while another person or the agent controls it.
  "[data-server-browser-surface]",
  "button",
  "a[href]",
  "summary",
  '[role="button"]',
  '[role="link"]',
  '[role="checkbox"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="tab"]',
].join(",");
// Popups match only while open or closing: some stay mounted when closed,
// such as the chat header actions menu.
const TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR = [
  '[role="dialog"][aria-modal="true"]',
  '[data-slot="alert-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="command-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="sheet-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="sidebar"][data-mobile="true"]:is([data-open],[data-ending-style])',
  '[data-slot="menu-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="select-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="popover-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="combobox-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="autocomplete-popup"]:is([data-open],[data-ending-style])',
].join(",");

type EnvironmentUnavailableState = {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
  readonly serverUpdateRequired: boolean;
  readonly label: string;
  readonly connection: EnvironmentConnectionPresentation;
};

/** An open floating layer on screen; a hidden kept chat's open popup does not count. */
function floatingLayerOpen(): boolean {
  return Array.from(document.querySelectorAll(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR)).some(
    isRenderedElement,
  );
}

function eventPathContainsSelector(event: Event, selector: string): boolean {
  const path = event.composedPath();
  if (path.length === 0) {
    return event.target instanceof Element && event.target.closest(selector) !== null;
  }
  let lastElement: Element | null = null;
  for (const target of path) {
    if (!(target instanceof Element)) continue;
    if (target.matches(selector)) return true;
    lastElement = target;
  }
  // Real browser paths end at the root element (`parentElement === null`); truncated mocks fall back to `closest`.
  return lastElement !== null && lastElement.parentElement !== null
    ? lastElement.closest(selector) !== null
    : false;
}

const SECRET_REQUEST_SELECTOR = '[data-v2-item-type="secret_request"]';

/**
 * Whether input that landed outside any editable or interactive element
 * should be redirected into the composer. Shared by type-to-focus and
 * paste-to-focus so both honour the same surfaces.
 */
function shouldRedirectInputToComposer(event: Event): boolean {
  if (event.defaultPrevented || document.fullscreenElement) return false;
  if (eventPathContainsSelector(event, TYPE_TO_FOCUS_EDITABLE_SELECTOR)) return false;
  // Near a pending secret request, input is meant for its private field: it
  // must never land in the composer draft, which is persisted and sent.
  if (eventPathContainsSelector(event, SECRET_REQUEST_SELECTOR)) return false;
  if (eventPathContainsSelector(event, TYPE_TO_FOCUS_INTERACTIVE_SELECTOR)) return false;
  if (floatingLayerOpen()) return false;
  return true;
}

function shouldTypeToFocusComposer(event: KeyboardEvent): boolean {
  if (event.isComposing || event.keyCode === 229) return false;
  const isAltGraph = event.getModifierState?.("AltGraph") === true;
  const isMacOptionChar =
    isMacPlatform(navigator.platform) && event.altKey && !event.metaKey && !event.ctrlKey;
  if (!isAltGraph && !isMacOptionChar && (event.metaKey || event.ctrlKey || event.altKey)) {
    return false;
  }
  if (event.key.length !== 1) return false;
  // Space starts and stops a focused player. Anything else typed there is the next message.
  if (event.key === " " && eventPathContainsSelector(event, "video[controls],audio[controls]")) {
    return false;
  }
  if (!event.altKey && !isAltGraph && isSurfaceLauncherShortcut(event.target, event.key)) {
    return false;
  }
  if (!shouldRedirectInputToComposer(event)) return false;

  return true;
}

/**
 * Plain text pasted with nothing editable focused, such as after the resting
 * composer blurred. Files are left to the composer's own paste handler.
 */
function pasteTextToFocusComposer(event: ClipboardEvent): string | null {
  if (!event.clipboardData || event.clipboardData.files.length > 0) return null;
  if (!shouldRedirectInputToComposer(event)) return null;
  const text = event.clipboardData.getData("text/plain");
  return text.length > 0 ? text : null;
}

const draftFanoutStateAtom = Atom.family((_routeKey: string) =>
  Atom.make({
    selections: null as ReadonlyArray<ModelSelection> | null,
    sendInFlight: { current: null as SendInFlight | null },
    unconfirmedSend: { current: null as UnconfirmedSend | null },
    waitingForConnection: false,
    uncertainSubmissions: { current: new Map<string, ThreadId>() },
  }).pipe(Atom.keepAlive),
);

// Multiple-model selections are kept per route, so a draft moving machine takes them along.
function carryFanoutSelections(
  draft: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  environmentId: EnvironmentId,
) {
  if (draft.environmentId === environmentId) return;
  const stateOn = (id: EnvironmentId) =>
    draftFanoutStateAtom(scopedThreadKey(scopeThreadRef(id, draft.threadId)));
  const { selections } = appAtomRegistry.get(stateOn(draft.environmentId));
  appAtomRegistry.update(stateOn(environmentId), (current) => ({ ...current, selections }));
}

function formatOutgoingPrompt(params: {
  provider: ProviderDriverKind;
  model: string | null;
  models: ReadonlyArray<ServerProvider["models"][number]>;
  effort: string | null;
  text: string;
}): string {
  const caps = getProviderModelCapabilities(params.models, params.model, params.provider);
  const promptEffort = resolvePromptInjectedEffort(caps, params.effort);
  return applyClaudePromptEffortPrefix(sentPromptText(params.text), promptEffort, {
    preserveWhitespace: true,
  });
}

const SCRIPT_TERMINAL_COLS = 120;
const SCRIPT_TERMINAL_ROWS = 30;

function isCompactCommandMessage(message: ChatMessage): boolean {
  const text = message.text.trim().toLowerCase();
  return message.role === "user" && text === "/compact" && !message.attachments?.length;
}

type ChatViewProps =
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      reserveTitleBarControlInset?: boolean;
      forceExpandedMobileComposer?: boolean;
      comparisonColumn?: boolean;
      routeKind: "server";
      draftId?: never;
    }
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      reserveTitleBarControlInset?: boolean;
      forceExpandedMobileComposer?: boolean;
      comparisonColumn?: boolean;
      routeKind: "draft";
      draftId: DraftId;
    };

interface TerminalLaunchContext {
  threadId: ThreadId;
  cwd: string;
  worktreePath: string | null;
}

type PersistentTerminalLaunchContext = Pick<TerminalLaunchContext, "cwd" | "worktreePath">;

interface PersistentThreadTerminalDrawerProps {
  threadRef: { environmentId: EnvironmentId; threadId: ThreadId };
  threadId: ThreadId;
  active: boolean;
  launchContext: PersistentTerminalLaunchContext | null;
  focusRequestId: number;
  splitShortcutLabel: string | undefined;
  splitVerticalShortcutLabel: string | undefined;
  newShortcutLabel: string | undefined;
  closeShortcutLabel: string | undefined;
  keybindings: ResolvedKeybindingsConfig;
  onAddTerminalContext: (selection: TerminalChatInput) => void;
}

function useCloseTerminalSession(sessions: readonly KnownTerminalSession[] | null) {
  const close = useAtomCommand(terminalEnvironment.close, "terminal close");
  // A confirmation keeps the list the person saw. A replacement can appear while
  // they decide, or after they answer, on the way to the server.
  const shellId = useCallback(
    (id: string) => sessions?.find((s) => s.target.terminalId === id)?.state.summary?.shellId,
    [sessions],
  );
  const currentShellId = useStableCallback(shellId);
  const canClose = useCallback(
    (id: string, end?: TerminalSessionEnd) => {
      const expected = end?.shellId ?? shellId(id);
      const current = currentShellId(id);
      if (!expected || !current || current === expected) return true;
      if (!end)
        toastManager.add({ type: "info", title: "A terminal changed. Nothing was closed." });
      return false;
    },
    [shellId, currentShellId],
  );
  const closeSession = useCallback(
    (threadRef: ScopedThreadRef, terminalId: string, end?: TerminalSessionEnd) => {
      if (!canClose(terminalId, end)) return false;
      useTerminalUiStateStore.getState().closeTerminal(threadRef, terminalId);
      // Settlement closes idle terminals but keeps their history. A window hearing
      // about that close has nothing left to stop or delete.
      if (end?.status === "closed") return true;
      void close({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          terminalId,
          deleteHistory: true,
          expectedShellId: end?.shellId ?? shellId(terminalId),
        },
      }).then((result) => {
        if (result._tag === "Success") return;
        // The reply may have been lost. Trust the next list, never type "exit" into
        // a running program or a different shell that has since taken this number.
        useTerminalUiStateStore.getState().forgetClosedTerminalIds(threadRef, [terminalId]);
        if (!isAtomCommandInterrupted(result)) {
          toastManager.add({
            type: "error",
            title: "Could not confirm the terminal closed",
            description:
              "If it is still running, it shows again when you open the terminal drawer.",
          });
        }
      });
      return true;
    },
    [close, canClose, shellId],
  );
  return { closeSession, canClose };
}

const PersistentThreadTerminalDrawer = memo(function PersistentThreadTerminalDrawer({
  threadRef,
  threadId,
  active,
  launchContext,
  focusRequestId,
  splitShortcutLabel,
  splitVerticalShortcutLabel,
  newShortcutLabel,
  closeShortcutLabel,
  keybindings,
  onAddTerminalContext,
}: PersistentThreadTerminalDrawerProps) {
  const canOperateTerminal = useEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope);
  const hasTerminalWriteAccess = useCallback(
    () => readEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope),
    [threadRef.environmentId],
  );
  const openTerminal = useAtomCommand(terminalEnvironment.open, "terminal open");
  const serverThread = useThreadShell(threadRef);
  const draftThread = useComposerDraftStore((store) => store.getDraftThreadByRef(threadRef));
  const projectRef = serverThread
    ? scopeProjectRef(serverThread.environmentId, serverThread.projectId)
    : draftThread
      ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
      : null;
  const project = useProject(projectRef);
  const terminalUiState = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, threadRef),
  );
  const visible = active && terminalUiState.terminalOpen;
  const knownTerminalSessions = useKnownTerminalSessions({
    environmentId: threadRef.environmentId,
    threadId,
  });
  const { closeSession } = useCloseTerminalSession(knownTerminalSessions);
  const canReadTerminal = useEnvironmentScope(threadRef.environmentId, AuthTerminalReadScope);
  const scopesPending = useEnvironmentScopesPending(threadRef.environmentId);
  const sessionsPending = knownTerminalSessions === null && (canReadTerminal || scopesPending);
  const panelSurfaces = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, threadRef).surfaces,
  );
  const panelTerminalIds = useMemo(
    () =>
      new Set(
        panelSurfaces.flatMap((surface) =>
          surface.kind === "terminal" ? surface.terminalIds : [],
        ),
      ),
    [panelSurfaces],
  );
  const listedDrawerSessions = useMemo(
    () =>
      knownTerminalSessions?.filter(
        (session) => !panelTerminalIds.has(session.target.terminalId),
      ) ?? null,
    [knownTerminalSessions, panelTerminalIds],
  );
  const drawerTerminalSessions = listedDrawerSessions ?? NO_TERMINAL_SESSIONS;
  const terminalLabelsById = useMemo(() => {
    const next = new Map<string, string>();
    for (const session of drawerTerminalSessions) {
      next.set(
        session.target.terminalId,
        resolveTerminalSessionLabel(session.target.terminalId, session.state.summary),
      );
    }
    return next;
  }, [drawerTerminalSessions]);
  const terminalLaunchLocationsById = useMemo(() => {
    const next = new Map<
      string,
      {
        readonly cwd: string;
        readonly worktreePath: string | null;
        readonly runtimeEnv: Record<string, string>;
      }
    >();
    if (!project) {
      return next;
    }

    for (const session of drawerTerminalSessions) {
      const summary = session.state.summary;
      if (!summary) {
        continue;
      }
      const worktreePathForLaunch =
        launchContext !== null ? launchContext.worktreePath : summary.worktreePath;
      next.set(session.target.terminalId, {
        cwd: launchContext?.cwd ?? summary.cwd,
        worktreePath: worktreePathForLaunch,
        runtimeEnv: projectScriptRuntimeEnv({
          project: { cwd: project.workspaceRoot },
          worktreePath: worktreePathForLaunch,
        }),
      });
    }

    return next;
  }, [drawerTerminalSessions, launchContext, project]);
  const serverOrderedTerminalIds = useMemo(
    () => drawerTerminalSessions.map((session) => session.target.terminalId),
    [drawerTerminalSessions],
  );
  // Every client-side id source participates in allocation: the server list
  // lags fresh opens, and panel terminals are filtered out of the drawer's
  // sessions — an id collision attaches two viewports to one PTY session.
  const allocatableTerminalIds = useMemo(
    () => [
      ...new Set([
        ...serverOrderedTerminalIds,
        ...terminalUiState.terminalIds,
        ...panelTerminalIds,
      ]),
    ],
    [panelTerminalIds, serverOrderedTerminalIds, terminalUiState.terminalIds],
  );
  const allocateTerminalId = useCallback(
    () =>
      nextTerminalId(
        allocatableTerminalIds,
        knownTerminalSessions === null ||
          !readEnvironmentScope(threadRef.environmentId, AuthTerminalReadScope)
          ? randomUUID()
          : undefined,
      ),
    [allocatableTerminalIds, knownTerminalSessions, threadRef.environmentId],
  );
  const storeSetTerminalHeight = useTerminalUiStateStore((state) => state.setTerminalHeight);
  const storeSplitTerminal = useTerminalUiStateStore((state) => state.splitTerminal);
  const storeSplitTerminalVertical = useTerminalUiStateStore(
    (state) => state.splitTerminalVertical,
  );
  const storeNewTerminal = useTerminalUiStateStore((state) => state.newTerminal);
  const storeSetActiveTerminal = useTerminalUiStateStore((state) => state.setActiveTerminal);
  useReconcileTerminalIds(
    threadRef,
    listedDrawerSessions,
    useTerminalServerStart(threadRef.environmentId),
    terminalUiState.terminalIds,
    panelTerminalIds,
  );
  const [localFocusRequestId, setLocalFocusRequestId] = useState(0);
  const worktreePath = serverThread?.worktreePath ?? draftThread?.worktreePath ?? null;
  const effectiveWorktreePath = useMemo(() => {
    if (launchContext !== null) {
      return launchContext.worktreePath;
    }
    return worktreePath;
  }, [launchContext, worktreePath]);
  const cwd = useMemo(
    () =>
      launchContext?.cwd ??
      (project
        ? projectScriptCwd({
            project: { cwd: project.workspaceRoot },
            worktreePath: effectiveWorktreePath,
          })
        : null),
    [effectiveWorktreePath, launchContext?.cwd, project],
  );
  const runtimeEnv = useMemo(
    () =>
      project
        ? projectScriptRuntimeEnv({
            project: { cwd: project.workspaceRoot },
            worktreePath: effectiveWorktreePath,
          })
        : {},
    [effectiveWorktreePath, project],
  );

  const bumpFocusRequestId = useCallback(() => {
    if (!visible) {
      return;
    }
    setLocalFocusRequestId((value) => value + 1);
  }, [visible]);

  const setTerminalHeight = useCallback(
    (height: number) => {
      storeSetTerminalHeight(threadRef, height);
    },
    [storeSetTerminalHeight, threadRef],
  );

  const splitTerminal = useCallback(() => {
    if (!hasTerminalWriteAccess() || !cwd) {
      return;
    }
    const terminalId = allocateTerminalId();
    storeSplitTerminal(threadRef, terminalId);
    bumpFocusRequestId();
    void openTerminal({
      environmentId: threadRef.environmentId,
      input: {
        threadId,
        terminalId,
        cwd,
        ...(effectiveWorktreePath != null ? { worktreePath: effectiveWorktreePath } : {}),
        env: runtimeEnv,
      },
    });
  }, [
    allocateTerminalId,
    bumpFocusRequestId,
    cwd,
    effectiveWorktreePath,
    runtimeEnv,
    storeSplitTerminal,
    threadId,
    threadRef,
    openTerminal,
    hasTerminalWriteAccess,
  ]);
  const splitTerminalVertical = useCallback(() => {
    if (!hasTerminalWriteAccess() || !cwd) {
      return;
    }
    const terminalId = allocateTerminalId();
    storeSplitTerminalVertical(threadRef, terminalId);
    bumpFocusRequestId();
    void openTerminal({
      environmentId: threadRef.environmentId,
      input: {
        threadId,
        terminalId,
        cwd,
        ...(effectiveWorktreePath != null ? { worktreePath: effectiveWorktreePath } : {}),
        env: runtimeEnv,
      },
    });
  }, [
    allocateTerminalId,
    bumpFocusRequestId,
    cwd,
    effectiveWorktreePath,
    openTerminal,
    hasTerminalWriteAccess,
    runtimeEnv,
    storeSplitTerminalVertical,
    threadId,
    threadRef,
  ]);

  const createNewTerminal = useCallback(() => {
    if (!hasTerminalWriteAccess() || !cwd) {
      return;
    }
    const terminalId = allocateTerminalId();
    storeNewTerminal(threadRef, terminalId);
    bumpFocusRequestId();
    void openTerminal({
      environmentId: threadRef.environmentId,
      input: {
        threadId,
        terminalId,
        cwd,
        ...(effectiveWorktreePath != null ? { worktreePath: effectiveWorktreePath } : {}),
        env: runtimeEnv,
      },
    });
  }, [
    bumpFocusRequestId,
    cwd,
    effectiveWorktreePath,
    allocateTerminalId,
    runtimeEnv,
    storeNewTerminal,
    threadId,
    threadRef,
    openTerminal,
    hasTerminalWriteAccess,
  ]);

  const activateTerminal = useCallback(
    (terminalId: string) => {
      storeSetActiveTerminal(threadRef, terminalId);
      bumpFocusRequestId();
    },
    [bumpFocusRequestId, storeSetActiveTerminal, threadRef],
  );

  const closeTerminal = useCallback(
    (terminalId: string, end?: TerminalSessionEnd) => {
      if (!hasTerminalWriteAccess()) return;
      if (closeSession(threadRef, terminalId, end)) bumpFocusRequestId();
    },
    [bumpFocusRequestId, closeSession, threadRef, hasTerminalWriteAccess],
  );

  const handleAddTerminalContext = useCallback(
    (selection: TerminalChatInput) => {
      if (!visible) {
        return;
      }
      onAddTerminalContext(selection);
    },
    [onAddTerminalContext, visible],
  );

  if (!project || (!terminalUiState.terminalOpen && !active) || !cwd) {
    return null;
  }

  return (
    <div
      inert={!visible || undefined}
      aria-hidden={!visible || undefined}
      className={cn(
        "grid shrink-0 overflow-clip",
        active ? (visible ? "grid-rows-[1fr]" : "grid-rows-[0fr]") : "hidden",
        active &&
          "[[data-panel-animations=true]_&]:motion-safe:transition-[grid-template-rows] has-[[data-terminal-resizing=true]]:transition-none!",
        active &&
          (visible
            ? "[[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-motion [[data-panel-animations=true]_&]:motion-safe:starting:grid-rows-[0fr]!"
            : "[[data-panel-animations=true]_&]:motion-safe:duration-(--panel-exit-duration) [[data-panel-animations=true]_&]:motion-safe:ease-in pointer-events-none"),
      )}
    >
      <div
        className={cn(
          "min-h-0 overflow-clip",
          active &&
            "[[data-panel-animations=true]_&]:motion-safe:transition-[opacity,transform] has-[[data-terminal-resizing=true]]:transition-none!",
          active &&
            (visible
              ? "translate-y-0 opacity-100 [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-motion [[data-panel-animations=true]_&]:motion-safe:starting:translate-y-1.5 [[data-panel-animations=true]_&]:motion-safe:starting:opacity-0"
              : "translate-y-1.5 opacity-0 [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-exit-duration) [[data-panel-animations=true]_&]:motion-safe:ease-in"),
        )}
      >
        <ThreadTerminalDrawer
          threadRef={threadRef}
          threadId={threadId}
          workspaceRoot={worktreePath ?? project.workspaceRoot}
          cwd={cwd}
          worktreePath={effectiveWorktreePath}
          runtimeEnv={runtimeEnv}
          visible={visible}
          height={terminalUiState.terminalHeight}
          // Known-session order is MRU and changes on focus; persisted store order keeps sidebar labels stable.
          terminalIds={canOperateTerminal ? terminalUiState.terminalIds : serverOrderedTerminalIds}
          activeTerminalId={terminalUiState.activeTerminalId}
          terminalGroups={terminalUiState.terminalGroups}
          activeTerminalGroupId={terminalUiState.activeTerminalGroupId}
          focusRequestId={focusRequestId + localFocusRequestId + (visible ? 1 : 0)}
          onSplitTerminal={splitTerminal}
          onSplitTerminalVertical={splitTerminalVertical}
          onNewTerminal={createNewTerminal}
          splitShortcutLabel={visible ? splitShortcutLabel : undefined}
          splitVerticalShortcutLabel={visible ? splitVerticalShortcutLabel : undefined}
          newShortcutLabel={visible ? newShortcutLabel : undefined}
          closeShortcutLabel={visible ? closeShortcutLabel : undefined}
          keybindings={keybindings}
          onActiveTerminalChange={activateTerminal}
          onCloseTerminal={closeTerminal}
          onHeightChange={setTerminalHeight}
          onAddTerminalContext={handleAddTerminalContext}
          terminalLabelsById={terminalLabelsById}
          terminalLaunchLocationsById={terminalLaunchLocationsById}
          sessionsPending={sessionsPending}
        />
      </div>
    </div>
  );
});

interface PersistentThreadTerminalPanelProps {
  visible: boolean;
  threadRef: ScopedThreadRef;
  surface: Extract<RightPanelSurface, { kind: "terminal" }>;
  launchContext: PersistentTerminalLaunchContext | null;
  focusRequestId: number;
  keybindings: ResolvedKeybindingsConfig;
  onAddTerminalContext: (selection: TerminalChatInput) => void;
  onSplitTerminal: () => void;
  onSplitTerminalVertical: () => void;
  onNewTerminal: () => void;
  onActiveTerminalChange: (terminalId: string) => void;
  onCloseTerminal: (terminalId: string, end?: TerminalSessionEnd) => void;
  splitShortcutLabel?: string | undefined;
  splitVerticalShortcutLabel?: string | undefined;
  newShortcutLabel?: string | undefined;
  closeShortcutLabel?: string | undefined;
}

const PersistentThreadTerminalPanel = memo(function PersistentThreadTerminalPanel({
  visible,
  threadRef,
  surface,
  launchContext,
  focusRequestId,
  keybindings,
  onAddTerminalContext,
  onSplitTerminal,
  onSplitTerminalVertical,
  onNewTerminal,
  onActiveTerminalChange,
  onCloseTerminal,
  splitShortcutLabel,
  splitVerticalShortcutLabel,
  newShortcutLabel,
  closeShortcutLabel,
}: PersistentThreadTerminalPanelProps) {
  const serverThread = useThreadShell(threadRef);
  const draftThread = useComposerDraftStore((store) => store.getDraftThreadByRef(threadRef));
  const projectRef = serverThread
    ? scopeProjectRef(serverThread.environmentId, serverThread.projectId)
    : draftThread
      ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
      : null;
  const project = useProject(projectRef);
  const knownTerminalSessions = useKnownTerminalSessions({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
  });
  const threadWorktreePath = serverThread?.worktreePath ?? draftThread?.worktreePath ?? null;
  const activeSummary =
    knownTerminalSessions?.find((session) => session.target.terminalId === surface.activeTerminalId)
      ?.state.summary ?? null;
  const worktreePath =
    launchContext?.worktreePath ?? activeSummary?.worktreePath ?? threadWorktreePath;
  const cwd = useMemo(
    () =>
      launchContext?.cwd ??
      activeSummary?.cwd ??
      (project
        ? projectScriptCwd({
            project: { cwd: project.workspaceRoot },
            worktreePath,
          })
        : null),
    [activeSummary?.cwd, launchContext?.cwd, project, worktreePath],
  );
  const runtimeEnv = useMemo(
    () =>
      project
        ? projectScriptRuntimeEnv({
            project: { cwd: project.workspaceRoot },
            worktreePath,
          })
        : {},
    [project, worktreePath],
  );
  const terminalLabelsById = useMemo(() => {
    const labels = new Map<string, string>();
    for (const terminalId of surface.terminalIds) {
      const summary =
        knownTerminalSessions?.find((session) => session.target.terminalId === terminalId)?.state
          .summary ?? null;
      labels.set(terminalId, resolveTerminalSessionLabel(terminalId, summary));
    }
    return labels;
  }, [knownTerminalSessions, surface.terminalIds]);
  const terminalLaunchLocationsById = useMemo(() => {
    const locations = new Map<
      string,
      {
        readonly cwd: string;
        readonly worktreePath: string | null;
        readonly runtimeEnv: Record<string, string>;
      }
    >();
    for (const terminalId of surface.terminalIds) {
      const summary =
        knownTerminalSessions?.find((session) => session.target.terminalId === terminalId)?.state
          .summary ?? null;
      const terminalWorktreePath =
        launchContext?.worktreePath ?? summary?.worktreePath ?? threadWorktreePath;
      const terminalCwd =
        launchContext?.cwd ??
        summary?.cwd ??
        (project
          ? projectScriptCwd({
              project: { cwd: project.workspaceRoot },
              worktreePath: terminalWorktreePath,
            })
          : null);
      if (!terminalCwd || !project) continue;
      locations.set(terminalId, {
        cwd: terminalCwd,
        worktreePath: terminalWorktreePath,
        runtimeEnv: projectScriptRuntimeEnv({
          project: { cwd: project.workspaceRoot },
          worktreePath: terminalWorktreePath,
        }),
      });
    }
    return locations;
  }, [
    knownTerminalSessions,
    launchContext?.cwd,
    launchContext?.worktreePath,
    project,
    surface.terminalIds,
    threadWorktreePath,
  ]);

  if (!project || !cwd) return null;

  return (
    <ThreadTerminalDrawer
      mode="panel"
      visible={visible}
      threadRef={threadRef}
      threadId={threadRef.threadId}
      workspaceRoot={threadWorktreePath ?? project.workspaceRoot}
      cwd={cwd}
      worktreePath={worktreePath}
      runtimeEnv={runtimeEnv}
      height={0}
      terminalIds={surface.terminalIds}
      activeTerminalId={surface.activeTerminalId}
      terminalGroups={[
        {
          id: surface.id,
          terminalIds: surface.terminalIds,
          ...(surface.splitDirection === "vertical" ? { splitDirection: "vertical" as const } : {}),
        },
      ]}
      activeTerminalGroupId={surface.id}
      focusRequestId={focusRequestId}
      onSplitTerminal={onSplitTerminal}
      onSplitTerminalVertical={onSplitTerminalVertical}
      onNewTerminal={onNewTerminal}
      splitShortcutLabel={splitShortcutLabel}
      splitVerticalShortcutLabel={splitVerticalShortcutLabel}
      newShortcutLabel={newShortcutLabel}
      closeShortcutLabel={closeShortcutLabel}
      onActiveTerminalChange={onActiveTerminalChange}
      onCloseTerminal={onCloseTerminal}
      onHeightChange={() => undefined}
      onAddTerminalContext={onAddTerminalContext}
      terminalLabelsById={terminalLabelsById}
      terminalLaunchLocationsById={terminalLaunchLocationsById}
      keybindings={keybindings}
    />
  );
});

// Errors surface through two maps (draft-keyed and thread-keyed) whose entries
// can race around promotion, so each write carries its time to let the latest
// one win when they collide.
type LocalThreadErrorEntry = {
  readonly message: string | null;
  readonly at: number;
};

function chatActionErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "An error occurred.";
}

const ENVIRONMENT_UNAVAILABLE_SEND_TOAST_TRAIL_SIZE = 3;
const EMPTY_HELD_TURN_DIFF_SUMMARIES: readonly never[] = [];
const EMPTY_RUNS: readonly never[] = [];
const EMPTY_STRING_ARRAY: readonly string[] = [];
const noopHeldTurnDiff = (_turnId: RunId, _filePath?: string) => {};
const noopHeldFork = async () => {};
const noopHeldRevert = (_targetTurnCount: number) => {};
const noopHeldAttachment = (_attachment: ChatFileAttachment) => {};

/**
 * Drops the send-time anchored end space. That space is what holds a sent
 * message near the top while its turn streams, and it keeps LegendList's
 * maintainScrollAtEnd switched off for as long as it is installed. Tool
 * activity and every return to the live edge release the anchor, otherwise
 * the timeline settles into "following-end" with nothing following anything.
 */
function releaseChatTimelineAnchor<T extends { readonly messageId: MessageId | null }>(
  current: T,
): T {
  return current.messageId === null ? current : { ...current, messageId: null };
}

const notConnectedToastId = (threadKey: string) => `chat-not-connected:${threadKey}`;

// A send left in a notice beside a newer draft can still arrive. Like the notice, this
// survives navigating away from the chat. Only the matching message retires the offer.
const unconfirmedMessageNotices = new Map<MessageId, { threadKey: string; toastId: string }>();

/** Runs with a workspace preparation retry in flight, across ChatView instances. */
const retryingWorkspacePreparationRunIds = new Set<RunId>();

// The factories below build functions ChatView calls during render, or hands
// to ChatComposer, which can call them after an await. They live outside the
// component so each closure keeps only its inputs, not a whole render scope
// (see useStableCallback), while still acting on the render that made them.

/** Records a thread error in local state, keyed by the route the making render saw. */
function makeThreadErrorSetter(input: {
  readonly routeThreadRef: ScopedThreadRef;
  readonly routeThreadKey: string;
  readonly draftId: DraftId | null;
  readonly serverThreadRef: ScopedThreadRef | null;
  readonly setLocalServerErrorsByThreadKey: (
    update: SetStateAction<Record<string, LocalThreadErrorEntry>>,
  ) => void;
  readonly setLocalDraftErrorsByDraftId: (
    update: SetStateAction<Record<string, LocalThreadErrorEntry>>,
  ) => void;
}) {
  return (targetThreadId: ThreadId | null, error: string | null) => {
    if (!targetThreadId) return;
    // The chat's notice stays until something is done about it. A lost connection comes back by
    // itself, so a click it cost is said in a notice that leaves by itself too.
    if (isTransportConnectionErrorMessage(error)) {
      toastManager.add({
        ...stackedThreadToast({
          type: "error",
          ...(error === CONNECTION_DROPPED_MESSAGE
            ? {
                title: "That may not have gone through",
                description: `${error} Check the chat before trying again.`,
              }
            : {
                title: "That did not go through",
                description: `${error} Try again once it is connected.`,
              }),
        }),
        id:
          error === CONNECTION_DROPPED_MESSAGE
            ? `chat-connection-lost:${input.routeThreadKey}`
            : notConnectedToastId(input.routeThreadKey),
      });
      return;
    }
    const nextEntry: LocalThreadErrorEntry = { message: error, at: Date.now() };
    const { routeThreadRef, serverThreadRef } = input;
    if (
      serverThreadRef &&
      targetThreadId === routeThreadRef.threadId &&
      serverThreadRef.environmentId === routeThreadRef.environmentId &&
      serverThreadRef.threadId === targetThreadId
    ) {
      input.setLocalServerErrorsByThreadKey((existing) => {
        if ((existing[input.routeThreadKey]?.message ?? null) === error) {
          return existing;
        }
        return { ...existing, [input.routeThreadKey]: nextEntry };
      });
      return;
    }
    const localDraftErrorKey = input.draftId ?? targetThreadId;
    input.setLocalDraftErrorsByDraftId((existing) => {
      if ((existing[localDraftErrorKey]?.message ?? null) === error) {
        return existing;
      }
      return { ...existing, [localDraftErrorKey]: nextEntry };
    });
  };
}

/** Writes the custom answer for a question of the pending user input the making render saw. */
function makePendingCustomAnswerSetter(input: {
  readonly activePendingUserInput: PendingUserInput | null;
  readonly activePendingRequestKey: string;
  readonly promptRef: { current: string };
  readonly composerDraftTarget: ComposerThreadTarget;
}) {
  return (questionId: string, value: string) => {
    const { activePendingUserInput, activePendingRequestKey } = input;
    if (!activePendingUserInput) {
      return;
    }
    const question = activePendingUserInput.questions.find((entry) => entry.id === questionId);
    if (!question || question.allowCustomAnswer === false) {
      return;
    }
    input.promptRef.current = value;
    setPendingUserInputComposerAnswer(
      input.composerDraftTarget,
      activePendingRequestKey,
      question,
      value,
    );
    // The editor owns this selection. Resetting it before the answer renders
    // can re-enter Lexical with offsets from the previous skill token.
  };
}

/** Whether this chat has an open question that already took over what its composer shows. */
function draftFollowsAnswer({ environmentId, threadId }: ScopedThreadRef): boolean {
  const requests = appAtomRegistry.get(
    environmentThreadDetails.pendingRequestsAtom({ environmentId, threadId }),
  );
  const { answersByRequestKey } = usePendingUserInputDraftStore.getState();
  return (requests?.userInputs ?? []).some(
    ({ requestId }) => questionDraftKey(environmentId, threadId, requestId) in answersByRequestKey,
  );
}

const dismissalInFlightKey = (requestKey: string) => `dismiss:${requestKey}`;

/** Draft id for editing a queued run of `threadRef`. */
function makeQueuedEditDraftTarget(threadRef: ScopedThreadRef) {
  return (runId: RunId) => DraftId.make(`queued-edit:${scopedThreadKey(threadRef)}:${runId}`);
}

/** Why the model picker should disable a model, or null when it can be chosen. */
function makeModelDisabledReason(
  context: Omit<
    Parameters<typeof getStartedThreadModelChangeBlockReason>[0],
    "nextModelSelection"
  > | null,
) {
  return (instanceId: ProviderInstanceId, model: string): string | null => {
    if (!context) return null;
    const reason = getStartedThreadModelChangeBlockReason({
      ...context,
      nextModelSelection: { instanceId, model },
    });
    return reason ? `${reason.description} Start a new chat to use this model.` : null;
  };
}

/** The space the composer took in the chat measured last: where a new view starts. */
const lastComposerSpace = { inset: 0, clearance: 0 };

export default function ChatView(props: ChatViewProps) {
  const splitPane = useSplitChatPane();
  const workspaceControlsWidthRef = useWorkspaceControlsWidthRef();
  const paneFocused = splitPane?.focused ?? true;
  const inSplitPane = splitPane !== null;
  const {
    environmentId,
    threadId,
    routeKind,
    onDiffPanelOpen,
    reserveTitleBarControlInset = true,
    forceExpandedMobileComposer = false,
  } = props;
  const ownsShortcutEventStable = useStableCallback(
    (event: Event) =>
      paneFocused &&
      (!props.comparisonColumn ||
        (event.target instanceof Element &&
          event.target
            .closest("[data-comparison-member]")
            ?.getAttribute("data-comparison-member") === threadId)),
  );
  const canOperateThread = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const hasTerminalWriteAccess = () =>
    readEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const canReadTerminal = useEnvironmentScope(environmentId, AuthTerminalReadScope);
  const draftId = routeKind === "draft" ? props.draftId : null;
  const handleNewThread = useNewThreadHandler();
  const { settleThread, pinThread, confirmAndUnpinThread, unarchiveThread } = useThreadActions();
  const routeThreadRef = useMemo(
    () => scopeThreadRef(environmentId, threadId),
    [environmentId, threadId],
  );
  const routeThreadKey = useMemo(() => scopedThreadKey(routeThreadRef), [routeThreadRef]);
  const sideChat = useSideChat(routeThreadRef, canOperateThread && routeKind !== "draft");
  const currentRouteThreadKeyRef = useRef<string | null>(routeThreadKey);
  useLayoutEffect(() => {
    currentRouteThreadKeyRef.current = routeThreadKey;
    return () => {
      currentRouteThreadKeyRef.current = null;
    };
  }, [routeThreadKey]);
  const updateProjectScriptSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const upsertKeybinding = useAtomCommand(serverEnvironment.upsertKeybinding, {
    reportFailure: false,
  });
  const removeKeybinding = useAtomCommand(serverEnvironment.removeKeybinding, {
    reportFailure: false,
  });
  const openTerminal = useAtomCommand(terminalEnvironment.open, "terminal open");
  const writeTerminal = useAtomCommand(terminalEnvironment.write, "terminal write");
  const updateChatTabs = useAtomCommand(serverEnvironment.chatTabsCommand, {
    reportFailure: false,
  });
  const createThread = useOrchestrationCommand(threadEnvironment.create, { reportFailure: false });
  const applyChatControls = useAtomCommand(serverEnvironment.chatControlsCommand, {
    reportFailure: false,
  });
  const canScheduleMessage = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const upsertScheduledMessage = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    reportFailure: false,
  });
  const scheduledMessageTargetRef = useRef<{
    commandId: CommandId;
    wasDraft: boolean;
    autoModel: boolean;
    workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy;
  } | null>(null);
  const deleteThread = useOrchestrationCommand(threadEnvironment.delete, { reportFailure: false });
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const pickThreadModel = useOrchestrationCommand(threadEnvironment.updateMetadata);
  const pickChatRuntimeMode = usePickChatRuntimeMode();
  const pickThreadInteractionMode = useOrchestrationCommand(threadEnvironment.setInteractionMode);
  const switchGitRef = useAtomCommand(vcsEnvironment.switchRef, { reportFailure: false });
  const setThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const setThreadInteractionMode = useOrchestrationCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });
  const waitForSendConnection = useAtomCommand(threadEnvironment.waitForSendConnection, {
    reportFailure: false,
  });
  const startThreadTurnCommand = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const recordAutoModelFeedback = useAtomCommand(serverEnvironment.recordAutoModelFeedback, {
    reportFailure: false,
  });
  const canRecordAutoModelFeedback = useAtomValue(
    serverEnvironment.recordAutoModelFeedback.permissionAtom(environmentId),
  );
  // The browser has no outbox of its own, so its sends ask the shared runtime to bound an
  // unanswered send and resend it, with the same command id, after a dropped socket.
  const startThreadTurn = useCallback(
    (input: Parameters<typeof startThreadTurnCommand>[0]) =>
      startThreadTurnCommand({
        ...input,
        input: { ...input.input, resendAfterSocketLoss: true },
      }),
    [startThreadTurnCommand],
  );
  const [continuingOnModel, setContinuingOnModel] = useState(false);
  const continuingOnModelRef = useRef(false);
  const resumeThreadQueue = useOrchestrationCommand(threadEnvironment.resumeThreadQueue, {
    reportFailure: false,
  });
  const uploadThreadFeedback = useOrchestrationCommand(threadEnvironment.uploadFeedback, {
    reportFailure: false,
  });
  const createAttachmentAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const interruptThreadTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const loadEarlierThreadHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    label: "load earlier thread history",
    reportFailure: false,
  });
  const respondToThreadApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondToThreadUserInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const dismissThreadUserInput = useAtomCommand(threadEnvironment.dismissUserInput, {
    reportFailure: false,
  });
  const keepThreadUserInputOpen = useAtomCommand(threadEnvironment.keepUserInputOpen, {
    reportFailure: false,
  });
  const revertThreadCheckpoint = useOrchestrationCommand(threadEnvironment.revertCheckpoint, {
    reportFailure: false,
  });
  const forkThreadFromRun = useAtomCommand(threadEnvironment.forkFromRun, {
    reportFailure: false,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const closePreview = useAtomCommand(previewEnvironment.close, "preview close");
  const { environments } = useEnvironments();
  const primaryEnvironment = usePrimaryEnvironment();
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const setEnvironmentEnabled = useAtomCommand(environmentCatalog.setEnabled, {
    reportFailure: false,
  });
  const environmentById = useMemo(
    () => new Map(environments.map((environment) => [environment.environmentId, environment])),
    [environments],
  );
  // Queued-message edit mode. While active, the composer is retargeted to a
  // per-run edit draft so the user's in-progress draft on the thread survives
  // untouched; `existingAttachments` tracks which stored attachments the edit
  // keeps (removal is client state until save).
  // Only the selection belongs to this window. Saving or discarding the shared edit in
  // another window must return this composer to its own draft, too.
  const recoveredEditEntries = useRecoveredQueuedEdits((store) => store.entries);
  const [openQueuedEditId, setOpenQueuedEditId] = useState<DraftId | null>(null);
  const openQueuedEdit =
    openQueuedEditId === null ? null : (recoveredEditEntries[openQueuedEditId] ?? null);
  if (openQueuedEditId !== null && openQueuedEdit === null) setOpenQueuedEditId(null);
  const requestsWhileEditing = useAtomValue(
    openQueuedEdit === null
      ? EMPTY_PENDING_REQUESTS_ATOM
      : environmentThreadDetails.pendingRequestsAtom(routeThreadRef),
  );
  const answeredRequests = useAtomValue(answeredRequestsAtom(routeThreadKey));
  // One view can show several chats, and an open question takes over the composer: the edit must
  // not be another chat's text or the answer, not even until the effect below has closed it.
  const editingQueuedRun =
    openQueuedEdit?.threadKey === routeThreadKey &&
    !requestsWhileEditing?.userInputs.some(({ requestId }) => !answeredRequests.has(requestId))
      ? openQueuedEdit
      : null;
  const editingQueuedRunRef = useCommittedRef(editingQueuedRun);
  const queuedEditDraftTargetFor = useMemo(
    () => makeQueuedEditDraftTarget(routeThreadRef),
    [routeThreadRef],
  );
  const baseComposerDraftTarget: ScopedThreadRef | DraftId =
    routeKind === "server" ? routeThreadRef : props.draftId;
  const composerDraftTarget: ScopedThreadRef | DraftId =
    editingQueuedRun === null ? baseComposerDraftTarget : editingQueuedRun.draftId;
  const composerDraftKeyRef = useCommittedRef(composerTargetKey(composerDraftTarget));
  const draftThread = useComposerDraftStore((store) =>
    routeKind === "server"
      ? store.getDraftSessionByRef(routeThreadRef)
      : draftId
        ? store.getDraftSession(draftId)
        : null,
  );
  const waitForShell = routeKind === "draft" || draftThread !== null;
  const { shell: serverThread, detailRef: routeThreadDetailRef } = useThreadBootstrap(
    routeThreadRef,
    { waitForShell },
  );
  const [mediaGalleryOpen, setMediaGalleryOpen] = useState(false);
  const [isThreadFindActive, setIsThreadFindActive] = useState(false);
  const { serverProjection, serverVisibleTurnItems } = useChatTranscript(
    routeThreadDetailRef,
    mediaGalleryOpen || isThreadFindActive,
  );
  // Until the turn is loaded the pressed choice stands; the server queues a steer it cannot take.
  const canSteerActiveTurn = useMemo(
    () =>
      serverProjection === null || deriveThreadQueueWorkflowState(serverProjection).canSendSteer,
    [serverProjection],
  );
  const rawReportedModelSelection = useMemo(
    () => (serverProjection ? deriveReportedModelSelection(serverProjection) : null),
    [serverProjection],
  );
  const reportedModelSelectionKey = rawReportedModelSelection
    ? JSON.stringify(rawReportedModelSelection)
    : null;
  const reportedModelSelection = useMemo<ModelSelection | null>(
    () =>
      reportedModelSelectionKey === null
        ? null
        : (JSON.parse(reportedModelSelectionKey) as ModelSelection),
    [reportedModelSelectionKey],
  );
  const accountTipThread = useMemo<AccountTipThread | undefined>(
    () =>
      serverThread === null
        ? undefined
        : {
            environmentId: serverThread.environmentId,
            id: serverThread.id,
            projectId: serverThread.projectId,
            source: serverThread.source.accountTipDismissed ? { accountTipDismissed: true } : {},
          },
    [
      serverThread?.environmentId,
      serverThread?.id,
      serverThread?.projectId,
      serverThread?.source.accountTipDismissed,
    ],
  );
  const threadStatus = useThreadStatus(routeThreadDetailRef);
  const threadLoadFailed = useThreadLoadFailed(routeThreadDetailRef);
  const threadSyncPhase = resolveThreadSyncPhase({
    detailExists: serverProjection !== null,
    shellExists: serverThread !== null,
    status: threadStatus,
  });
  const threadDetailLoading = threadSyncPhase === "loading";
  const messagesMissing = serverThread !== null && serverProjection === null;
  // This view carries a draft through its first send, and such a chat has nothing older to load.
  const [draftedThreadId] = useState(routeKind === "draft" ? threadId : null);
  const startedHere = draftedThreadId === threadId;
  // By value: these rows change with every turn, the accounts almost never.
  const usedAccountsKey = useMemo(
    () => chatAccounts(serverProjection?.providerThreads ?? []).join("\n"),
    [serverProjection?.providerThreads],
  );
  const usedInstanceIds = useMemo(
    () => (usedAccountsKey === "" ? undefined : usedAccountsKey.split("\n")),
    [usedAccountsKey],
  );
  const activeContextProviderThread = useMemo(
    () =>
      serverProjection?.providerThreads.find(
        (thread) => thread.id === serverProjection.thread.activeProviderThreadId,
      ),
    [serverProjection?.providerThreads, serverProjection?.thread.activeProviderThreadId],
  );
  // Latest provider-reported context usage (#8144): the newest report wins;
  // stale turns keep the meter alive between turns.
  const activeThreadLiveTokenUsage = useMemo(
    () =>
      latestProviderTurnTokenUsage(
        serverProjection?.providerTurns ?? [],
        activeContextProviderThread,
        serverProjection?.attempts,
        serverProjection?.runs,
      ),
    [
      serverProjection?.providerTurns,
      activeContextProviderThread,
      serverProjection?.attempts,
      serverProjection?.runs,
    ],
  );
  const generationByRunId = useMemo(
    () => generationsByRun(serverProjection?.attempts ?? [], serverProjection?.providerTurns ?? []),
    [serverProjection?.attempts, serverProjection?.providerTurns],
  );
  const { items: serverUserItems, messageCount: serverUserMessageCount } = projectThreadUserItems(
    routeThreadKey,
    { visibleTurnItems: serverVisibleTurnItems },
  );
  const serverThreadHistory = useThreadHistory(routeThreadDetailRef);
  const threadHistoryControls = useMemo<MessagesTimelineHistoryControls | undefined>(() => {
    if (routeThreadDetailRef === null || !shouldShowLoadEarlierControl(serverThreadHistory)) {
      return undefined;
    }
    return {
      hasMoreHistory: serverThreadHistory.hasMoreHistory,
      historyCursor: serverThreadHistory.historyCursor,
      loading: serverThreadHistory.loading,
      error: serverThreadHistory.error,
      unavailableEntryId: serverThreadHistory.unavailableEntryId,
      windows: serverThreadHistory.windows,
      onLoadEarlier: (throughEntryId, cursor) => {
        void loadEarlierThreadHistory({
          environmentId: routeThreadDetailRef.environmentId,
          input: {
            threadId: routeThreadDetailRef.threadId,
            ...(throughEntryId === undefined
              ? {}
              : { throughEntryId, position: "around" as const }),
            ...(cursor === undefined ? {} : { position: { cursor } }),
          },
        });
      },
    };
  }, [loadEarlierThreadHistory, routeThreadDetailRef, serverThreadHistory]);
  const settings = useEnvironmentSettings(environmentId);
  const clientSettingsHydrated = useClientSettingsHydrated();
  // Store actions are stable. Subscribing to each one checks its snapshot on every edit.
  const {
    setStickyModelSelection: setStickyComposerModelSelection,
    setPrompt: setComposerDraftPrompt,
    setTerminalContexts: setComposerDraftTerminalContexts,
    setPreviewAnnotations: setComposerDraftPreviewAnnotations,
    setReviewComments: setComposerDraftReviewComments,
    setThreadContexts: setComposerDraftThreadContexts,
    setModelSelection: setComposerDraftModelSelection,
    setAutoModel: setComposerDraftAutoModel,
    setRuntimeMode: setComposerDraftRuntimeMode,
    setInteractionMode: setComposerDraftInteractionMode,
    clearComposerContent: clearComposerDraftContent,
    setDraftThreadContext,
    getDraftSessionByLogicalProjectKey,
    getDraftSession,
    setLogicalProjectDraftThreadId,
  } = readComposerDraftStore();
  const timestampFormat = settings.timestampFormat;
  const navigate = useNavigate();
  const onOpenWrapped = useCallback(() => void navigate({ to: "/wrapped" }), [navigate]);
  const router = useRouter();
  // Only a citation link into this chat selects anything, so other navigations
  // never re-render it (a kept, hidden chat would otherwise render on reveal).
  const citationLocation = useLocation({
    select: (location) => {
      const citation = assistantCitationFromLocation(location.href);
      return citation?.environmentId === environmentId && citation.threadId === threadId
        ? {
            href: location.href,
            key: location.state.assistantCitationActivation ?? location.state.__TSR_key,
          }
        : null;
    },
  });
  const citationHref = citationLocation?.href ?? null;
  const citationKey = citationLocation?.key ?? citationHref;
  const citationRequest = useMemo<AssistantCitationRequest | null>(() => {
    const citation = citationHref === null ? null : assistantCitationFromLocation(citationHref);
    return citation && citationKey !== null ? { citation, key: citationKey } : null;
  }, [citationHref, citationKey]);
  const resolvedTheme = useResolvedTheme();
  const [uiMode] = useUiMode();
  const routeLineage = serverThread?.lineage ?? serverProjection?.thread.lineage;
  // The Agents panel mounts its own family. An ordinary parent transcript
  // needs only live children from the shell and individual linked chats, and a
  // subagent's chat itself and its parents.
  const wholeFamily = uiMode === "discord";
  useThreadFamily(
    routeKind === "server" ? environmentId : null,
    routeLineage && wholeFamily
      ? routeLineage.rootThreadId
      : routeLineage?.relationshipToParent === "subagent"
        ? threadId
        : null,
    wholeFamily ? "all" : "newest",
  );
  const discordMemberListFits = useMediaQuery("(min-width: 1200px)");
  const [discordMembersOpen] = useLocalStorage(
    "t3code:discord:members-open:v1",
    true,
    BooleanSchema,
  );
  const {
    draftRuntimeMode,
    draftInteractionMode,
    draftActiveProvider,
    draftSelectedModelSelection,
    composerHasAttachments,
    composerHasNonPromptContent,
    draftModelPickedByUser,
    draftAutoChoice,
    draftAccountPinned,
  } = useComposerDraftStore(
    useShallow((store) => {
      const draft = store.getComposerDraft(composerDraftTarget);
      return {
        draftRuntimeMode: draft?.runtimeMode ?? null,
        draftInteractionMode: draft?.interactionMode ?? null,
        draftActiveProvider: draft?.activeProvider ?? null,
        draftSelectedModelSelection: draft?.activeProvider
          ? (draft.modelSelectionByProvider[draft.activeProvider] ?? null)
          : null,
        composerHasAttachments: (draft?.images.length ?? 0) > 0 || (draft?.files.length ?? 0) > 0,
        composerHasNonPromptContent: draft
          ? composerDraftHasUserContent({ ...draft, prompt: "" })
          : false,
        draftModelPickedByUser: draft?.modelSelectionExplicit === true,
        draftAutoChoice: draft?.activeProvider ? draft.modelAuto === true : undefined,
        draftAccountPinned: draft?.modelAccountPinned === true,
      };
    }),
  );
  // Text stays local; existing thread settings follow the shared server shell.
  // Never replay old persisted picks, including drafts saved before this rule.
  const composerRuntimeMode = serverThread?.runtimeMode ?? draftRuntimeMode;
  const composerInteractionMode = serverThread?.interactionMode ?? draftInteractionMode;
  const pendingAccountMove = serverProjection?.thread.pendingAccountMove;
  const composerSelectedModelSelection =
    pendingAccountMove?.modelSelection ??
    serverThread?.modelSelection ??
    draftSelectedModelSelection;
  const composerActiveProvider = composerSelectedModelSelection?.instanceId ?? draftActiveProvider;
  const promptRef = useRef("");
  const composerImagesRef = useRef<ComposerImageAttachment[]>([]);
  const composerFilesRef = useRef<ComposerFileAttachment[]>([]);
  const composerTerminalContextsRef = useRef<TerminalContextDraft[]>([]);
  const composerRef = useRef<ChatComposerHandle | null>(null);
  const globalComposerRef = useComposerHandleContext();

  const branchToolbarRef = useRef<BranchToolbarHandle>(null);
  const pasteAsTextShortcutUntilRef = useRef(0);
  const [restingComposerControlsHost, setRestingComposerControlsHost] =
    useElementState<HTMLDivElement>();
  const [restingComposerControlsVisible, setRestingComposerControlsVisible] = useState(false);
  const citeAssistantText = (
    citation: AssistantCitation,
    sourceAnchor: AssistantCitationSourceAnchor,
  ) => {
    const inserted = composerRef.current?.citeAssistantText(citation, sourceAnchor) ?? false;
    if (!inserted) {
      toastManager.add({
        type: "warning",
        title: "The composer is not ready",
        description: "Try citing the selection after the connection or pending input is resolved.",
      });
    }
    return inserted;
  };
  const citeAssistantTextStable = useStableCallback(citeAssistantText);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [isWorkspaceFileDragActive, setIsWorkspaceFileDragActive] = useState(false);
  const [expandedImage, setExpandedImage] = useState<ExpandedImagePreview | null>(null);
  useEffect(() => {
    const item = expandedImage?.images[expandedImage.index];
    if (item?.type !== "video" || item.src === null || !item.src.startsWith("blob:")) return;
    const src = item.src;
    return () => revokeBlobPreviewUrl(src);
  }, [expandedImage]);
  // Last live snapshot from the setup stream. The server drops a finished
  // snapshot after a grace period and emits null; holding it here bridges the
  // gap until the settled activity arrives on the thread projection.
  const [worktreeSetupRef, setWorktreeSetupRef] = useState<{
    environmentId: EnvironmentId;
    threadId: ThreadId;
    ownerKey: string;
  } | null>(null);
  const [heldWorktreeSetup, setHeldWorktreeSetup] = useState<HeldWorktreeSetup | null>(null);
  // Set by "Work locally": the draft whose restored message should be resent
  // once the cancelled dispatch has settled and the draft is in local mode.
  // Keyed by draft id so a bootstrap rotating the thread id keeps it, while
  // moving to another draft drops it without an effect.
  const [workLocallyResendDraftId, setWorkLocallyResendDraftId] = useState<DraftId | null>(null);
  // The draft route reuses this component across drafts, so a resend recorded
  // for one draft must not fire when the user comes back to it later.
  useEffect(() => {
    if (workLocallyResendDraftId !== null && workLocallyResendDraftId !== draftId) {
      setWorkLocallyResendDraftId(null);
    }
  }, [draftId, workLocallyResendDraftId]);
  const [feedbackSubmissionsByThreadKey, setFeedbackSubmissionsByThreadKey] = useState<
    Record<string, ReadonlyArray<CodexFeedbackSubmission>>
  >({});
  const feedbackSubmissions =
    feedbackSubmissionsByThreadKey[routeThreadKey] ?? EMPTY_FEEDBACK_SUBMISSIONS;
  const feedbackUploading = feedbackSubmissions.some(
    (submission) => submission.status === "uploading",
  );
  const [localDraftErrorsByDraftId, setLocalDraftErrorsByDraftId] = useState<
    Record<string, LocalThreadErrorEntry>
  >({});
  const [localServerErrorsByThreadKey, setLocalServerErrorsByThreadKey] = useState<
    Record<string, LocalThreadErrorEntry>
  >({});
  const isRevertingCheckpoint = useComposerDraftStore((store) =>
    store.rewindingThreadKeys.has(routeThreadKey),
  );
  const userInputResponsesInFlight = useRef(new Set<string>());
  const [respondingRequestIds, setRespondingRequestIds] = useState<RuntimeRequestId[]>([]);
  const respondingRequestIdsRef = useRef<RuntimeRequestId[]>([]);

  useEffect(() => {
    setIsWorkspaceFileDragActive(false);
  }, [draftId, routeThreadKey]);

  useEffect(() => {
    if (!isWorkspaceFileDragActive) return;
    const clearWorkspaceFileDrag = () => setIsWorkspaceFileDragActive(false);
    window.addEventListener("dragend", clearWorkspaceFileDrag);
    return () => window.removeEventListener("dragend", clearWorkspaceFileDrag);
  }, [isWorkspaceFileDragActive]);
  const [respondingUserInputRequestIds, setRespondingUserInputRequestIds] = useState<
    RuntimeRequestId[]
  >([]);
  // In a store, not view state: this view remounts per chat, and a
  // half-answered question card must survive switching chats.
  const pendingUserInputAnswersByRequestId = usePendingUserInputDraftStore(
    (state) => state.answersByRequestKey,
  );
  const setPendingUserInputAnswersByRequestId = usePendingUserInputDraftStore(
    (state) => state.setAnswersByRequestKey,
  );
  const pendingUserInputQuestionIndexByRequestId = usePendingUserInputDraftStore(
    (state) => state.questionIndexByRequestKey,
  );
  const setPendingUserInputQuestionIndexByRequestId = usePendingUserInputDraftStore(
    (state) => state.setQuestionIndexByRequestKey,
  );
  const shouldUsePlanSidebarSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const isMobileViewport = useMediaQuery("max-sm");
  const [workspaceLayoutElement, setWorkspaceLayoutElement] = useElementState<HTMLDivElement>();
  const threadPanelPopoverAnchorRef = useRef<HTMLButtonElement | null>(null);
  // Tracks whether the user explicitly dismissed the sidebar for the active turn.
  // When set, the thread-change reset effect will open the sidebar instead of closing it.
  // Used by "Implement in a new thread" to carry the sidebar-open intent across navigation.
  const [terminalFocusRequestId, setTerminalFocusRequestId] = useState(0);
  const [panelTerminalFocusRequestId, setPanelTerminalFocusRequestId] = useState(0);
  const [pullRequestDialogState, setPullRequestDialogState] =
    useState<PullRequestDialogState | null>(null);
  const [terminalUiLaunchContext, setTerminalUiLaunchContext] =
    useState<TerminalLaunchContext | null>(null);
  const [attachmentPreviewHandoffByMessageId, setAttachmentPreviewHandoffByMessageId] = useState<
    Record<string, Array<string | undefined>>
  >({});
  const [pendingServerThreadEnvMode, setPendingServerThreadEnvMode] =
    useState<DraftThreadEnvMode | null>(null);
  const [pendingServerThreadBranch, setPendingServerThreadBranch] = useState<string | null>();
  const [
    pendingServerThreadStartFromOriginByThreadId,
    setPendingServerThreadStartFromOriginByThreadId,
  ] = useState<Record<string, boolean>>({});
  const [lastInvokedScriptByProjectId, setLastInvokedScriptByProjectId] = useLocalStorage(
    LAST_INVOKED_SCRIPT_BY_PROJECT_KEY,
    {},
    LastInvokedScriptByProjectSchema,
  );
  const legendListRef = useRef<LegendListRef | null>(null);
  const timelinePromptNavigationRef = useRef<TimelinePromptNavigation | null>(null);
  const getTimelineScrollableNode = () => legendListRef.current?.getScrollableNode() ?? null;
  const getTimelineScrollableNodeStable = useStableCallback(getTimelineScrollableNode);
  const [composerOverlayElement, setComposerOverlayElement] = useElementState<HTMLDivElement>();
  // Space the timeline keeps clear above its end. Tracks the overlay while the
  // composer is expanded and holds that height while it rests, so the resting
  // composer never exposes rows that its expansion will cover.
  // Starts at the last chat's, which is nearly always right: from 0, every new view rendered
  // and laid out its timeline twice before it was first painted.
  const [measuredTimelineInset, setComposerTimelineInset] = useState(lastComposerSpace.inset);
  // The window's first chat has no such height. Its timeline waits until the composer is measured,
  // still before the first paint: opened without it, the list ended behind the composer and the
  // messages jumped up a moment later.
  const [composerMeasured, setComposerMeasured] = useState(lastComposerSpace.inset > 0);
  const composerTimelineInsetRef = useRef(0);
  const composerRestingRef = useRef(false);
  // False while a status bar stands in for the composer (a native subagent).
  const composerMountedRef = useRef(true);
  const [measuredClearance, setScrollToEndClearance] = useState(lastComposerSpace.clearance);
  const scrollToEndButtonRef = useRef<HTMLButtonElement>(null);
  const isAtEndRef = useRef(true);
  const isTimelineAtLogicalEnd = () =>
    resolveTimelineIsAtEnd(legendListRef.current?.getState()) ?? isAtEndRef.current;
  const isTimelineAtLogicalEndStable = useStableCallback(isTimelineAtLogicalEnd);
  // Most chats need neither a resting composer nor room for a banner. Keep the list's
  // latest measurement for either one without redrawing the chat when it starts scrolling.
  const [timelineOverflow] = useState(() => createStore(() => false));
  const timelineOverflows = useStore(
    timelineOverflow,
    (overflows) => settings.composerCollapseOnScroll && overflows,
  );
  const attachmentPreviewHandoffByMessageIdRef = useRef<Record<string, Array<string | undefined>>>(
    {},
  );
  const attachmentPreviewPromotionInFlightByMessageIdRef = useRef<Record<string, true>>({});
  const fanoutStateAtom = draftFanoutStateAtom(routeThreadKey);
  const {
    waitingForConnection: isConnecting,
    selections: multipleModelSelections,
    sendInFlight: sendInFlightRef,
    unconfirmedSend: unconfirmedSendRef,
    uncertainSubmissions: uncertainMultipleSubmissionsRef,
  } = useAtomValue(fanoutStateAtom);
  const [optimisticUserMessages, setOptimisticUserMessages] = useOptimisticUserMessages({
    routeThreadKey,
    threadId,
    sendInFlight: sendInFlightRef,
  });
  /** The latest message sent from this composer: what a next one waits for. */
  const messageSendRef = useRef<SendInFlight | null>(null);
  // Retry on an unconfirmed send's notice sends the restored draft through the composer's path.
  const retryUnconfirmedSendRef = useRef<
    ((mode: ComposerDispatchMode, intent: ComposerSubmissionIntent) => void) | null
  >(null);
  // Sends bind to the connection session they dispatch on, so a marker left from before a
  // reconnect never holds the composer. Read only from handlers.
  const readSendConnection = (): SendConnection | null => {
    const state = appAtomRegistry.get(environmentCatalog.stateAtom(environmentId));
    return AsyncResult.isSuccess(state) ? state.value : null;
  };
  const isSendInFlight = () => sendInFlightBlocks(sendInFlightRef.current, readSendConnection());
  const claimSend = () => {
    const send = claimSendInFlight(sendInFlightRef, readSendConnection());
    return {
      send,
      settle: <A,>(step: Promise<AtomCommandResult<A, unknown>>) =>
        settleWithinSession(step, {
          send,
          readConnection: readSendConnection,
          subscribe: (onChange) =>
            appAtomRegistry.subscribe(environmentCatalog.stateAtom(environmentId), onChange),
        }),
    };
  };
  const releaseSend = (send: SendInFlight) => releaseSendInFlight(sendInFlightRef, send);
  const [resumingThreadKeys, setResumingThreadKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const isResuming = resumingThreadKeys.has(routeThreadKey);
  const composerSendGenerationRef = useRef(0);
  const setMultipleModelSelections = (
    selections: SetStateAction<ReadonlyArray<ModelSelection> | null>,
  ) => {
    appAtomRegistry.update(fanoutStateAtom, (current) => ({
      ...current,
      selections: typeof selections === "function" ? selections(current.selections) : selections,
    }));
  };
  const setMultipleModelSelectionsStable = useStableCallback(setMultipleModelSelections);
  const multipleModelSelectionsRef = useCommittedRef(multipleModelSelections);
  const environmentUnavailableSendToastSlotRef = useRef(0);
  const feedbackUploadsInFlightRef = useRef(new Set<string>());
  const terminalUiOpenByThreadRef = useRef<Record<string, boolean>>({});

  const terminalUiState = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, routeThreadRef),
  );
  const storeSetTerminalOpen = useTerminalUiStateStore((s) => s.setTerminalOpen);
  const storeEnsureTerminal = useTerminalUiStateStore((state) => state.ensureTerminal);
  const storeSplitTerminal = useTerminalUiStateStore((s) => s.splitTerminal);
  const storeSplitTerminalVertical = useTerminalUiStateStore((s) => s.splitTerminalVertical);
  const storeNewTerminal = useTerminalUiStateStore((s) => s.newTerminal);
  const [mountedTerminalThreadKeys, setMountedTerminalThreadKeys] = useState<string[]>([]);
  const mountedTerminalThreadRefs = useMemo(
    () =>
      mountedTerminalThreadKeys.flatMap((mountedThreadKey) => {
        const mountedThreadRef = parseScopedThreadKey(mountedThreadKey);
        return mountedThreadRef ? [{ key: mountedThreadKey, threadRef: mountedThreadRef }] : [];
      }),
    [mountedTerminalThreadKeys],
  );

  const fallbackDraftProjectRef = draftThread
    ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
    : null;
  const fallbackDraftProject = useProject(fallbackDraftProjectRef);
  const harnessDefaultsQuery = useEnvironmentQuery(
    serverEnvironment.harnessDefaultsState({ environmentId, input: {} }),
  );
  const stickyActiveProvider = useComposerDraftStore((store) => store.stickyActiveProvider);
  const stickyAutoModel = useComposerDraftStore((store) => store.stickyAutoModel);
  const stickyModelSelectionByProvider = useComposerDraftStore(
    (store) => store.stickyModelSelectionByProvider,
  );
  const stickyOptionsByModelByProvider = useComposerDraftStore(
    (store) => store.stickyOptionsByModelByProvider,
  );
  const localDraftError = serverThread
    ? null
    : ((draftId ? localDraftErrorsByDraftId[draftId]?.message : null) ?? null);
  const localServerError = localServerErrorsByThreadKey[routeThreadKey]?.message ?? null;
  // Draft errors are keyed by draftId while server errors are keyed by thread
  // key, so a pending draft entry must migrate when the server thread loads or
  // a failed send would silently disappear on promotion. When both keys hold
  // an entry, the most recent write wins.
  useEffect(() => {
    if (!serverThread || !draftId) {
      return;
    }
    const pendingDraftEntry = localDraftErrorsByDraftId[draftId];
    if (pendingDraftEntry === undefined) {
      return;
    }
    setLocalDraftErrorsByDraftId((existing) => {
      if (existing[draftId] === undefined) {
        return existing;
      }
      const next = { ...existing };
      delete next[draftId];
      return next;
    });
    setLocalServerErrorsByThreadKey((existing) => {
      const currentEntry = existing[routeThreadKey];
      if (
        currentEntry !== undefined &&
        (currentEntry.at > pendingDraftEntry.at ||
          currentEntry.message === pendingDraftEntry.message)
      ) {
        return existing;
      }
      return {
        ...existing,
        [routeThreadKey]: pendingDraftEntry,
      };
    });
  }, [draftId, localDraftErrorsByDraftId, routeThreadKey, serverThread]);
  // Fixed while this view is mounted: an open draft must not change account as limits tick.
  const [draftClock] = useState(() => Date.now());
  const localDraftThread = useMemo(
    () =>
      draftThread
        ? buildLocalDraftThread(
            threadId,
            draftThread,
            resolveNewChatModelSelection({
              providers: environmentById.get(environmentId)?.serverConfig?.providers ?? [],
              harnessDefaults: harnessDefaultsQuery.data,
              fallbackSelection: resolveProjectSettings(
                settings,
                fallbackDraftProject?.id ?? null,
                fallbackDraftProject ?? undefined,
              ).settings.defaultModelSelection,
              stickyActiveProvider,
              stickyModelSelectionByProvider,
              stickyOptionsByModelByProvider,
              rerouteSticky: rerouteStickyModel(settings.providerModelPreferences),
              balanceAccounts: settings.balanceAccounts
                ? {
                    now: draftClock,
                    accepts: accountAcceptsModel(settings, fallbackDraftProject?.id ?? null),
                  }
                : null,
            }) ?? NO_PROVIDER_MODEL_SELECTION,
          )
        : undefined,
    [
      draftClock,
      draftThread,
      environmentById,
      environmentId,
      fallbackDraftProject,
      harnessDefaultsQuery.data,
      settings,
      stickyActiveProvider,
      stickyModelSelectionByProvider,
      stickyOptionsByModelByProvider,
      threadId,
    ],
  );
  const isServerThread = serverThread !== null;
  const activeThread = isServerThread ? serverThread : localDraftThread;
  // The projection changes with every piece of streamed text; these runs rarely do.
  const [keep] = useState(createChatKeepers);
  const serverLatestRun = useMemo(
    () =>
      keep.latestRun(serverProjection === null ? null : deriveLatestThreadRun(serverProjection)),
    [keep, serverProjection],
  );
  const serverActivityRun = useMemo(
    () =>
      keep.activityRun(
        serverProjection === null ? null : deriveThreadActivityRun(serverProjection),
      ),
    [keep, serverProjection],
  );
  const serverRuntime = useMemo(
    () => (serverProjection === null ? null : deriveThreadRuntime(serverProjection)),
    [serverProjection],
  );
  const runlessWorkStartedAt = useMemo(
    () => (serverProjection === null ? null : deriveRunlessWorkStartedAt(serverProjection)),
    [serverProjection],
  );
  const providerSubagentStatus = useMemo(
    () => (serverProjection === null ? null : deriveProviderSubagentStatus(serverProjection)),
    [serverProjection],
  );
  const isProviderSubagent =
    serverThread !== null && isProviderNativeSubagentThread(serverThread.source);
  const supportsProviderSwitchingViaHandoff = useMemo(
    () => threadSupportsProviderHandoff(serverProjection),
    [serverProjection],
  );
  // Until the chat itself has loaded, the chat list's copy says whether it works: without it a
  // chat just started from here, or one opened mid-turn, looked idle until its messages came.
  const loadedServerThread = isServerThread && serverProjection !== null;
  const activeLatestRun = loadedServerThread ? serverLatestRun : (activeThread?.latestRun ?? null);
  const activeActivityRun = loadedServerThread
    ? serverActivityRun
    : (activeThread?.latestRun ?? null);
  const activeRuntime = loadedServerThread ? serverRuntime : (activeThread?.runtime ?? null);
  const hasHeldQueuedRuns =
    isServerThread &&
    serverProjection?.runs.some((run) => run.status === "queued" && run.queueHeld === true) ===
      true;
  const resumableRunId = useMemo(() => {
    if (!isServerThread || serverProjection === null) return null;
    const run = latestExecutedRun(serverProjection.runs);
    if (run?.status === "interrupted") return run.id;
    return run?.status === "failed" &&
      serverRuntime?.lastErrorClass === "usage_limit" &&
      latestRootProviderFailure(run, serverProjection.turnItems)?.class === "usage_limit"
      ? run.id
      : null;
  }, [isServerThread, serverProjection, serverRuntime?.lastErrorClass]);
  const parentSubagentThreadId =
    activeThread?.lineage.relationshipToParent === "subagent"
      ? activeThread.lineage.parentThreadId
      : null;
  const parentSubagentEnvironmentId =
    activeThread?.lineage.parentEnvironmentId ?? activeThread?.environmentId ?? null;
  const parentSubagentThreadRef = useMemo(() => {
    if (parentSubagentEnvironmentId === null || parentSubagentThreadId === null) {
      return null;
    }
    return scopeThreadRef(parentSubagentEnvironmentId, parentSubagentThreadId);
  }, [parentSubagentEnvironmentId, parentSubagentThreadId]);
  const parentSubagentThread = useSteadyThreadShell(parentSubagentThreadRef);
  const privateLabel = usePrivacyLabel();
  const privacyMode = usePrivacyMode();
  const parentThreadLink = useMemo(
    () =>
      parentSubagentThreadRef === null
        ? null
        : {
            ...parentSubagentThreadRef,
            title: privateLabel(
              "Chat",
              parentSubagentThreadRef.threadId,
              parentSubagentThread?.title ?? "Parent chat",
            ),
          },
    [parentSubagentThread?.title, parentSubagentThreadRef, privateLabel],
  );
  const threadError = isServerThread
    ? (localServerError ?? serverRuntime?.lastError ?? null)
    : localDraftError;
  // Dismissals can only mask the shown error, never clear it: a server thread
  // keeps its error in session.lastError, so clearing the local shadow would
  // just fall through to the persisted one. Mask the current error until a
  // different error, or a later failure with the same text, arrives, mirroring
  // the provider status banner.
  const threadErrorBannerKey = getThreadErrorBannerKey(
    routeThreadKey,
    threadError,
    threadErrorIsServerRuntime({
      isServerThread,
      localServerError,
      runtimeError: serverRuntime?.lastError ?? null,
    })
      ? (serverRuntime?.lastErrorSource ?? null)
      : null,
  );
  const visibleThreadError = shouldShowThreadErrorBanner(
    routeThreadKey,
    threadError,
    isThreadErrorBannerDismissedForSession(threadErrorBannerKey),
  )
    ? threadError
    : null;
  // Dismissing only mutates the session-scoped mask set, which does not
  // trigger a render on its own; setThreadError(null) can also bail when the
  // local shadow is already empty and the banner is driven purely by
  // session.lastError. Bump a tick so the banner hides immediately. Mirrors
  // the branch mismatch banner.
  const [, setThreadErrorBannerDismissTick] = useState(0);
  const defaultRuntimeMode = resolveProjectSettings(settings, activeThread?.projectId ?? null)
    .settings.defaultRuntimeMode;
  // Implicit drafts follow their current project/environment, including retargets.
  // Explicit composer choices and existing server threads retain their permissions.
  const runtimeMode =
    composerRuntimeMode ??
    (isServerThread ? activeThread?.runtimeMode : undefined) ??
    defaultRuntimeMode;
  const isLocalDraftThread = !isServerThread && localDraftThread !== undefined;
  const canCheckoutPullRequestIntoThread = canWriteSourceControl && isLocalDraftThread;
  const activeThreadId = activeThread?.id ?? null;
  // Prefer the larger of turn-item-committed ids and projection messages so
  // env lock does not unlock while turn items lag projection hydration.
  const activeMessageCount = isServerThread
    ? Math.max(serverUserMessageCount, serverProjection?.messages.length ?? 0)
    : 0;
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: activeThread?.environmentId ?? null,
    threadId: activeThreadId,
  });
  const activeThreadKnownSessionsRaw = useKnownTerminalSessions({
    environmentId: activeThread?.environmentId ?? null,
    threadId: activeThreadId,
  });
  const activeThreadKnownSessions = useMemo(() => {
    if (activeThreadId === null || activeThreadKnownSessionsRaw === null) {
      return [];
    }
    return activeThreadKnownSessionsRaw.filter(
      (session) => session.target.threadId === activeThreadId,
    );
  }, [activeThreadId, activeThreadKnownSessionsRaw]);
  const { closeSession, canClose: canCloseTerminal } =
    useCloseTerminalSession(activeThreadKnownSessions);
  const activeServerOrderedTerminalIds = useMemo(
    () => activeThreadKnownSessions.map((session) => session.target.terminalId),
    [activeThreadKnownSessions],
  );
  const activeKnownTerminalIds = useMemo(
    () => [...new Set([...activeServerOrderedTerminalIds, ...terminalUiState.terminalIds])],
    [activeServerOrderedTerminalIds, terminalUiState.terminalIds],
  );
  const activeTerminalLabelsById = useMemo(() => {
    const labels = new Map<string, string>();
    for (const session of activeThreadKnownSessions) {
      labels.set(
        session.target.terminalId,
        resolveTerminalSessionLabel(session.target.terminalId, session.state.summary),
      );
    }
    return labels;
  }, [activeThreadKnownSessions]);
  const activeThreadRef = useActiveThreadRef(activeThread);
  useForgetClosedTerminalIds(
    activeThreadRef,
    activeThreadKnownSessionsRaw === null ? null : activeThreadKnownSessions,
  );
  const terminalHandoff = useTerminalHandoff(isServerThread ? activeThreadRef : null);
  const activeThreadKey = activeThreadRef ? scopedThreadKey(activeThreadRef) : null;
  const activeEnvironmentServerBrowser = useEnvironmentSupportsServerBrowser(
    activeThreadRef?.environmentId ?? null,
  );
  const activeEnvironmentConfigLoaded =
    useServerConfig(activeThreadRef?.environmentId ?? null) !== null;
  const browserAvailable = usePreviewAvailable(activeThreadRef?.environmentId ?? null);
  const previewPanelInlineSize = usePreviewPanelInlineSize(undefined, {
    container: splitPane?.dock?.parentElement ?? workspaceLayoutElement,
    widthStorageKey: settings.sharedPanelWidth
      ? undefined
      : `${CHAT_PANEL_WIDTH}${activeThreadKey}`,
  });
  const activeThreadShell = useSteadyThreadShell(isServerThread ? activeThreadRef : null, true);
  const timelineThreadError =
    serverRuntime?.status === "failed" &&
    serverRuntime.lastErrorClass === "usage_limit" &&
    activeThreadShell?.latestRun &&
    visibleThreadError === serverRuntime.lastError
      ? null
      : visibleThreadError;

  const [timelineAnchor, setTimelineAnchor] = useState<{
    readonly threadKey: string | null;
    readonly messageId: MessageId | null;
  }>({ threadKey: activeThreadKey, messageId: null });
  if (timelineAnchor.threadKey !== activeThreadKey) {
    setTimelineAnchor({ threadKey: activeThreadKey, messageId: null });
  }
  const timelineAnchorMessageId = timelineAnchor.messageId;
  // Release the turn anchor once its run finishes. LegendList sizes the
  // anchored end-space filler for the geometry at anchor time and never
  // recomputes it, so a lingering anchor leaves stale filler height behind
  // the composer — phantom scroll range on threads whose content fits.
  const anchorRunSettled = useMemo(() => {
    if (timelineAnchorMessageId === null) return false;
    const anchorRun = serverProjection?.runs.find(
      (run) => run.userMessageId === timelineAnchorMessageId,
    );
    if (anchorRun === undefined) return false;
    return (
      anchorRun.status !== "preparing" &&
      anchorRun.status !== "queued" &&
      anchorRun.status !== "starting" &&
      anchorRun.status !== "running" &&
      anchorRun.status !== "waiting"
    );
  }, [serverProjection, timelineAnchorMessageId]);
  useEffect(() => {
    if (!anchorRunSettled) return;
    setTimelineAnchor({ threadKey: activeThreadKey, messageId: null });
  }, [anchorRunSettled, activeThreadKey]);
  const activeRightPanelKind = useRightPanelStore((state) =>
    selectActiveRightPanel(state.byThreadKey, activeThreadRef),
  );
  const diffOpen = activeRightPanelKind === "diff";
  const rightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, activeThreadRef),
  );
  const activeRightPanelSurface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, activeThreadRef),
  );
  const activePreviewState = useThreadPreviewState(activeThreadRef);
  const activePreviewServerEpoch = activePreviewState.serverEpoch;
  // Unknown until the computer's settings are here: just after a reload it may still have the tabs.
  const previewSessionsReady = activeEnvironmentServerBrowser
    ? activePreviewState.listLoaded
    : activeEnvironmentConfigLoaded;
  const resolvePreviewRuntimeTabId = useMemo(
    () =>
      activeThreadRef
        ? (tabId: string) => previewRuntimeTabId(activeThreadRef, activePreviewServerEpoch, tabId)
        : undefined,
    [activeThreadRef, activePreviewServerEpoch],
  );
  const activePreviewMiniPlayer = usePreviewMiniPlayerStore((state) =>
    selectThreadPreviewMiniPlayer(state.byThreadKey, activeThreadRef),
  );
  const panelTerminalIds = useMemo(
    () =>
      new Set(
        rightPanelState.surfaces.flatMap((surface) =>
          surface.kind === "terminal" ? surface.terminalIds : [],
        ),
      ),
    [rightPanelState.surfaces],
  );
  const allocatableActiveTerminalIds = useMemo(
    () => [...new Set([...activeKnownTerminalIds, ...panelTerminalIds])],
    [activeKnownTerminalIds, panelTerminalIds],
  );
  const canReuseTerminal = activeThreadKnownSessionsRaw !== null;
  const allocateTerminalId = () =>
    nextTerminalId(
      allocatableActiveTerminalIds,
      canReuseTerminal && readEnvironmentScope(environmentId, AuthTerminalReadScope)
        ? undefined
        : randomUUID(),
    );
  const previewPanelOpen = activeRightPanelKind === "preview" && browserAvailable;
  const rightPanelOpen = paneFocused && rightPanelState.isOpen;
  const {
    active: panelAnimationsActive,
    durationMs: panelAnimationDurationMs,
    exitDurationMs: panelExitDurationMs,
  } = usePanelAnimationSettings();
  const activeTerminalDrawerPresence = usePanelPresence(
    Boolean(activeThreadKey && terminalUiState.terminalOpen),
    true,
    panelAnimationsActive,
    activeThreadKey,
    panelExitDurationMs,
  );
  const rightPanelPresenceValue = useMemo(
    () => ({
      activeSurface: activeRightPanelSurface,
      surfaces: rightPanelState.surfaces,
    }),
    [activeRightPanelSurface, rightPanelState.surfaces],
  );
  const rightPanelPresence = usePanelPresence(
    rightPanelOpen && activeThreadRef !== null,
    rightPanelPresenceValue,
    panelAnimationsActive,
    activeThreadKey,
    panelExitDurationMs,
  );
  const rightPanelPresent = paneFocused && rightPanelPresence.present;
  const rightPanelControlsInPanel =
    shouldUsePlanSidebarSheet && rightPanelPresent && rightPanelOpen;
  const rightPanelControlsAtRoot = rightPanelPresent && !shouldUsePlanSidebarSheet;
  const renderedRightPanelSurface = rightPanelPresence.value?.activeSurface ?? null;
  const renderedRightPanelSurfaces = rightPanelPresence.value?.surfaces ?? [];
  const previewMiniPlayerVisible = shouldRenderPreviewMiniPlayer(
    activePreviewMiniPlayer?.source ?? null,
    renderedRightPanelSurface,
  );
  const canMaximizeRightPanel = rightPanelOpen && !shouldUsePlanSidebarSheet;
  const rightPanelMaximized = canMaximizeRightPanel && rightPanelState.maximized === true;
  const drawerCovered = rightPanelControlsInPanel || rightPanelMaximized;
  const drawerVisible = terminalUiState.terminalOpen && !drawerCovered;
  const rightPanelFocusRef = useRef<HTMLDivElement>(null);
  const inlineRightPanelOwnsTitleBar = rightPanelOpen && !shouldUsePlanSidebarSheet;
  const [threadPanelPresentation, setThreadPanelPresentation] =
    useState<ThreadPanelPresentation>("inline");
  const [threadPanelPopoverHandle] = useState(PopoverCreateHandle);

  useEffect(() => {
    if (!activeThreadRef || !previewSessionsReady) return;
    const hiddenTabIds = new Set(
      Object.values(activePreviewState.sessions)
        .filter((session) => session.runtime === "server" && session.reveal === false)
        .map((session) => session.tabId),
    );
    useRightPanelStore
      .getState()
      .reconcileBrowserSurfaces(
        activeThreadRef,
        browserAvailable ? Object.keys(activePreviewState.sessions) : [],
        hiddenTabIds,
      );
  }, [activePreviewState.sessions, activeThreadRef, browserAvailable, previewSessionsReady]);

  useEffect(() => {
    const source = activePreviewMiniPlayer?.source;
    if (
      activeThreadRef &&
      previewSessionsReady &&
      source?.kind === "browser" &&
      !activePreviewState.sessions[source.tabId]
    ) {
      usePreviewMiniPlayerStore.getState().close(activeThreadRef);
    }
  }, [activePreviewMiniPlayer, activePreviewState.sessions, activeThreadRef, previewSessionsReady]);
  const latestRunSettled = isLatestRunSettled(activeLatestRun, activeRuntime);
  const activePlan = useMemo(
    () => keep.plan(deriveActivePlanState(serverProjection, activeActivityRun?.runId)),
    [activeActivityRun?.runId, keep, serverProjection],
  );
  // The live progress card (token use High) shows the same stages with times, so it replaces
  // the Tasks tab while it is up.
  const activeLiveProgress = activeThreadShell?.source.liveProgress;
  // Tasks progress for the running turn's own plan only — deriveActivePlanState
  // falls back to older runs' plans, which must not label fresh work.
  const activeComposerTasksProgress = useMemo(() => {
    if (
      activeLiveProgress !== undefined ||
      isLatestRunSettled(activeActivityRun, activeRuntime) ||
      !activePlan ||
      activePlan.runId !== (activeActivityRun?.runId ?? null)
    ) {
      return keep.tasksProgress(null);
    }
    const totalSteps = activePlan.steps.length;
    if (totalSteps === 0) return keep.tasksProgress(null);
    const completedSteps = activePlan.steps.filter((step) => step.status === "completed").length;
    const step =
      activePlan.steps.find((candidate) => candidate.status === "inProgress")?.step ??
      activePlan.steps.find((candidate) => candidate.status === "pending")?.step ??
      activePlan.steps.at(-1)!.step;
    return keep.tasksProgress({ step, completedSteps, totalSteps });
  }, [activeActivityRun, activeLiveProgress, activePlan, activeRuntime, keep]);
  const activeComposerTaskSteps =
    activeComposerTasksProgress && activePlan ? activePlan.steps : null;
  const activeProjectRef = useMemo(
    () =>
      activeThread ? scopeProjectRef(activeThread.environmentId, activeThread.projectId) : null,
    [activeThread?.environmentId, activeThread?.projectId],
  );
  const activeProject = useProject(activeProjectRef);
  // Environment settings with the active project's overrides applied.
  const activeProjectSettings = useMemo(
    () => resolveProjectSettings(settings, activeProject?.id ?? null, activeProject ?? undefined),
    [activeProject, settings],
  );
  const activeProjectScripts = useMemo(
    () => (activeProject ? resolveProjectScripts(settings, activeProject) : []),
    [activeProject, settings],
  );
  // A project added by cloning exists before its files do. The draft stays
  // editable throughout; only sending waits for the clone, and a failed
  // clone offers its retry right where the user is looking.
  const activeProjectClone = useProjectClone(activeProjectRef);
  const cancelProjectClone = useAtomCommand(sourceControlEnvironment.cancelProjectClone, {
    reportFailure: false,
  });
  const retryProjectClone = useAtomCommand(sourceControlEnvironment.retryProjectClone, {
    reportFailure: false,
  });
  const removeClonedProject = useRemoveClonedProject();
  // The banner mirrors the server's clone state, so a request that never got
  // there needs its own feedback.
  const runProjectCloneAction = async (
    title: string,
    action: () => Promise<AtomCommandResult<unknown, unknown>>,
  ): Promise<void> => {
    const result = await action();
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title,
          data: { whenNamesHidden: { description: "The clone did not change." } },
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    }
  };
  const runProjectCloneActionStable = useStableCallback(runProjectCloneAction);
  const projectCloneSendBlockReason =
    activeProjectClone === null
      ? null
      : activeProjectClone.phase === "running"
        ? "Cloning repository"
        : activeProjectClone.phase === "done"
          ? null
          : "Repository not cloned";
  const projectCloneBannerItem = useMemo<ComposerBannerStackItem | null>(() => {
    if (!activeProjectClone || !activeProjectRef || activeProjectClone.phase === "done") {
      return null;
    }
    const name = privateLabel(
      "Project",
      activeProjectClone.projectId,
      projectCloneDisplayName(activeProjectClone),
    );
    const { environmentId, projectId } = activeProjectRef;
    if (activeProjectClone.phase === "running") {
      return {
        id: `project-clone:${projectId}`,
        variant: "info",
        priority: "activity",
        icon: <DownloadIcon />,
        title: `Cloning ${name}`,
        description: projectCloneProgressSummary(
          privacyMode ? { ...activeProjectClone, detail: null } : activeProjectClone,
        ),
        actions: (
          <Button
            size="xs"
            variant="ghost"
            onClick={() =>
              void runProjectCloneActionStable("Could not cancel clone", () =>
                cancelProjectClone({ environmentId, input: { projectId } }),
              )
            }
          >
            Cancel
          </Button>
        ),
      };
    }
    const cancelled = activeProjectClone.phase === "cancelled";
    return {
      id: `project-clone:${projectId}`,
      variant: cancelled ? "warning" : "error",
      icon: <DownloadIcon />,
      title: cancelled ? `Cancelled cloning ${name}` : `Could not clone ${name}`,
      description: cancelled
        ? "Try again to bring in the repository."
        : privacyMode
          ? "The clone failed."
          : activeProjectClone.error,
      actions: (
        <>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => void removeClonedProject({ environmentId, projectId })}
          >
            Remove project
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onClick={() =>
              void runProjectCloneActionStable("The clone did not start again", () =>
                retryProjectClone({ environmentId, input: { projectId } }),
              )
            }
          >
            Try again
          </Button>
        </>
      ),
    };
  }, [
    activeProjectClone,
    activeProjectRef,
    cancelProjectClone,
    privateLabel,
    privacyMode,
    removeClonedProject,
    retryProjectClone,
    runProjectCloneActionStable,
  ]);
  const activeProjectDefaultModelSelection = activeProjectSettings.settings.defaultModelSelection;
  const handleNewThreadInActiveProject = () => {
    startNewThreadForProject(activeProjectRef, handleNewThread);
  };
  const handleNewThreadInActiveProjectStable = useStableCallback(handleNewThreadInActiveProject);
  // Memoized on its two fields: a fresh object every render rebuilt the environment list and
  // the load-balancing and update atoms that hang off it, and each new atom forced another render.
  const { sidebarProjectGroupingMode, sidebarProjectGroupingOverrides } = settings;
  const projectGroupingSettings = useMemo(
    () => ({ sidebarProjectGroupingMode, sidebarProjectGroupingOverrides }),
    [sidebarProjectGroupingMode, sidebarProjectGroupingOverrides],
  );
  const activeDraftLogicalProjectKey =
    !isServerThread && activeProject
      ? deriveLogicalProjectKeyFromSettings(activeProject, projectGroupingSettings)
      : undefined;
  const handleOpenDraftProjectSettings = () => {
    if (!activeDraftLogicalProjectKey) return;
    void navigate({
      to: "/projects/$projectKey",
      params: { projectKey: activeDraftLogicalProjectKey },
    });
  };
  const handleOpenDraftProjectSettingsStable = useStableCallback(handleOpenDraftProjectSettings);
  // Reads only whether the list arrived: the whole list changes with every other chat's progress,
  // and each change would draw this entire view again.
  const activeEnvironmentBootstrapComplete = useEnvironmentShellLoaded(
    activeThread?.environmentId ?? null,
  );
  const activeProjectKey = activeProject
    ? `${activeProject.environmentId}:${activeProject.workspaceRoot}`
    : null;
  const [pendingFileSurfaceIdsByProject, setPendingFileSurfaceIdsByProject] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() => new Map());
  const pendingFileSurfaceIds = activeProjectKey
    ? (pendingFileSurfaceIdsByProject.get(activeProjectKey) ?? EMPTY_PENDING_FILE_SURFACE_IDS)
    : EMPTY_PENDING_FILE_SURFACE_IDS;
  const handleFilePendingChange = (relativePath: string, pending: boolean) => {
    if (!activeProjectKey) return;
    setPendingFileSurfaceIdsByProject((currentByProject) => {
      const current = currentByProject.get(activeProjectKey) ?? EMPTY_PENDING_FILE_SURFACE_IDS;
      const surfaceId = `file:${relativePath}`;
      if (current.has(surfaceId) === pending) return currentByProject;
      const next = new Set(current);
      if (pending) next.add(surfaceId);
      else next.delete(surfaceId);
      const nextByProject = new Map(currentByProject);
      if (next.size === 0) nextByProject.delete(activeProjectKey);
      else nextByProject.set(activeProjectKey, next);
      return nextByProject;
    });
  };
  const handleFilePendingChangeStable = useStableCallback(handleFilePendingChange);
  const configuredPreviewUrls = useMemo(
    () => getConfiguredPreviewUrls(activeProjectScripts),
    [activeProjectScripts],
  );

  useEffect(() => {
    if (!activeThreadRef || !activeEnvironmentBootstrapComplete) return;
    useRightPanelStore.getState().reconcileFileSurfaces(activeThreadRef, activeProject !== null);
  }, [activeEnvironmentBootstrapComplete, activeProject, activeThreadRef]);

  // Compute the list of environments this logical project spans, used to
  // drive the environment picker in BranchToolbar.
  const allProjects = useProjects();
  const primaryEnvironmentId = primaryEnvironment?.environmentId ?? null;
  useEffect(() => {
    if (!activeThreadRef || !activeProjectRef) return;
    registerFaviconProjectForThread(activeThreadRef, activeProjectRef);
  }, [activeProjectRef, activeThreadRef]);
  const activeEnvironment =
    activeThread == null ? null : (environmentById.get(activeThread.environmentId) ?? null);
  // "The computer is not connected" is no longer true then. What may have been lost stays to be read.
  const environmentConnected = activeEnvironment?.connection.phase === "connected";
  useEffect(() => {
    if (environmentConnected) toastManager.close(notConnectedToastId(routeThreadKey));
  }, [environmentConnected, routeThreadKey]);
  const activeEnvironmentConnectionPhase = activeEnvironment?.connection.phase ?? "available";
  // Only a computer known to be away or checked takes back what its chats showed last.
  const activeConnectionWorkStatus =
    activeEnvironment === null
      ? null
      : connectionWorkStatus(
          activeEnvironment.connection.phase,
          activeEnvironment.connection.checking === true,
        );
  const activeEnvironmentUnavailable =
    activeEnvironment !== null && activeEnvironmentConnectionPhase !== "connected";
  // After a start the page shows before its computer answers; a send waits for that answer.
  const scopesPending = useEnvironmentScopesPending(environmentId);
  const sendPermissionPending =
    scopesPending &&
    (activeEnvironmentConnectionPhase === "connected" ||
      canWaitForComposerConnection(activeEnvironmentConnectionPhase));
  const activeReconnectingEnvironmentId =
    activeEnvironmentConnectionPhase === "connecting" ||
    activeEnvironmentConnectionPhase === "reconnecting"
      ? (activeEnvironment?.environmentId ?? null)
      : null;
  const [reconnectWarningGraceElapsedEnvironmentId, setReconnectWarningGraceElapsedEnvironmentId] =
    useState<EnvironmentId | null>(null);
  const reconnectWarningGraceElapsed = hasEnvironmentReconnectWarningGraceElapsed(
    activeReconnectingEnvironmentId,
    reconnectWarningGraceElapsedEnvironmentId,
  );
  useEffect(() => {
    setReconnectWarningGraceElapsedEnvironmentId(null);
    if (activeReconnectingEnvironmentId === null) return;
    return scheduleEnvironmentReconnectWarning(() =>
      setReconnectWarningGraceElapsedEnvironmentId(activeReconnectingEnvironmentId),
    );
  }, [activeReconnectingEnvironmentId]);
  const activeEnvironmentUnavailableLabel =
    activeEnvironment &&
    privateLabel("Computer", activeEnvironment.environmentId, activeEnvironment.label);
  const activeEnvironmentUnavailableState = useMemo<EnvironmentUnavailableState | null>(() => {
    if (!activeEnvironmentUnavailable || !activeEnvironmentUnavailableLabel || !activeEnvironment) {
      return null;
    }

    return {
      environmentId: activeEnvironment.environmentId,
      enabled: activeEnvironment.entry.enabled,
      serverUpdateRequired: activeEnvironment.entry.serverUpdateRequired === true,
      label: activeEnvironmentUnavailableLabel,
      connection: activeEnvironment.connection,
    };
  }, [activeEnvironment, activeEnvironmentUnavailable, activeEnvironmentUnavailableLabel]);
  const connectionIssue = useConnectionIssue(
    activeEnvironmentUnavailableState?.environmentId ?? null,
  );
  const unavailableLocal =
    isElectron && activeEnvironment?.entry.target._tag === "PrimaryConnectionTarget";
  const handleReconnectActiveEnvironment = async ({
    environmentId,
    enabled,
  }: EnvironmentUnavailableState) => {
    // Retrying a switched-off computer leaves it off. A saved draft can still open here.
    const result = enabled
      ? await retryEnvironment(environmentId)
      : await setEnvironmentEnabled({ environmentId, enabled: true });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not reconnect computer",
          description:
            error instanceof Error
              ? error.message
              : "Check that it is on and online, then try again.",
        }),
      );
    }
  };
  const handleReconnectActiveEnvironmentStable = useStableCallback(
    handleReconnectActiveEnvironment,
  );
  const disconnectDelayElapsed = useEnvironmentDisconnectDelay(
    activeEnvironmentUnavailable ? activeEnvironment.environmentId : null,
  );
  const canDisconnectActiveEnvironment =
    disconnectDelayElapsed &&
    activeEnvironment !== null &&
    activeEnvironment.entry.enabled &&
    activeEnvironment.entry.target._tag !== "PrimaryConnectionTarget" &&
    !isDesktopLocalConnectionTarget(activeEnvironment.entry.target);
  const [disconnectingEnvironment, setDisconnectingEnvironment] = useState(false);
  const handleDisconnectActiveEnvironment = async (environmentId: EnvironmentId) => {
    const pressedOn = router.state.location.pathname;
    setDisconnectingEnvironment(true);
    const result = await setEnvironmentEnabled({ environmentId, enabled: false });
    setDisconnectingEnvironment(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not disconnect",
            description: error instanceof Error ? error.message : "Try again.",
          }),
        );
      }
      return;
    }
    // Its chats are gone from the list now. Whoever opened another page meanwhile stays there.
    if (router.state.location.pathname === pressedOn) void navigate({ to: "/", replace: true });
  };
  const handleDisconnectActiveEnvironmentStable = useStableCallback(
    handleDisconnectActiveEnvironment,
  );
  const {
    scratchWorkspaceRootFor,
    openScratchProject,
    preferredNewChatEnvironmentId,
    rememberNewChatEnvironment,
  } = useScratchProject();
  const activeProjectIsScratch =
    activeProject !== null &&
    isScratchProject(
      activeProject,
      environmentById.get(activeProject.environmentId)?.serverConfig?.scratchWorkspaceRoot ?? null,
    );
  const logicalProjectEnvironments = useMemo(() => {
    if (!activeProject) return [];
    const envs: EnvironmentOption[] = [];
    const pushEnvironment = (environmentId: EnvironmentId, projectId: ProjectId | null) => {
      const environment = environmentById.get(environmentId) ?? null;
      envs.push({
        environmentId,
        projectId,
        label: environment?.label ?? environmentId,
        isPrimary: environmentId === primaryEnvironmentId,
        machine: resolveEnvironmentMachineKind(environment?.serverConfig ?? null),
      });
    };
    if (activeProjectIsScratch && draftId) {
      // Each machine keeps its own "No project" folder at its own path, so they
      // never group as one logical project. Offer every machine that has one.
      for (const environment of environments) {
        const scratchRoot = scratchWorkspaceRootFor(environment.environmentId);
        // Keep the current machine visible so an offline source can still switch away.
        if (scratchRoot === null && environment.environmentId !== activeProject.environmentId)
          continue;
        const scratchProject =
          environment.environmentId === activeProject.environmentId
            ? activeProject
            : allProjects.find(
                (p) =>
                  p.environmentId === environment.environmentId && isScratchProject(p, scratchRoot),
              );
        pushEnvironment(environment.environmentId, scratchProject?.id ?? null);
      }
    } else {
      const logicalKey = deriveLogicalProjectKeyFromSettings(
        activeProject,
        projectGroupingSettings,
      );
      const seen = new Set<string>();
      for (const p of allProjects) {
        if (seen.has(p.environmentId)) continue;
        if (deriveLogicalProjectKeyFromSettings(p, projectGroupingSettings) !== logicalKey)
          continue;
        seen.add(p.environmentId);
        pushEnvironment(p.environmentId, p.id);
      }
    }
    // Sort: primary first, then alphabetical
    envs.sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.label.localeCompare(b.label);
    });
    return envs;
  }, [
    activeProject,
    activeProjectIsScratch,
    allProjects,
    draftId,
    environments,
    projectGroupingSettings,
    primaryEnvironmentId,
    environmentById,
    scratchWorkspaceRootFor,
  ]);
  const hasMultipleEnvironments = logicalProjectEnvironments.length > 1;
  // Auto balance retargets to an existing project; a machine's "No project"
  // folder may not exist until it is picked.
  const canAutoBalanceEnvironments = hasMultipleEnvironments && !activeProjectIsScratch;
  const activeEnvironmentOption =
    logicalProjectEnvironments.find(
      (environment) => environment.environmentId === activeThread?.environmentId,
    ) ?? null;
  const showComposerEnvironmentIndicator = shouldShowEnvironmentIndicator({
    activeEnvironment: activeEnvironmentOption,
    canPickEnvironment: hasMultipleEnvironments,
  });
  const openPullRequestDialog = (reference?: string) => {
    if (!canCheckoutPullRequestIntoThread) {
      return;
    }
    setPullRequestDialogState({
      initialReference: reference ?? null,
      key: Date.now(),
    });
  };
  const openPullRequestDialogStable = useStableCallback(openPullRequestDialog);

  const closePullRequestDialog = () => {
    setPullRequestDialogState(null);
  };

  const openOrReuseProjectDraftThread = async (input: {
    branch: string;
    worktreePath: string | null;
    envMode: DraftThreadEnvMode;
  }) => {
    if (!activeProject) {
      throw new Error("No active project is available for this pull request.");
    }
    const activeProjectRef = scopeProjectRef(activeProject.environmentId, activeProject.id);
    const logicalProjectKey = deriveLogicalProjectKeyFromSettings(
      activeProject,
      projectGroupingSettings,
    );
    const storedDraftSession = getDraftSessionByLogicalProjectKey(logicalProjectKey);
    if (storedDraftSession) {
      setDraftThreadContext(storedDraftSession.draftId, input);
      setLogicalProjectDraftThreadId(
        logicalProjectKey,
        activeProjectRef,
        storedDraftSession.draftId,
        {
          threadId: storedDraftSession.threadId,
          ...input,
        },
      );
      if (routeKind !== "draft" || draftId !== storedDraftSession.draftId) {
        await navigate({
          to: "/draft/$draftId",
          params: buildDraftThreadRouteParams(storedDraftSession.draftId),
        });
      }
      return storedDraftSession.threadId;
    }

    const activeDraftSession = routeKind === "draft" && draftId ? getDraftSession(draftId) : null;
    if (!isServerThread && activeDraftSession?.logicalProjectKey === logicalProjectKey && draftId) {
      setDraftThreadContext(draftId, input);
      setLogicalProjectDraftThreadId(logicalProjectKey, activeProjectRef, draftId, {
        threadId: activeDraftSession.threadId,
        createdAt: activeDraftSession.createdAt,
        runtimeMode: activeDraftSession.runtimeMode,
        interactionMode: activeDraftSession.interactionMode,
        ...input,
      });
      return activeDraftSession.threadId;
    }

    const nextDraftId = newDraftId();
    const nextThreadId = newThreadId();
    setLogicalProjectDraftThreadId(logicalProjectKey, activeProjectRef, nextDraftId, {
      threadId: nextThreadId,
      createdAt: new Date().toISOString(),
      runtimeMode: resolveProjectSettings(settings, activeProject.id, activeProject).settings
        .defaultRuntimeMode,
      interactionMode: DEFAULT_INTERACTION_MODE,
      ...input,
    });
    await navigate({
      to: "/draft/$draftId",
      params: buildDraftThreadRouteParams(nextDraftId),
    });
    return nextThreadId;
  };

  const handlePreparedPullRequestThread = async (input: {
    branch: string;
    worktreePath: string | null;
  }) => {
    await openOrReuseProjectDraftThread({
      branch: input.branch,
      worktreePath: input.worktreePath,
      envMode: input.worktreePath ? "worktree" : "local",
    });
  };
  const handlePreparedPullRequestThreadStable = useStableCallback(handlePreparedPullRequestThread);

  // Once a thread selects an environment, never substitute the primary
  // environment's config while the selected environment is still loading.
  const serverConfig = activeThread
    ? (activeEnvironment?.serverConfig ?? null)
    : (primaryEnvironment?.serverConfig ?? null);

  // A bot's home chat reads as a conversation with the bot. Derived from settings this view
  // already reads, so other chats gain no subscription and no render.
  const serverBots = serverBotsView(serverConfig);
  const activeBot = isServerThread ? botForThread(serverBots, activeThread?.id) : undefined;
  const homeBot = activeBot && displayBot(activeBot, privateLabel);
  // A kept bot's chat opened while Bots are off: it reads as the bot's but takes no messages,
  // and opens no bot stream. Turning Bots on brings back the normal bot chat in place.
  const inactiveBot = isServerThread ? parkedBotForThread(serverBots, activeThread?.id) : undefined;
  const parkedBot = inactiveBot && displayBot(inactiveBot, privateLabel);
  const chatBot = homeBot ?? parkedBot;
  const isBotChat = chatBot !== undefined;
  const botWakeNotes = useMemo(
    () =>
      isBotChat
        ? botWakeNotesByRun(serverProjection?.runs ?? [], serverProjection?.messages ?? [])
        : undefined,
    [isBotChat, serverProjection?.runs, serverProjection?.messages],
  );
  const providerStatuses = serverConfig?.providers ?? EMPTY_PROVIDERS;
  // A new chat on Auto keeps that choice on a computer that cannot pick; there it shows, and
  // starts on, the model it falls back to.
  const draftOnAuto =
    isLocalDraftThread &&
    draftUsesAutoModel({
      available: true,
      draft: draftAutoChoice,
      lastUsed: stickyAutoModel,
      providers: providerStatuses,
      harnessDefaults: harnessDefaultsQuery.data,
    });
  // A chat that already runs keeps its model; there Auto opens a new chat instead.
  const autoModelOffered =
    autoModelAvailable(serverConfig) && (isLocalDraftThread || activeProjectRef !== null);
  const autoModelSelected = draftOnAuto && autoModelOffered;
  // Older subagent chats copied their lead's record, which says nothing about their own model.
  const startedOnAuto =
    parentSubagentThreadId === null ? serverProjection?.thread.autoModel : undefined;
  const firstUserMessageId =
    startedOnAuto === undefined || serverThreadHistory.hasMoreHistory
      ? undefined
      : serverProjection?.messages.find((message) => message.role === "user")?.id;
  // The model was Auto's choice for the first prompt; from the second on it is just the chat's.
  const autoTag =
    startedOnAuto !== undefined &&
    !serverThreadHistory.hasMoreHistory &&
    new Set([
      ...serverUserItems.map((item) => item.messageId),
      ...optimisticUserMessages.map(({ id }) => id),
    ]).size < 2;
  const startedOnAutoNote = useMemo(
    () =>
      startedOnAuto === undefined || firstUserMessageId === undefined
        ? null
        : {
            messageId: firstUserMessageId,
            text: autoModelNote(startedOnAuto, providerStatuses),
          },
    [firstUserMessageId, providerStatuses, startedOnAuto],
  );
  // A new chat follows the account with room until it is sent, whoever picked its model:
  // its draft may have been seeded before the limits were read, or left open while they
  // moved. Only an account the user picked by name is theirs and is left alone.
  const draftProjectId = fallbackDraftProject?.id ?? null;
  useEffect(() => {
    const seeded = draftSelectedModelSelection;
    if (serverThread || !settings.balanceAccounts || draftAccountPinned || !seeded) return;
    const accepts = accountAcceptsModel(settings, draftProjectId);
    const pick = pickAccountForNewSession(providerStatuses, seeded, {
      now: Date.now(),
      accepts: (provider) => accepts(provider, seeded.model),
    });
    const roomier =
      pick !== null && pick.instanceId !== seeded.instanceId
        ? providerStatuses.find((provider) => provider.instanceId === pick.instanceId)
        : undefined;
    if (!roomier) return;
    setComposerDraftModelSelection(
      composerDraftTarget,
      { ...seeded, instanceId: roomier.instanceId },
      // The model stays the user's pick when it was one.
      {
        replaceOptions: true,
        ...(draftModelPickedByUser ? { explicit: true } : {}),
        auto: draftAutoChoice === true,
      },
    );
  }, [
    composerDraftTarget,
    draftAccountPinned,
    draftAutoChoice,
    draftModelPickedByUser,
    draftProjectId,
    draftSelectedModelSelection,
    providerStatuses,
    serverThread,
    setComposerDraftModelSelection,
    settings,
  ]);
  const selectedProviderByThreadId = composerActiveProvider ?? null;
  const threadProvider =
    activeThread?.modelSelection.instanceId ??
    activeProjectDefaultModelSelection?.instanceId ??
    null;
  const lockedProvider = deriveLockedProvider({
    thread: activeThread,
    selectedProvider: selectedProviderByThreadId,
    threadProvider,
    providers: providerStatuses,
  });
  const modelPickerLockedProvider = supportsProviderSwitchingViaHandoff ? null : lockedProvider;
  const pullRequestsCapabilityKnown = serverConfig !== null;
  const supportsPullRequests = serverConfig?.environment.capabilities.pullRequests === true;
  const attachmentEnvironmentConfig = environmentById.get(environmentId)?.serverConfig ?? null;
  const attachmentUploadsCapabilityKnown = attachmentEnvironmentConfig !== null;
  const supportsQuestionAttachments =
    attachmentEnvironmentConfig?.environment.capabilities.questionAttachments === true;
  const supportsAttachmentUploads =
    attachmentEnvironmentConfig?.environment.capabilities.attachmentUploads === true;
  const advertisedFileAttachmentBytes =
    attachmentEnvironmentConfig?.environment.capabilities.fileAttachments?.maxUploadBytes ?? null;
  const maxFileAttachmentBytes =
    advertisedFileAttachmentBytes === null
      ? null
      : streamedFileUploadBytes(advertisedFileAttachmentBytes);
  const envLocked = Boolean(activeThread && (activeMessageCount > 0 || activeRuntime !== null));

  const loadBalancingSettings = useClientSettings();
  const automaticEnvironment = Boolean(
    clientSettingsHydrated &&
    draftId &&
    !envLocked &&
    canAutoBalanceEnvironments &&
    loadBalancingSettings.loadBalancingEnabled &&
    draftThread?.environmentSelection !== "manual" &&
    (!composerHasAttachments || Boolean(draftThread?.loadBalancedEnvironmentId)) &&
    (!draftThread?.branch || draftThread.environmentSelection === "auto") &&
    !draftThread?.worktreePath,
  );
  const autoUpdateEnvironments = useMemo(
    () =>
      automaticEnvironment
        ? logicalProjectEnvironments.flatMap(({ environmentId }) => {
            const environment = environmentById.get(environmentId);
            return environment ? [environment] : [];
          })
        : [],
    [automaticEnvironment, logicalProjectEnvironments, environmentById],
  );
  const autoBalanceUpdateBanner = useAutoBalanceUpdateBanner(autoUpdateEnvironments);
  const versionMismatch = resolveServerConfigVersionMismatch(serverConfig);
  const serverUpdateEnvironmentId = activeThread?.environmentId ?? null;
  const versionMismatchDismissKey =
    versionMismatch && activeThread
      ? buildVersionMismatchDismissalKey(activeThread.environmentId, versionMismatch)
      : null;
  const [dismissedVersionMismatchKey, setDismissedVersionMismatchKey] = useState<string | null>(
    null,
  );
  const versionMismatchDismissed =
    versionMismatchDismissKey === dismissedVersionMismatchKey ||
    isVersionMismatchDismissed(versionMismatchDismissKey);
  const showVersionMismatchBanner =
    versionMismatch !== null && versionMismatchDismissKey !== null && !versionMismatchDismissed;
  const hasMultipleRegisteredEnvironments = environments.length > 1;
  const versionMismatchServerLabel =
    hasMultipleRegisteredEnvironments && activeThread
      ? `${privateLabel(
          "Computer",
          activeThread.environmentId,
          environmentById.get(activeThread.environmentId)?.label ??
            serverConfig?.environment.label ??
            activeThread.environmentId,
        )} server`
      : "server";
  const versionMismatchSelfUpdate = resolveServerSelfUpdateCapability(serverConfig);
  const versionMismatchInstallation = serverConfig?.environment.capabilities.serverInstallation;
  const versionMismatchDesktopAppUpdate = supportsDesktopAppUpdate(serverConfig);
  const versionMismatchThreadContinuation = supportsServerUpdateThreadContinuation(serverConfig);
  const serverUpdateState = useAtomValue(
    serverEnvironment.updateStateAtom(serverUpdateEnvironmentId),
  );
  const [dismissedServerUpdateState, setDismissedServerUpdateState] = useState<
    typeof serverUpdateState | null
  >(null);
  const serverUpdateFailureDismissed =
    serverUpdateState === dismissedServerUpdateState ||
    isServerUpdateFailureDismissed(serverUpdateState);
  const systemComposerBannerItems = useMemo<ComposerBannerStackItem[]>(() => {
    const items: ComposerBannerStackItem[] = [];
    const updateRunning = serverUpdateState.status === "running";
    const unavailableConnection = activeEnvironmentUnavailableState?.connection ?? null;
    const disconnectAction =
      canDisconnectActiveEnvironment && activeEnvironmentUnavailableState ? (
        <Button
          size="xs"
          variant="ghost"
          disabled={disconnectingEnvironment}
          title="Hide this computer’s chats. Switch it back on in Settings › Connections."
          onClick={() =>
            void handleDisconnectActiveEnvironmentStable(
              activeEnvironmentUnavailableState.environmentId,
            )
          }
        >
          Disconnect computer
        </Button>
      ) : undefined;
    const environmentReconnecting =
      unavailableConnection !== null &&
      (unavailableConnection.phase === "connecting" ||
        unavailableConnection.phase === "reconnecting");
    // While an update runs, transient connect blips are expected (the server
    // restarts) and the update banner already shows progress. Hard failure
    // phases still surface so the Reconnect action stays reachable.
    const suppressUnavailableBanner =
      environmentReconnecting && (updateRunning || !reconnectWarningGraceElapsed);
    if (activeEnvironmentUnavailableState && unavailableConnection && !suppressUnavailableBanner) {
      const recoveryItem = environmentRecoveryBannerItem({
        environmentId: activeEnvironmentUnavailableState.environmentId,
        label: activeEnvironmentUnavailableState.label,
        serverUpdateRequired: activeEnvironmentUnavailableState.serverUpdateRequired,
        connection: unavailableConnection,
        issue: connectionIssue,
        local: unavailableLocal,
        hideDetails: privacyMode,
        draftOnly: routeKind === "draft",
        messagesMissing,
        waitingToSend: isConnecting,
        onOpenConnections: () => void navigate({ to: "/settings/connections" }),
        onRetry: () =>
          void handleReconnectActiveEnvironmentStable(activeEnvironmentUnavailableState),
        extraActions: disconnectAction,
      });
      if (recoveryItem) items.push(recoveryItem);
    }
    if (
      !automaticEnvironment &&
      serverUpdateEnvironmentId &&
      (serverUpdateState.status === "idle"
        ? showVersionMismatchBanner
        : !serverUpdateFailureDismissed)
    ) {
      const updateInProgress = serverUpdateState.status === "running";
      const updateFailed = serverUpdateState.status === "failed";
      items.push({
        id: `server-version:${serverUpdateEnvironmentId}`,
        variant: updateFailed ? "error" : "default",
        // Prioritize update progress over passive notices, but keep activity attached.
        priority: updateInProgress ? "urgent" : "notice",
        icon: <ComposerServerUpdateIcon status={serverUpdateState.status} />,
        title:
          updateInProgress || updateFailed ? (
            <ComposerServerUpdateStatus
              state={serverUpdateState}
              serverLabel={versionMismatchServerLabel}
            />
          ) : versionMismatch ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="block max-w-full cursor-help truncate rounded-sm text-left"
                  >
                    Server update available
                  </button>
                }
              />
              <TooltipPopup side="top">
                {versionMismatchServerLabel} {versionMismatch.serverVersion}{" "}
                <span aria-hidden="true">→</span> {versionMismatch.clientVersion}
              </TooltipPopup>
            </Tooltip>
          ) : (
            "Server update available"
          ),
        description:
          !updateInProgress &&
          !updateFailed &&
          versionMismatchSelfUpdate !== null &&
          (versionMismatchSelfUpdate !== "desktop-managed" || !versionMismatchDesktopAppUpdate)
            ? serverUpdateGuidance(versionMismatchSelfUpdate)
            : undefined,
        actions: updateInProgress ? (
          disconnectAction
        ) : !versionMismatch ||
          (versionMismatchSelfUpdate === "desktop-managed" &&
            !versionMismatchDesktopAppUpdate) ? undefined : (
          <ServerUpdateAction
            environmentId={serverUpdateEnvironmentId}
            serverLabel={versionMismatchServerLabel}
            selfUpdate={versionMismatchSelfUpdate}
            installation={versionMismatchInstallation}
            desktopAppUpdate={versionMismatchDesktopAppUpdate}
            threadContinuation={versionMismatchThreadContinuation}
            targetVersion={versionMismatch.clientVersion}
            label={updateFailed ? "Try again" : "Update"}
            variant="ghost"
          />
        ),
        ...(updateInProgress || (!updateFailed && !versionMismatchDismissKey)
          ? {}
          : {
              dismissLabel: "Dismiss update notice",
              onDismiss: () => {
                if (updateFailed) {
                  dismissServerUpdateFailure(serverUpdateState);
                  setDismissedServerUpdateState(serverUpdateState);
                }
                dismissVersionMismatch(versionMismatchDismissKey);
                setDismissedVersionMismatchKey(versionMismatchDismissKey);
              },
            }),
      });
    }
    if (autoBalanceUpdateBanner) items.push(autoBalanceUpdateBanner);
    return items;
  }, [
    automaticEnvironment,
    autoBalanceUpdateBanner,
    activeEnvironmentUnavailableState,
    connectionIssue,
    unavailableLocal,
    privacyMode,
    isConnecting,
    messagesMissing,
    routeKind,
    navigate,
    handleReconnectActiveEnvironmentStable,
    canDisconnectActiveEnvironment,
    disconnectingEnvironment,
    handleDisconnectActiveEnvironmentStable,
    setDismissedVersionMismatchKey,
    showVersionMismatchBanner,
    reconnectWarningGraceElapsed,
    serverUpdateFailureDismissed,
    serverUpdateState,
    versionMismatch,
    versionMismatchDismissKey,
    serverUpdateEnvironmentId,
    versionMismatchSelfUpdate,
    versionMismatchInstallation,
    versionMismatchDesktopAppUpdate,
    versionMismatchThreadContinuation,
    versionMismatchServerLabel,
  ]);
  const providerInstanceEntries = useMemo(
    () =>
      sortProviderInstanceEntries(
        applyProviderInstanceSettings(
          deriveProviderInstanceEntries(providerStatuses),
          settings,
          activeProject?.id ?? null,
        ),
      ),
    [providerStatuses, settings, activeProject?.id],
  );
  const { selectedProviderEntry, requestedInstanceId, requestedDriverKind } = useMemo(
    () =>
      resolveComposerProviderSelection({
        entries: providerInstanceEntries,
        savedInstanceId: isServerThread ? selectedProviderByThreadId : null,
        candidateInstanceIds: composerProviderCandidates({
          picked: selectedProviderByThreadId,
          runtime: activeRuntime?.providerInstanceId,
          chosen: activeThread?.modelSelection.instanceId,
          projectDefault: activeProjectDefaultModelSelection?.instanceId,
          switchesByHandoff: supportsProviderSwitchingViaHandoff,
          driverOf: (instanceId) =>
            providerInstanceEntries.find((entry) => entry.instanceId === instanceId)?.driverKind,
        }),
        // The picker's lock: a chat that switches by handoff is not held to its open session.
        lockedProvider: modelPickerLockedProvider,
        lockedInstanceId:
          activeRuntime?.providerInstanceId ?? activeThread?.modelSelection.instanceId,
      }),
    [
      activeProjectDefaultModelSelection?.instanceId,
      activeThread?.modelSelection.instanceId,
      activeRuntime?.providerInstanceId,
      isServerThread,
      modelPickerLockedProvider,
      providerInstanceEntries,
      selectedProviderByThreadId,
      supportsProviderSwitchingViaHandoff,
    ],
  );
  const selectedProvider = selectedProviderEntry?.driverKind ?? requestedDriverKind;
  // History keeps its configured pet even when its instance cannot be selected for sending.
  const mascotInstanceId = requestedInstanceId ?? selectedProviderEntry?.instanceId;
  const mascotAgentId = harnessMascotAgentId(
    selectedProvider,
    mascotInstanceId ? settings.providerInstances[mascotInstanceId]?.config : null,
  );
  const dashboardModelSelection =
    [
      composerSelectedModelSelection,
      activeThread?.modelSelection,
      activeProjectDefaultModelSelection,
    ].find((selection) => selection?.instanceId === selectedProviderEntry?.instanceId) ?? null;
  const harnessThemeModel = dashboardModelSelection?.model ?? null;
  const mascot = harnessMascotIdentity({
    driver: selectedProvider,
    instanceId: selectedProviderEntry?.instanceId ?? null,
    model: harnessThemeModel,
    agentId: mascotAgentId,
  });
  // The window wears this harness's look while the chat is focused. Unknown
  // until the provider catalog loads or the thread's own lock names it.
  const themeDriver =
    providerInstanceEntries.length > 0 || lockedProvider !== null
      ? harnessThemeDriver({
          driver: selectedProvider,
          instanceId: selectedProviderEntry?.instanceId ?? null,
          model: harnessThemeModel,
          agentId: mascotAgentId,
        })
      : null;
  const activeProviderInstanceId = selectedProviderEntry?.instanceId ?? null;
  const activeProviderStatus = selectedProviderEntry?.snapshot ?? null;
  const { enabled: interactionModeEnabled, interactionMode } = resolveComposerInteractionMode({
    planModeEnabled: settings.planModeEnabled,
    provider: activeProviderStatus,
    interactionMode:
      composerInteractionMode ?? activeThread?.interactionMode ?? DEFAULT_INTERACTION_MODE,
  });
  const conversationProviderStatus =
    providerStatuses.find((status) => status.instanceId === activeRuntime?.providerInstanceId) ??
    activeProviderStatus;
  const supportsConversationRollback =
    canOperateThread &&
    conversationProviderStatus !== null &&
    conversationProviderStatus.supportsConversationRollback !== false;
  const phase = derivePhase(activeRuntime);
  const waitingOnActiveRun = activeRuntime?.waitingOnBackgroundWork === true;
  const pendingRequestsSnapshot = useAtomValue(
    routeThreadDetailRef === null
      ? EMPTY_PENDING_REQUESTS_ATOM
      : environmentThreadDetails.pendingRequestsAtom(routeThreadDetailRef),
  );
  const pendingRequests = pendingRequestsSnapshot ?? EMPTY_PENDING_REQUESTS;
  const pendingApprovals = useMemo(
    () => derivePendingApprovals(pendingRequests.approvals),
    [pendingRequests.approvals],
  );
  const answerReceiptsAtom = answeredRequestsAtom(activeThreadKey ?? routeThreadKey);
  const answerReceipts = useAtomValue(answerReceiptsAtom);
  const pendingUserInputs = useMemo(
    () =>
      derivePendingUserInputs(
        pendingRequests.userInputs.filter((request) => !answerReceipts.has(request.requestId)),
      ),
    [answerReceipts, pendingRequests.userInputs],
  );
  const projectedRequests = serverProjection?.runtimeRequests;
  useEffect(() => {
    if (!projectedRequests || answerReceipts.size === 0) return;
    appAtomRegistry.update(answerReceiptsAtom, (current) =>
      forgetResolvedAnswers(current, projectedRequests),
    );
  }, [answerReceipts, answerReceiptsAtom, projectedRequests]);
  const pendingApprovalsRef = useRef(pendingApprovals);
  const blockingRedirectRequestRef = useRef(false);
  useLayoutEffect(() => {
    pendingApprovalsRef.current = pendingApprovals;
    blockingRedirectRequestRef.current = pendingUserInputs.length > 0;
  }, [pendingApprovals, pendingUserInputs]);
  const activePendingUserInput = pendingUserInputs[0] ?? null;
  const activePendingRequestKey = JSON.stringify([
    environmentId,
    activeThreadId,
    activePendingUserInput?.requestId,
  ]);
  const activeQuestionId = activePendingUserInput?.questions[0]?.id;
  const storedPendingAnswerDrafts = pendingUserInputAnswersByRequestId[activePendingRequestKey];
  const serverMessages = serverProjection?.messages;
  const isDeliveredMessage = (messageId: MessageId) =>
    serverMessages?.some(({ id }) => id === messageId) === true;
  // Not a message that was put back into the composer and led to this very question.
  const readPromptToAdopt = () => readUnsentPrompt(composerDraftTarget, isDeliveredMessage);
  const readPromptToAdoptStable = useStableCallback(readPromptToAdopt);
  // Subscribe to the normal text only while adopting a newly arrived request.
  const promptToAdopt = useComposerDraftStore(() =>
    activePendingUserInput && storedPendingAnswerDrafts === undefined ? readPromptToAdopt() : "",
  );
  const activePendingQuestionIndex = activePendingUserInput
    ? (pendingUserInputQuestionIndexByRequestId[activePendingRequestKey] ?? 0)
    : 0;
  const activePendingAnswerDrafts = activePendingUserInput
    ? seedUserInputDraftAnswers(
        activePendingUserInput.questions,
        initializePendingUserInputDraft(
          activePendingUserInput.questions,
          storedPendingAnswerDrafts,
          activePendingQuestionIndex,
          promptToAdopt,
        ),
      )
    : EMPTY_PENDING_USER_INPUT_ANSWERS;
  useLayoutEffect(() => {
    if (!activePendingUserInput) return;
    setPendingUserInputAnswersByRequestId((existing) => {
      const drafts = existing[activePendingRequestKey];
      const initialized = initializePendingUserInputDraft(
        activePendingUserInput.questions,
        drafts,
        activePendingQuestionIndex,
        readPromptToAdoptStable(),
      );
      const seeded = seedUserInputDraftAnswers(activePendingUserInput.questions, initialized);
      return seeded === drafts ? existing : { ...existing, [activePendingRequestKey]: seeded };
    });
  }, [
    activePendingQuestionIndex,
    activePendingRequestKey,
    activePendingUserInput,
    readPromptToAdoptStable,
    setPendingUserInputAnswersByRequestId,
  ]);
  useEffect(() => {
    if (serverProjection === null || routeKind !== "server" || !activeThreadId) return;
    carryClosedQuestionDrafts({
      environmentId,
      threadId: activeThreadId,
      target: routeThreadRef,
      projection: serverProjection,
      live: threadStatus === "live",
      inFlight: userInputResponsesInFlight.current,
      openQuestion:
        activeQuestionId === undefined
          ? null
          : { requestKey: activePendingRequestKey, questionId: activeQuestionId },
    });
  }, [
    activePendingRequestKey,
    activeQuestionId,
    activeThreadId,
    environmentId,
    // Not read here: it changes right after `userInputResponsesInFlight`, and an answer that was
    // refused is carried only then.
    respondingUserInputRequestIds,
    routeKind,
    routeThreadRef,
    serverProjection,
    threadStatus,
  ]);
  const pendingQuestionDraftKeys = useMemo(
    () =>
      activeThreadId
        ? pendingUserInputs.flatMap((request) =>
            request.questions.map((question) =>
              questionAttachmentDraftId(
                environmentId,
                activeThreadId,
                request.requestId,
                question.id,
              ),
            ),
          )
        : [],
    [activeThreadId, environmentId, pendingUserInputs],
  );
  const questionComposerDrafts = useComposerDraftStore(
    useShallow((state) =>
      Object.fromEntries(
        pendingQuestionDraftKeys.map((key) => [key, state.draftsByThreadKey[key]]),
      ),
    ),
  );
  const keepsQuestionsOpen =
    canOperateThread &&
    activeThreadId != null &&
    attachmentEnvironmentConfig?.environment.capabilities.questionKeepOpen === true;
  useKeepQuestionOpen({
    question: activePendingUserInput,
    answers: storedPendingAnswerDrafts,
    questionIndex: activePendingQuestionIndex,
    attachments: questionComposerDrafts,
    keepOpen: keepsQuestionsOpen
      ? (requestId) =>
          void keepThreadUserInputOpen({
            environmentId,
            input: { threadId: activeThreadId, requestId },
          })
      : null,
  });
  const questionUploadsBlocked = useAttachmentUploadStore(
    useShallow((state) =>
      Object.fromEntries(
        pendingQuestionDraftKeys.map((key) => {
          const draft = questionComposerDrafts[key];
          const attachments = draft ? [...draft.images, ...draft.files] : [];
          return [
            key,
            attachments.some((attachment) => {
              const upload = state.uploadsByImageId[attachment.id];
              return upload?.status !== "ready" || upload.environmentId !== environmentId;
            }),
          ];
        }),
      ),
    ),
  );
  const questionPreparations = useQuestionAttachmentPreparation(
    useShallow((state) =>
      Object.fromEntries(pendingQuestionDraftKeys.map((key) => [key, state.counts[key] ?? 0])),
    ),
  );
  // Before the chat has loaded, no question is known: that says nothing about which are gone.
  const questionsLoaded = pendingRequestsSnapshot !== null;
  useEffect(() => {
    if (!activeThread || !questionsLoaded) return;
    // The question can close before the reply to this window's answer is here. Refused, its files
    // go back into the message box first, by the effect above.
    if (userInputResponsesInFlight.current.size > 0) return;
    const questionThread = activeThread;
    const currentRequests = pendingUserInputs;
    const prefix = questionAttachmentDraftPrefix(environmentId, questionThread.id);
    const retained = new Set(
      currentRequests.flatMap((request) =>
        request.questions.map((question) =>
          questionAttachmentDraftId(
            environmentId,
            questionThread.id,
            request.requestId,
            question.id,
          ),
        ),
      ),
    );
    const keys = new Set([
      ...Object.keys(useComposerDraftStore.getState().draftsByThreadKey),
      ...Object.keys(useQuestionAttachmentPreparation.getState().counts),
    ]);
    for (const key of keys) {
      if (key.startsWith(prefix) && !retained.has(DraftId.make(key)))
        clearQuestionAttachmentDraft(DraftId.make(key));
    }
  }, [
    environmentId,
    activeThread,
    pendingUserInputs,
    questionsLoaded,
    respondingUserInputRequestIds,
  ]);
  const activePendingDraftAnswers = useMemo(() => {
    if (!activePendingUserInput || !activeThreadId) return EMPTY_PENDING_USER_INPUT_ANSWERS;
    return Object.fromEntries(
      activePendingUserInput.questions.map((question) => {
        const key = questionAttachmentDraftId(
          environmentId,
          activeThreadId,
          activePendingUserInput.requestId,
          question.id,
        );
        const draft = questionComposerDrafts[key];
        const attachments = draft ? [...draft.images, ...draft.files] : [];
        return [
          question.id,
          {
            ...activePendingAnswerDrafts[question.id],
            attachmentCount: attachments.length,
            attachmentsBlocked:
              (attachments.length > 0 && !supportsQuestionAttachments) ||
              (questionPreparations[key] ?? 0) > 0 ||
              questionUploadsBlocked[key] === true,
          },
        ];
      }),
    );
  }, [
    activePendingUserInput,
    activeThreadId,
    environmentId,
    questionComposerDrafts,
    questionUploadsBlocked,
    supportsQuestionAttachments,
    questionPreparations,
    activePendingAnswerDrafts,
  ]);
  const activePendingProgress = useMemo(
    () =>
      activePendingUserInput
        ? derivePendingUserInputProgress(
            activePendingUserInput.questions,
            activePendingDraftAnswers,
            activePendingQuestionIndex,
          )
        : null,
    [activePendingDraftAnswers, activePendingQuestionIndex, activePendingUserInput],
  );
  const activePendingResolvedAnswers = useMemo(
    () =>
      activePendingUserInput
        ? buildPendingUserInputAnswers(activePendingUserInput.questions, activePendingDraftAnswers)
        : null,
    [activePendingDraftAnswers, activePendingUserInput],
  );
  const activePendingIsResponding = activePendingUserInput
    ? activePendingUserInput.responseCapability === "not_resumable" ||
      respondingUserInputRequestIds.includes(activePendingUserInput.requestId)
    : false;
  const activeProposedPlan = useMemo(() => {
    if (!latestRunSettled) {
      return null;
    }
    return findLatestProposedPlan(serverProjection, activeLatestRun?.runId ?? null);
  }, [activeLatestRun?.runId, latestRunSettled, serverProjection]);
  const showPlanFollowUpPrompt = shouldShowPlanFollowUpPrompt({
    pendingUserInputCount: pendingUserInputs.length,
    interactionMode,
    latestTurnSettled: latestRunSettled,
    hasActionableProposedPlan: hasActionableProposedPlan(activeProposedPlan),
    hasComposerAttachments: composerHasAttachments,
  });
  const activePendingApproval = pendingApprovals[0] ?? null;
  // The open /usage-limits panel for this thread, model and turn. Only the open
  // moment is stored: the rows read live provider data, so a redeemed reset
  // credit or refreshed probe shows through. Anything that spends quota closes
  // it: a new turn from any source, or the agent resuming after an approval or
  // answered question.
  const [usageLimitsPanel, setUsageLimitsPanel] = useState<{
    readonly key: string;
    readonly threadKey: string;
    readonly now: number;
  } | null>(null);
  // Null while the provider list or the thread itself is unavailable, such as
  // during a reconnect; the panel then stays hidden rather than being dropped.
  // A pending approval or question is part of the key: once it is answered,
  // from this client or any other, the agent resumes and spends quota.
  const usageLimitsKey =
    activeProviderInstanceId === null || (isServerThread && activeThread === undefined)
      ? null
      : [
          routeThreadKey,
          activeProviderInstanceId,
          activeThread?.latestRun?.runId ?? "",
          activePendingApproval?.requestId ?? activePendingUserInput?.requestId ?? "",
        ].join(":");
  // Drop the snapshot as soon as the thread or model changes so it cannot resurface stale.
  if (
    usageLimitsPanel !== null &&
    usageLimitsKey !== null &&
    usageLimitsPanel.key !== usageLimitsKey
  ) {
    setUsageLimitsPanel(null);
  }
  const usageLimitSources = serverConfig?.usageLimitSources ?? EMPTY_USAGE_LIMIT_SOURCES;
  const usageLimitsReport = useMemo(
    () =>
      usageLimitsPanel !== null &&
      usageLimitsKey !== null &&
      usageLimitsPanel.key === usageLimitsKey &&
      activeProviderInstanceId !== null
        ? collectProviderUsageLimits(
            activeProviderInstanceId,
            providerStatuses,
            usageLimitSources,
            usageLimitsPanel.now,
          )
        : null,
    [
      activeProviderInstanceId,
      providerStatuses,
      usageLimitSources,
      usageLimitsKey,
      usageLimitsPanel,
    ],
  );
  const usageLimitsBanner = useMemo(
    () =>
      usageLimitsReport !== null && usageLimitsPanel !== null
        ? // A fresh id per opening: the stack keeps the last dismissed id as "exiting".
          usageLimitsBannerItem(
            `usage-limits:${usageLimitsPanel.key}:${usageLimitsPanel.now}`,
            usageLimitsReport,
            environmentId,
            () => setUsageLimitsPanel(null),
          )
        : null,
    [environmentId, usageLimitsPanel, usageLimitsReport],
  );
  // T3 owns /usage-limits only where Limits has data for the selected provider;
  // elsewhere the name stays the provider's own and is sent through untouched.
  const usageLimitsOffered =
    activeProviderStatus !== null &&
    hasProviderUsageLimits(activeProviderStatus.driver, providerStatuses, usageLimitSources);
  // Answered locally from the last Limits snapshot; the agent never sees it.
  const openUsageLimits = () => {
    const now = Date.now();
    const report =
      activeProviderInstanceId !== null && usageLimitsKey !== null
        ? collectProviderUsageLimits(
            activeProviderInstanceId,
            providerStatuses,
            usageLimitSources,
            now,
          )
        : null;
    if (report && usageLimitsKey !== null) {
      setUsageLimitsPanel({ key: usageLimitsKey, threadKey: routeThreadKey, now });
      return true;
    }
    setUsageLimitsPanel(null);
    toastManager.add({ type: "info", title: "Usage limits are unavailable for this provider" });
    return false;
  };
  const openUsageLimitsStable = useStableCallback(openUsageLimits);
  // Responses can resolve after navigating away; only the originating thread's panel clears.
  const clearUsageLimitsFor = (threadKey: string) =>
    setUsageLimitsPanel((current) =>
      current !== null && current.threadKey === threadKey ? null : current,
    );
  const {
    beginLocalDispatch,
    acceptLocalDispatch,
    resetLocalDispatch,
    localDispatchStartedAt,
    localDispatchAccepted,
    isPreparingWorktree: isLocallyPreparingWorktree,
    isSendBusy,
    backgroundSubmissionPending,
  } = useLocalDispatchState({
    activeThread,
    activeLatestRun,
    latestUserMessageId:
      serverProjection?.messages.findLast((message) => message.role === "user")?.id ?? null,
    serverUserItems,
    phase,
    activePendingApproval: activePendingApproval?.requestId ?? null,
    activePendingUserInput: activePendingUserInput?.requestId ?? null,
    threadError,
  });
  const optimisticCompactionMessage = optimisticUserMessages.at(-1);
  const latestServerUserItem = serverUserItems.at(-1);
  const compactRequestIsActive =
    (isSendBusy &&
      optimisticCompactionMessage !== undefined &&
      isCompactCommandMessage(optimisticCompactionMessage)) ||
    (latestServerUserItem?.type === "user_message" &&
      latestServerUserItem.text.trim().toLowerCase() === "/compact" &&
      latestServerUserItem.attachments.length === 0 &&
      latestServerUserItem.runId === activeActivityRun?.runId &&
      !isLatestRunSettled(activeActivityRun, activeRuntime));
  const isCompacting =
    (isSendBusy || phase === "connecting" || phase === "running") &&
    compactRequestIsActive &&
    !serverVisibleTurnItems.some(
      ({ item }) =>
        item.type === "compaction" &&
        item.runId === activeActivityRun?.runId &&
        item.status === "completed",
    );
  // A rewind is not agent work: the composer shows "Rewinding conversation"
  // instead of the timeline growing a Thinking row.
  const isWorking = deriveTimelineWorking({
    phase: waitingOnActiveRun ? "ready" : phase,
    isSendBusy,
    isCompacting,
    runlessWorkStartedAt,
  });
  const onlySending = isOnlySending({
    phase: waitingOnActiveRun ? "ready" : phase,
    isSendBusy,
    isCompacting,
    runlessWorkStartedAt,
  });
  const sendingAttachments = useMemo(
    () => optimisticUserMessages.flatMap((message) => message.attachments ?? []),
    [optimisticUserMessages],
  );
  // A send is usually confirmed at once and reads as work from the first frame. One that lasts,
  // because the connection or the computer hangs, must not claim that an agent works on it. Files
  // are often still on their way, so with them it is said sooner.
  const sendingShown = useDelayedStatus(
    routeThreadKey,
    onlySending ? true : null,
    SENDING_SHOW_DELAY_MS,
  );
  const sendingFilesShown = useDelayedStatus(
    routeThreadKey,
    onlySending && sendingAttachments.length > 0 ? true : null,
  );
  const isSending = sendingShown !== null || sendingFilesShown !== null;
  // A cached turn is still open but can't tell us it is working. A local send has its own progress.
  // A drop that mends at once, as after a short sleep, takes nothing off the page.
  const staleTurn =
    isWorking &&
    !isSending &&
    (activeConnectionWorkStatus === "offline" ||
      (activeReconnectingEnvironmentId !== null && reconnectWarningGraceElapsed));
  const scheduledRetry = serverProjection?.runs.find(
    (run) => run.automaticProviderRetry?.status === "scheduled",
  )?.automaticProviderRetry;
  const triesAgainByItself = scheduledRetry !== undefined;
  const { state: mascotState, moment: mascotMoment } = useTurnMascotMoments(
    routeThreadKey,
    isWorking,
    activePendingApproval !== null ||
      activePendingUserInput !== null ||
      activeThreadShell?.hasPendingUserInput === true,
    // A failed try is no end of the turn: "Stopped" would stand above the next try.
    triesAgainByItself ? undefined : activeLatestRun?.status,
    activeLatestRun?.runId,
  );
  const rawActiveContextWindow = useMemo(
    () =>
      deriveLatestContextWindowSnapshot(
        serverVisibleTurnItems ?? [],
        activeThreadLiveTokenUsage,
        activeContextProviderThread,
        {
          runs: serverProjection?.runs ?? [],
          attempts: serverProjection?.attempts ?? [],
          providerTurns: serverProjection?.providerTurns ?? [],
        },
      ),
    [
      activeThreadLiveTokenUsage,
      serverVisibleTurnItems,
      activeContextProviderThread,
      serverProjection?.runs,
      serverProjection?.attempts,
      serverProjection?.providerTurns,
    ],
  );
  // A selection changes before the next run replaces the active provider thread.
  const selectedContext =
    !activeContextProviderThread ||
    !composerSelectedModelSelection ||
    canContinueConversation(
      activeContextProviderThread.providerInstanceId,
      composerSelectedModelSelection.instanceId,
      providerStatuses,
    );
  const activeContextWindowKey =
    selectedContext && rawActiveContextWindow ? JSON.stringify(rawActiveContextWindow) : null;
  const activeContextWindow = useMemo(
    () =>
      activeContextWindowKey === null
        ? null
        : (JSON.parse(activeContextWindowKey) as typeof rawActiveContextWindow),
    [activeContextWindowKey],
  );
  const chatSelection = activeThreadShell?.modelSelection;
  const sessionDetails = useMemo(
    () =>
      chatSelection
        ? sessionConfiguration(
            serverConfig,
            chatSelection,
            reportedModelSelection,
            selectedContext && activeContextProviderThread
              ? (activeThreadLiveTokenUsage ?? activeContextProviderThread.contextUsage)
              : null,
          )
        : null,
    [
      serverConfig,
      chatSelection,
      reportedModelSelection,
      selectedContext,
      activeContextProviderThread,
      activeThreadLiveTokenUsage,
    ],
  );
  const pendingBackgroundTasks = useMemo(() => {
    if (serverProjection === null || serverProjection === undefined) {
      return [];
    }
    // Work an earlier turn left running keeps going while the agent answers a
    // later one, so it stays listed instead of vanishing until the turn ends.
    if (
      serverProjection.runs.some(
        (run) =>
          run.status === "preparing" || run.status === "starting" || run.status === "running",
      )
    ) {
      return [
        ...deriveBackgroundWorkDuringRun({
          runs: serverProjection.runs,
          providerThreads: serverProjection.providerThreads,
          turnItems: backgroundWorkCandidates(serverProjection.turnItems),
          activeProviderThreadId: serverProjection.thread.activeProviderThreadId,
          pullRequests: serverProjection.thread.pullRequests,
          subagents: serverProjection.subagents,
        }),
      ];
    }
    const sessionError =
      serverProjection.providerSessions.findLast(
        (session) => session.providerInstanceId === serverProjection.thread.providerInstanceId,
      )?.lastError ?? null;
    const latestRun =
      usageLimitRunPresentedAsLatest(
        serverProjection.runs,
        serverProjection.turnItems,
        sessionError,
      ) ?? latestUnheldRun(serverProjection.runs);
    return [
      ...derivePendingBackgroundWork({
        latestRun,
        providerThreads: serverProjection.providerThreads,
        turnItems: backgroundWorkCandidates(serverProjection.turnItems),
        activeProviderThreadId: serverProjection.thread.activeProviderThreadId,
        runs: serverProjection.runs,
        pullRequests: serverProjection.thread.pullRequests,
        subagents: serverProjection.subagents,
      }),
    ];
  }, [serverProjection]);
  const activeWorkStartedAt =
    deriveActiveWorkStartedAt(activeActivityRun, activeRuntime, localDispatchStartedAt) ??
    runlessWorkStartedAt;
  // Server-side workspace preparation: unlike the local-dispatch flag this
  // survives reloads and shows on remote viewers of the same thread.
  const activeRunPreparing = activeActivityRun?.status === "preparing";
  // The server queues a message behind a run that is still preparing its
  // worktree or starting its agent, so a send during setup waits there and
  // starts on its own instead of being refused.
  const sendQueuesBehindSetup =
    isServerThread && (activeRunPreparing || activeActivityRun?.status === "starting");
  // Such a send skips the local dispatch, so this keeps its thread's composer busy while it is
  // in flight.
  const [setupQueueSendThreadKey, setSetupQueueSendThreadKey] = useState<string | null>(null);
  useEffect(() => {
    attachmentPreviewHandoffByMessageIdRef.current = attachmentPreviewHandoffByMessageId;
  }, [attachmentPreviewHandoffByMessageId]);
  const clearAttachmentPreviewHandoff = (
    messageId: MessageId,
    previewUrls?: ReadonlyArray<string | undefined>,
  ) => {
    delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
    const currentPreviewUrls =
      previewUrls ?? attachmentPreviewHandoffByMessageIdRef.current[messageId] ?? [];
    setAttachmentPreviewHandoffByMessageId((existing) => {
      if (!(messageId in existing)) {
        return existing;
      }
      const next = { ...existing };
      delete next[messageId];
      attachmentPreviewHandoffByMessageIdRef.current = next;
      return next;
    });
    for (const previewUrl of currentPreviewUrls) {
      revokeBlobPreviewUrl(previewUrl);
    }
  };
  const clearAttachmentPreviewHandoffStable = useStableCallback(clearAttachmentPreviewHandoff);
  const clearAttachmentPreviewHandoffs = () => {
    attachmentPreviewPromotionInFlightByMessageIdRef.current = {};
    for (const previewUrls of Object.values(attachmentPreviewHandoffByMessageIdRef.current)) {
      for (const previewUrl of previewUrls) {
        revokeBlobPreviewUrl(previewUrl);
      }
    }
    attachmentPreviewHandoffByMessageIdRef.current = {};
    setAttachmentPreviewHandoffByMessageId((current) =>
      Object.keys(current).length === 0 ? current : {},
    );
  };
  const clearAttachmentPreviewHandoffsStable = useStableCallback(clearAttachmentPreviewHandoffs);
  // Unconfirmed messages outlive this view, so their previews are released where they leave
  // the chat: on failure, or once the server's copy replaces them.
  useEffect(() => clearAttachmentPreviewHandoffsStable, [clearAttachmentPreviewHandoffsStable]);
  const handoffAttachmentPreviews = (
    messageId: MessageId,
    previewUrls: Array<string | undefined>,
  ) => {
    if (previewUrls.length === 0) return;

    const previousPreviewUrls = attachmentPreviewHandoffByMessageIdRef.current[messageId] ?? [];
    const nextPreviewUrlSet = new Set(previewUrls);
    for (const previewUrl of previousPreviewUrls) {
      if (!nextPreviewUrlSet.has(previewUrl)) {
        revokeBlobPreviewUrl(previewUrl);
      }
    }
    setAttachmentPreviewHandoffByMessageId((existing) => {
      const next = {
        ...existing,
        [messageId]: previewUrls,
      };
      attachmentPreviewHandoffByMessageIdRef.current = next;
      return next;
    });
  };
  const handoffAttachmentPreviewsStable = useStableCallback(handoffAttachmentPreviews);
  const downloadFileAttachment = async (attachment: ChatFileAttachment) => {
    const connection = readPreparedConnection(environmentId);
    if (!connection) {
      toastManager.add({ type: "error", title: "The computer is not connected." });
      return;
    }

    try {
      const url = await resolveFileAttachmentUrl({
        attachment,
        environmentId,
        httpBaseUrl: connection.httpBaseUrl,
        createAssetUrl: createAttachmentAssetUrl,
      });
      if (isEncryptedEnvironmentUrl(url)) {
        await downloadEnvironmentFile(url, attachment.name);
        return;
      }
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = attachment.name;
      anchor.click();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: "Could not download " + attachment.name,
        description: error instanceof Error ? error.message : "The attachment is unavailable.",
      });
    }
  };
  const downloadFileAttachmentStable = useStableCallback(downloadFileAttachment);
  const openFileAttachment = (attachment: ChatFileAttachment) => {
    if (activeThreadRef) {
      useRightPanelStore.getState().openAttachment(activeThreadRef, attachment);
      return;
    }
  };
  const openFileAttachmentStable = useStableCallback(openFileAttachment);
  const serverAttachmentResources = useMemo(
    () =>
      selectHandoffImageResources(
        Object.keys(attachmentPreviewHandoffByMessageId).length === 0
          ? undefined
          : serverUserItems.map((item) => ({
              id: item.messageId,
              role: "user" as const,
              attachments: item.attachments,
            })),
        attachmentPreviewHandoffByMessageId,
      ),
    [serverUserItems, attachmentPreviewHandoffByMessageId],
  );
  const serverAttachmentUrls = useAssetUrls(environmentId, serverAttachmentResources, {
    signedUrlsOnly: true,
  });
  const serverAttachmentUrlById = useMemo(
    () =>
      new Map(
        serverAttachmentResources.flatMap((resource, index) => {
          const url = serverAttachmentUrls[index];
          return url ? [[resource.attachmentId, url] as const] : [];
        }),
      ),
    [serverAttachmentResources, serverAttachmentUrls],
  );
  useEffect(() => {
    const handoffs = Object.entries(attachmentPreviewHandoffByMessageId);
    if (typeof Image === "undefined" || handoffs.length === 0 || serverUserItems.length === 0) {
      return;
    }

    const cleanups: Array<() => void> = [];
    const userMessagesById = new Map(
      serverUserItems.map((item) => [String(item.messageId), item] as const),
    );

    for (const [messageId, handoffPreviewUrls] of handoffs) {
      if (attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId]) {
        continue;
      }

      const serverMessage = userMessagesById.get(messageId);
      if (serverMessage === undefined || serverMessage.attachments.length === 0) {
        continue;
      }

      const serverPreviewUrls = serverMessage.attachments.flatMap((attachment) =>
        attachment.type === "image"
          ? [serverAttachmentUrlById.get(attachment.id)].filter(
              (previewUrl): previewUrl is string => previewUrl !== undefined,
            )
          : [],
      );
      if (
        serverPreviewUrls.length === 0 ||
        serverPreviewUrls.length !== handoffPreviewUrls.length ||
        serverPreviewUrls.some(
          (previewUrl) => previewUrl.startsWith("blob:") || isEncryptedEnvironmentUrl(previewUrl),
        )
      ) {
        continue;
      }

      attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId] = true;

      let cancelled = false;
      const imageInstances: HTMLImageElement[] = [];

      const preloadServerPreviews = Promise.all(
        serverPreviewUrls.map(
          (previewUrl) =>
            new Promise<void>((resolve, reject) => {
              const image = new Image();
              imageInstances.push(image);
              const handleLoad = () => resolve();
              const handleError = () => reject(new Error("The picture could not be loaded."));
              image.addEventListener("load", handleLoad, { once: true });
              image.addEventListener("error", handleError, { once: true });
              image.src = previewUrl;
            }),
        ),
      );

      void preloadServerPreviews
        .then(() => {
          if (cancelled) {
            return;
          }
          clearAttachmentPreviewHandoffStable(messageId as MessageId, handoffPreviewUrls);
        })
        .catch(() => {
          if (!cancelled) {
            delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
          }
        });

      cleanups.push(() => {
        cancelled = true;
        delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
        for (const image of imageInstances) {
          image.src = "";
        }
      });
    }

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [
    attachmentPreviewHandoffByMessageId,
    clearAttachmentPreviewHandoffStable,
    serverAttachmentUrlById,
    serverUserItems,
  ]);
  const timelineAttachmentUrlById = useMemo(() => {
    if (Object.keys(attachmentPreviewHandoffByMessageId).length === 0)
      return serverAttachmentUrlById;
    const urls = new Map(serverAttachmentUrlById);
    for (const item of serverUserItems) {
      const handoffUrls = attachmentPreviewHandoffByMessageId[item.messageId];
      if (handoffUrls === undefined) continue;
      for (const [id, url] of handedOffPreviewUrlById(item.attachments, handoffUrls))
        urls.set(id, url);
    }
    return urls;
  }, [attachmentPreviewHandoffByMessageId, serverAttachmentUrlById, serverUserItems]);
  const anchoredTimelineMessages = useMemo(
    () =>
      feedbackSubmissions.flatMap((submission) =>
        submission.status === "interrupted"
          ? []
          : [
              { ...codexFeedbackMessage(submission), runId: null },
              { ...codexFeedbackMessage(submission, "assistant"), runId: null },
            ],
      ),
    [feedbackSubmissions],
  );
  const serverAttempts = serverProjection?.attempts;
  const serverNodes = serverProjection?.nodes;
  const serverPlans = serverProjection?.plans;
  const projectedRuns = serverProjection?.runs;
  const movedTo = serverProjection?.thread.movedTo ?? activeThreadShell?.source.movedTo;
  // A provider-native subagent cannot take messages: a status bar replaces the
  // composer and its strips. Its approvals and questions are asked on the
  // top-level parent thread.
  const showProviderSubagentBar = isProviderSubagent;
  // A bar stands in for the composer and its strips: a provider subagent, or a bot chat
  // while Bots are off.
  const composerReplaced =
    movedTo !== undefined || showProviderSubagentBar || parkedBot !== undefined;
  const composerMounted =
    !composerReplaced &&
    (!props.comparisonColumn || pendingApprovals.length > 0 || activePendingUserInput !== null);
  const showsQueuedRuns =
    composerMounted &&
    isServerThread &&
    activeThreadId !== null &&
    activeThread?.environmentId !== undefined;
  const queuedMessageIds = useMemo(
    () =>
      !showsQueuedRuns || projectedRuns === undefined || serverMessages === undefined
        ? undefined
        : getUserQueuedThreadRuns({ runs: projectedRuns, messages: serverMessages }).map(
            (run) => run.userMessageId,
          ),
    [projectedRuns, serverMessages, showsQueuedRuns],
  );
  const serverTimeline = useMemo(() => {
    return projectThreadTimelineEntries(activeThreadKey, {
      visibleTurnItems: serverVisibleTurnItems,
      optimisticMessages: optimisticUserMessages,
      anchoredMessages: anchoredTimelineMessages,
      attachmentUrlById: timelineAttachmentUrlById,
      ...(queuedMessageIds?.length ? { queuedMessageIds } : {}),
      ...(serverAttempts !== undefined && serverNodes !== undefined && serverPlans !== undefined
        ? {
            attempts: serverAttempts,
            nodes: serverNodes,
            plans: serverPlans,
          }
        : {}),
    });
  }, [
    activeThreadKey,
    anchoredTimelineMessages,
    optimisticUserMessages,
    queuedMessageIds,
    serverVisibleTurnItems,
    serverAttempts,
    serverNodes,
    serverPlans,
    timelineAttachmentUrlById,
  ]);
  const draftTimelineEntries = useMemo(
    () =>
      optimisticUserMessages.map(
        (message) =>
          ({
            id: message.id,
            kind: "message",
            createdAt: message.createdAt,
            message,
          }) as const,
      ),
    [optimisticUserMessages],
  );
  const timelineEntries = isServerThread ? serverTimeline.entries : draftTimelineEntries;
  const timelineMessages = useMemo(() => {
    const messages: ChatMessage[] = [];
    for (const entry of timelineEntries) {
      if (entry.kind === "message") messages.push(entry.message);
    }
    return messages;
  }, [timelineEntries]);
  // Prompt recall only needs the message contents when the user asks for them.
  const readPromptHistoryMessages = useStableCallback(() => timelineMessages);
  const userMessageCountUpToTwo = useMemo(() => {
    let count = 0;
    for (const message of timelineMessages) {
      if (message.role === "user") {
        count += 1;
        if (count >= 2) break;
      }
    }
    return count;
  }, [timelineMessages]);
  const hasEarlierPrompts = userMessageCountUpToTwo > 0;
  const [mountedThreadKey] = useState(activeThreadKey);
  const displayedTimeline = resolveThreadSwitchTimeline({
    mountedForActive: mountedThreadKey === activeThreadKey,
    loading: timelineEntries.length === 0 && threadSyncPhase !== null,
    activeThreadKey,
    nextEntries: timelineEntries,
    rememberedForActive: peekRememberedThreadTimeline<typeof timelineEntries>(activeThreadKey),
  });
  const displayedTimelineKey = displayedTimeline.displayThreadKey ?? routeThreadKey;
  const [bannerLaneElement, setBannerLaneElement] = useElementState<HTMLDivElement>();
  const bannerRoom = useBannerRoom(bannerLaneElement, displayedTimelineKey, timelineOverflow);
  const paintOnlyDisplayedTimeline = isPaintOnlyThreadTimeline(
    displayedTimeline.displayThreadKey,
    activeThreadKey,
  );
  const displayedThreadRef = parseScopedThreadKey(displayedTimelineKey);
  const worktreeSetupOwnerKey = draftId ?? routeThreadKey;
  const worktreeSetupActive =
    worktreeSetupRef !== null && worktreeSetupRef.ownerKey === worktreeSetupOwnerKey;
  // Keep the sending environment during local draft setup; revisiting a
  // canonical thread subscribes by its durable identity.
  const setupTarget = worktreeSetupActive ? worktreeSetupRef : routeThreadRef;
  const worktreeSetupQuery = useEnvironmentQuery(
    worktreeSetupActive ||
      (activeThread?.id === routeThreadRef.threadId &&
        (isLocallyPreparingWorktree || activeRunPreparing || activeThread.worktreePath !== null))
      ? vcsEnvironment.worktreeSetup({
          environmentId: setupTarget.environmentId,
          input: { threadId: setupTarget.threadId },
        })
      : null,
  );
  const latestWorktreeSetup = worktreeSetupQuery.data;
  useEffect(() => {
    setHeldWorktreeSetup((held) =>
      reconcileHeldWorktreeSetup({
        routeThreadKey,
        threadId: setupTarget.threadId,
        latest: latestWorktreeSetup,
        held,
      }),
    );
  }, [latestWorktreeSetup, routeThreadKey, setupTarget.threadId]);
  const { snapshot: liveWorktreeSetup, isPreparingWorktree } = resolveWorktreeSetupProgress({
    threadId: setupTarget.threadId,
    localPreparing: isLocallyPreparingWorktree,
    runStatus: activeActivityRun?.status,
    // A chat without a project keeps its own folder there, and nothing sets that up.
    hasWorktree:
      !activeProjectIsScratch &&
      ((serverProjection?.thread ?? activeThread)?.worktreePath != null ||
        serverProjection?.thread.worktreePending === true),
    latest: latestWorktreeSetup,
    held: heldWorktreeSetup?.routeThreadKey === routeThreadKey ? heldWorktreeSetup.snapshot : null,
  });
  const worktreeSetup = resolveVisibleWorktreeSetup({
    live: liveWorktreeSetup,
    recorded: null,
    turnStarted: activeActivityRun?.startedAt != null,
    // Counts the optimistic send too, so the row retires the moment the
    // follow-up is on screen rather than when the server echoes it back.
    followUpSent: userMessageCountUpToTwo > 1,
  });
  // Sends wait for the agent handoff, not for the setup script: an async
  // script keeps the snapshot running while the agent already works, and a
  // follow-up must not be held behind a slow install. Before the first
  // snapshot arrives the starting session stands in for it. Once the server
  // has the thread, a send queues behind the setup run instead.
  const worktreeSetupBlocksSend =
    !sendQueuesBehindSetup &&
    (worktreeSetup !== null
      ? worktreeSetup.phase === "running" && !worktreeSetupAgentStarted(worktreeSetup)
      : isPreparingWorktree);
  // An agent started now would read the files of the old branch while Git replaces them. One at
  // work already is there either way, and can still be steered.
  const isSwitchingBranch = useBranchSwitches(
    ({ switching }) => activeThreadKey !== null && switching.has(activeThreadKey),
  );
  const branchSwitchBlocksSend = isSwitchingBranch && !isWorking;
  const cancelWorktreeSetup = useAtomCommand(vcsEnvironment.cancelWorktreeSetup, {
    reportFailure: false,
  });
  const retryWorkspacePreparation = useAtomCommand(threadEnvironment.retryWorkspacePreparation);
  const retryableRunIdsKey = useMemo(
    () =>
      [
        ...workspacePreparationRetryRunIds(
          serverProjection?.runs ?? [],
          serverProjection?.turnItems ?? [],
        ),
      ].join("\n"),
    [serverProjection?.runs, serverProjection?.turnItems],
  );
  // Keyed by content so the timeline context only changes when a retry appears or clears.
  const retryableWorkspacePreparationRunIds = useMemo(
    () => new Set(retryableRunIdsKey === "" ? [] : (retryableRunIdsKey.split("\n") as RunId[])),
    [retryableRunIdsKey],
  );
  const onRetryWorkspacePreparation = (runId: RunId) => {
    // One retry per failed run: a second click lands after the run is preparing again.
    if (!activeThreadRef || retryingWorkspacePreparationRunIds.has(runId)) return;
    retryingWorkspacePreparationRunIds.add(runId);
    void retryWorkspacePreparation({
      environmentId: activeThreadRef.environmentId,
      input: { threadId: activeThreadRef.threadId, runId },
    })
      .then((result) => toastCommandFailure(result, "The workspace setup did not start again"))
      .finally(() => retryingWorkspacePreparationRunIds.delete(runId));
  };
  const onRetryWorkspacePreparationStable = useStableCallback(onRetryWorkspacePreparation);
  const onCancelWorktreeSetup = () => {
    if (!worktreeSetup || worktreeSetup.phase !== "running") return;
    void cancelWorktreeSetup({
      environmentId: setupTarget.environmentId,
      input: { threadId: worktreeSetup.threadId },
    }).then((result) => toastCommandFailure(result, "Could not cancel the worktree setup"));
  };
  const onCancelWorktreeSetupStable = useStableCallback(onCancelWorktreeSetup);
  // The setup terminal belongs to the thread that was set up. A failed
  // bootstrap deletes that thread and closes its terminals, so only offer the
  // terminal while the setup thread is still the active one.
  const onOpenWorktreeSetupTerminal = useMemo(() => {
    if (!worktreeSetup || !activeThreadRef || worktreeSetup.threadId !== activeThreadRef.threadId) {
      return null;
    }
    const setupThreadRef = activeThreadRef;
    return (terminalId: string) => {
      storeEnsureTerminal(setupThreadRef, terminalId, { open: true, active: true });
    };
  }, [activeThreadRef, storeEnsureTerminal, worktreeSetup]);
  const [dockedDraftHeroThreadKey, setDockedDraftHeroThreadKey] = useState<string | null>(null);
  const draftHeroDockRequested =
    activeThreadKey !== null && dockedDraftHeroThreadKey === activeThreadKey;
  const isDraftHeroState = resolveDraftHeroState({
    isLocalDraftThread,
    hasTimelineEntries: timelineEntries.length > 0,
    isWorking,
    draftHeroDockRequested,
    backgroundSubmissionPending,
    hasWorktreeSetupCard: worktreeSetup !== null,
  });
  const threadPanelOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(
      state.threadPanelVisibilityByThreadKey,
      activeThreadRef,
      threadPanelPresentation,
      !isDraftHeroState && chatBot === undefined,
    ),
  );
  // Appearance > New chat dashboard; off keeps the plain centered composer.
  const showNewChatDashboard = isDraftHeroState && settings.newChatDashboardEnabled;
  const showChatBackdrop = showNewChatDashboard || settings.chatBackdropEnabled;
  // The new chat's cloud; once open, its embers (or the docked arc with Chat backdrop on).
  const chatDitherMode = isDraftHeroState
    ? showChatBackdrop
      ? "cloud"
      : null
    : settings.chatBackdropEnabled
      ? null
      : "embers";
  const draftHeroTransition = useDraftHeroLayoutTransition(
    isDraftHeroState,
    panelAnimationsActive,
    panelAnimationDurationMs,
  );
  const captureDraftHeroComposerRect = draftHeroTransition.captureComposerRect;
  const { turnDiffSummaries } = useTurnDiffSummaries(serverProjection);

  const gitCwd = activeProject
    ? projectScriptCwd({
        project: { cwd: activeProject.workspaceRoot },
        worktreePath: activeThread?.worktreePath ?? null,
      })
    : null;
  const gitStatusCwd = activeThread?.worktreePath ?? gitCwd;
  const gitStatusQuery = useEnvironmentQuery(
    gitStatusCwd === null
      ? null
      : vcsEnvironment.status({
          environmentId,
          input: { cwd: gitStatusCwd },
        }),
  );
  const gitChanges = useAtomValue(vcsGitChangesAtom({ environmentId, cwd: gitStatusCwd ?? "" }));
  const workspaceMutationId = useMemo(
    () => deriveWorkspaceMutationId(serverVisibleTurnItems, turnDiffSummaries, gitChanges),
    [gitChanges, serverVisibleTurnItems, turnDiffSummaries],
  );
  // The server tells of changes by itself. Following it anew only helps after a failure.
  useWorkspaceMutationRefresh({
    enabled: gitStatusCwd !== null && gitStatusQuery.error !== null,
    mutationId: workspaceMutationId,
    refresh: gitStatusQuery.refresh,
    resourceKey: `git-status:${activeThreadKey ?? ""}:${gitStatusCwd ?? ""}`,
  });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const scriptKeybindings =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.keybindings ??
    DEFAULT_RESOLVED_KEYBINDINGS;
  const availableEditors = useAtomValue(primaryServerAvailableEditorsAtom);
  const remoteOpenState = useRemoteOpenState(activeThread?.environmentId ?? environmentId);
  const showOpenInPicker = shouldShowOpenInPicker({
    activeProjectName: activeProject?.title,
    activeThreadEnvironmentId: activeThread?.environmentId ?? environmentId,
    primaryEnvironmentId,
    remoteOpenMode: remoteOpenState.mode,
  });
  useOpenFavoriteEditorShortcut({
    enabled: showOpenInPicker && !props.comparisonColumn,
    environmentId: activeThread?.environmentId ?? environmentId,
    keybindings,
    availableEditors,
    openInCwd: gitCwd,
  });
  const manualCompactionProviderAvailable = useMemo(
    () =>
      hasAvailableCompactionProvider({
        providers: providerInstanceEntries,
        driverKind: selectedProvider,
        instanceId: activeProviderInstanceId,
        lockedInstanceId: lockedProvider
          ? (activeRuntime?.providerInstanceId ?? activeThread?.modelSelection.instanceId ?? null)
          : null,
      }),
    [
      activeProviderInstanceId,
      activeThread?.modelSelection.instanceId,
      activeRuntime?.providerInstanceId,
      lockedProvider,
      providerInstanceEntries,
      selectedProvider,
    ],
  );
  // A chat showing its own failure already says so; elsewhere, warn before the next run
  // hits the limit another chat just hit.
  const showProviderRecentFailure = !(
    visibleThreadError ||
    (serverRuntime?.status === "failed" && serverRuntime.lastErrorClass === "usage_limit")
  );
  const providerMinute = useNowMinuteMs(activeProviderStatus?.recentFailure?.resetAt !== undefined);
  const providerStatusBannerOptions = {
    showRecentFailure: showProviderRecentFailure,
    model: activeThread?.modelSelection.model,
    now: providerMinute,
  };
  const providerStatusBannerKey = getProviderStatusBannerKey(
    activeProviderStatus,
    providerStatusBannerOptions,
  );
  const [dismissedProviderStatusBannerKey, setDismissedProviderStatusBannerKey] = useState<
    string | null
  >(null);
  useEffect(() => {
    if (providerStatusBannerKey === null && dismissedProviderStatusBannerKey !== null) {
      setDismissedProviderStatusBannerKey(null);
    }
  }, [dismissedProviderStatusBannerKey, providerStatusBannerKey]);
  const visibleProviderStatus = shouldShowProviderStatusBanner(
    activeProviderStatus,
    dismissedProviderStatusBannerKey,
    providerStatusBannerOptions,
  )
    ? activeProviderStatus
    : null;
  // The run's own error row in the transcript says it already.
  const threadErrorBanner = isThreadErrorShownInTimeline(
    displayedTimeline.entries,
    timelineThreadError,
  )
    ? null
    : timelineThreadError;
  const hasTimelineTopBanner = Boolean(threadErrorBanner) || visibleProviderStatus !== null;
  const activeProjectCwd = activeProject?.workspaceRoot ?? null;
  const activeThreadWorktreePath = activeThread?.worktreePath ?? null;
  const activeWorkspaceRoot = activeThreadWorktreePath ?? activeProjectCwd ?? undefined;
  const [mediaSearch, setMediaSearch] = useState(false);
  const [mediaSeed, setMediaSeed] = useState<{
    items: readonly ThreadMediaItem[];
    cursor: string | null;
    partial: boolean;
  } | null>(null);
  const mediaSearchKey = useRef(activeThreadKey);
  useLayoutEffect(() => {
    mediaSearchKey.current = activeThreadKey;
  }, [activeThreadKey]);
  const loadMediaPage = useAtomCommand(threadMediaPageCommand, { reportFailure: false });
  const mediaJumpSequence = useRef(0);
  const [mediaJump, setMediaJump] = useState<
    (TimelineJumpRequest & { readonly threadKey: string | null }) | null
  >(null);
  // Open for one chat only: the next one's links are another list.
  const [linksOpenFor, setLinksOpenFor] = useState<string | null>(null);
  const openLinksStable = useStableCallback(() => {
    if (isServerThread) setLinksOpenFor(routeThreadKey);
  });
  const closeLinksStable = useStableCallback(() => setLinksOpenFor(null));
  const loadEarlierForLinksStable = useStableCallback(() => threadHistoryControls?.onLoadEarlier());
  useEffect(
    () => (paneFocused ? subscribeThreadLinksOpen(openLinksStable) : undefined),
    [openLinksStable, paneFocused],
  );
  useEffect(() => {
    setLinksOpenFor(null);
    setMediaGalleryOpen(false);
    setMediaSearch(false);
    setMediaSeed(null);
    setMediaJump(null);
  }, [activeThreadKey]);
  const hasThreadMedia = useChatHasMedia(routeThreadDetailRef, activeWorkspaceRoot);
  const readGallery = useCallback(
    () =>
      serverProjection !== null
        ? threadMediaIndex(
            {
              visibleTurnItems: galleryHistoryRows(
                serverVisibleTurnItems,
                serverThreadHistory.windows,
              ),
              messages: serverProjection.messages,
            },
            { workspaceRoot: activeWorkspaceRoot },
          )
        : [],
    [
      serverProjection?.messages,
      serverVisibleTurnItems,
      serverThreadHistory.windows,
      activeWorkspaceRoot,
    ],
  );
  const threadMedia = useMemo(
    () => (mediaGalleryOpen ? readGallery() : []),
    [mediaGalleryOpen, readGallery],
  );
  const openMediaGallery = async () => {
    if (!activeThreadRef || mediaSearch) return;
    const key = activeThreadKey;
    let cursor = serverThreadHistory.historyCursor;
    if (hasThreadMedia && (!serverThreadHistory.windows || readGallery().length > 0)) {
      setMediaSeed({ items: [], cursor, partial: false });
      setMediaGalleryOpen(true);
      return;
    }
    setMediaSearch(true);
    let partial = false;
    while (cursor) {
      const result = await loadMediaPage({
        environmentId: activeThreadRef.environmentId,
        input: { threadId: activeThreadRef.threadId, cursor },
      });
      if (mediaSearchKey.current !== key) return;
      if (result._tag === "Failure") {
        setMediaSearch(false);
        toastCommandFailure(result, "Could not load earlier media", { cutOffToo: true });
        return;
      }
      partial ||= result.value.partial === true;
      cursor = result.value.nextCursor;
      if (result.value.items.length) {
        setMediaSeed({ items: result.value.items, cursor, partial });
        setMediaSearch(false);
        setMediaGalleryOpen(true);
        return;
      }
    }
    setMediaSearch(false);
    toastManager.add({
      type: "info",
      title: partial ? "Some older media is unavailable" : "No media in this chat",
    });
  };
  const openMediaGalleryStable = useStableCallback(() => void openMediaGallery());
  const showMediaInChat = (item: ThreadMediaItem) => {
    setMediaGalleryOpen(false);
    setMediaJump({ item, sequence: ++mediaJumpSequence.current, threadKey: activeThreadKey });
  };
  const showLinkInChatStable = useStableCallback((link: ThreadWebLink) => {
    setLinksOpenFor(null);
    setMediaJump({
      item: link.target,
      sequence: ++mediaJumpSequence.current,
      threadKey: activeThreadKey,
      highlight: true,
    });
  });
  const onMediaJumpHandledStable = useStableCallback((sequence: number) =>
    setMediaJump((current) => (current?.sequence === sequence ? null : current)),
  );
  useThreadSearchJump(routeThreadDetailRef, (item) => {
    setMediaJump({
      item,
      sequence: ++mediaJumpSequence.current,
      threadKey: activeThreadKey,
      highlight: true,
    });
  });
  useEffect(() => {
    if (
      !mediaJump ||
      mediaJump.sequence !== mediaJumpSequence.current ||
      mediaJump.threadKey !== activeThreadKey ||
      !routeThreadDetailRef ||
      serverThreadHistory.loading ||
      serverThreadHistory.error
    )
      return;
    if (serverVisibleTurnItems.some((row) => matchesTimelineJump(row, mediaJump.item))) return;
    const throughEntryId = mediaJump.item.messageId ?? mediaJump.item.sourceItemId;
    if (
      !serverThreadHistory.hasMoreHistory ||
      serverThreadHistory.unavailableEntryId === throughEntryId
    ) {
      if (threadStatus !== "live") return;
      onMediaJumpHandledStable(mediaJump.sequence);
      toastManager.add({ type: "info", title: HISTORY_TARGET_UNAVAILABLE });
      return;
    }
    void loadEarlierThreadHistory({
      environmentId: routeThreadDetailRef.environmentId,
      input: {
        threadId: routeThreadDetailRef.threadId,
        throughEntryId,
        position: "around",
      },
    });
  }, [
    onMediaJumpHandledStable,
    mediaJump,
    activeThreadKey,
    routeThreadDetailRef,
    threadStatus,
    serverThreadHistory,
    serverVisibleTurnItems,
    loadEarlierThreadHistory,
  ]);

  const rememberTimeline = useMemo(
    () =>
      threadDetailLoading
        ? null
        : makeTimelineRecorder({
            threadKey: activeThreadKey,
            entries: timelineEntries,
            markdownCwd: gitCwd,
            workspaceRoot: activeWorkspaceRoot ?? null,
          }),
    [activeThreadKey, activeWorkspaceRoot, gitCwd, threadDetailLoading, timelineEntries],
  );
  useLayoutEffect(() => {
    rememberTimeline?.();
  }, [rememberTimeline]);
  const heldPaintContext = paintOnlyDisplayedTimeline
    ? peekHeldThreadTimeline<typeof timelineEntries>()
    : null;
  const activeTerminalLaunchContext =
    terminalUiLaunchContext?.threadId === activeThreadId ? terminalUiLaunchContext : null;
  // Git status arrives after the composer paints. A checkout seen earlier in
  // this session answers from memory, so a non-Git project does not mount the
  // branch strip and then drop it. A never-seen checkout assumes Git, which
  // is what nearly every project is, except the folder for chats without one.
  const liveIsGitRepo = gitStatusQuery.data?.isRepo;
  useEffect(() => {
    if (gitStatusCwd !== null && liveIsGitRepo !== undefined) {
      rememberCheckoutIsRepo(environmentId, gitStatusCwd, liveIsGitRepo);
    }
  }, [environmentId, gitStatusCwd, liveIsGitRepo]);
  const isGitRepo =
    liveIsGitRepo ??
    recallCheckoutIsRepo(environmentId, gitStatusCwd) ??
    activeProject?.isScratch !== true;
  // When context is enabled, keep a hidden, off-flow strip mounted so the composer
  // can measure whether its relocated controls fit. The visible chrome remains
  // content-driven: Git/environment context or controls that actually fit.
  const moveThread = serverProjection?.thread ?? activeThreadShell?.source;
  const movedFrom =
    moveThread === undefined || moveThread.id !== activeThreadId
      ? undefined
      : getThreadMovedFrom(moveThread, moveThread.movedFrom ?? activeThreadShell?.source.movedFrom);
  useCarryMovedDraft(movedFrom, activeThreadRef);
  // Compared chats share a composer outside their timelines. Their hidden overlays
  // never measure a positive height to replace the last draft's full-window inset.
  const hideComposerOverlay = props.comparisonColumn && !composerMounted;
  const composerTimelineInset = hideComposerOverlay ? 0 : measuredTimelineInset;
  const scrollToEndClearance = hideComposerOverlay ? 0 : measuredClearance;
  const providerSubagentModels = selectedProviderEntry?.models ?? EMPTY_PROVIDER_MODELS;
  // Providers can report a dated id or alias (claude-haiku-4-5-20251001).
  const providerSubagentModelSlug = selectedProviderEntry
    ? resolveSelectableModel(
        selectedProviderEntry.driverKind,
        activeThread?.modelSelection.model,
        providerSubagentModels,
      )
    : null;
  const providerSubagentCatalogModel = providerSubagentModels.find(
    (model) => model.slug === providerSubagentModelSlug,
  );
  const providerSubagentModelLabel = providerSubagentCatalogModel
    ? getTriggerDisplayModelName(providerSubagentCatalogModel)
    : formatModelSlugName(activeThread?.modelSelection.model ?? "");
  const providerSubagentEffortLabel =
    activeThread === undefined
      ? null
      : formatModelSelectionEffort(
          activeThread.modelSelection,
          providerSubagentModels,
          reportedModelSelection,
        );
  const mountComposerContextStrip = shouldShowComposerContextStrip({
    isDraftHeroState,
    persistInActiveThreads: settings.persistComposerContextStrip,
    hasActiveProject: activeProject !== null && !composerReplaced,
    isGitRepo,
    showEnvironmentIndicator: showComposerEnvironmentIndicator,
    hostsRestingComposerControls: routeKind === "server",
  });
  const showComposerContextStrip = shouldShowComposerContextStrip({
    isDraftHeroState,
    persistInActiveThreads: settings.persistComposerContextStrip,
    hasActiveProject: activeProject !== null && !composerReplaced,
    isGitRepo,
    showEnvironmentIndicator: showComposerEnvironmentIndicator,
    hostsRestingComposerControls: routeKind === "server" && restingComposerControlsVisible,
  });
  const mountComposerModelStrip =
    routeKind === "server" && !mountComposerContextStrip && !composerReplaced;
  const showComposerModelStrip = mountComposerModelStrip && restingComposerControlsVisible;
  const terminalShortcutLabelOptions = useMemo(
    () => ({
      context: {
        terminalFocus: true,
        terminalOpen: Boolean(terminalUiState.terminalOpen),
      },
    }),
    [terminalUiState.terminalOpen],
  );
  const splitTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.split", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const splitTerminalVerticalShortcutLabel = useMemo(
    () =>
      shortcutLabelForCommand(keybindings, "terminal.splitVertical", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const newTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.new", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const closeTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.close", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const onToggleDiff = () => {
    if (!isServerThread) {
      return;
    }
    if (!diffOpen) {
      onDiffPanelOpen?.();
    }
    if (activeThreadRef) {
      useRightPanelStore.getState().toggle(activeThreadRef, "diff");
    }
  };
  const onToggleDiffStable = useStableCallback(onToggleDiff);

  const needsLoadBalancing = automaticEnvironment && !draftThread?.loadBalancedEnvironmentId;
  const loadBalancingCandidates = useMemo(
    () =>
      needsLoadBalancing
        ? logicalProjectEnvironments
            .filter((candidate) => {
              const environment = environmentById.get(candidate.environmentId);
              return (
                environment?.connection.phase === "connected" &&
                (loadBalancingSettings.loadBalancingWeights[candidate.environmentId] ?? 50) > 0 &&
                environment.serverConfig?.providers.some(
                  (provider) =>
                    (activeProviderInstanceId === null ||
                      provider.instanceId === activeProviderInstanceId) &&
                    provider.driver === selectedProvider &&
                    // The destination project may override the machine switch.
                    (environment.serverConfig?.settings
                      ? resolveProjectProviderInstanceEnabled(
                          environment.serverConfig.settings,
                          candidate.projectId,
                          provider.instanceId,
                        )
                      : provider.enabled) &&
                    provider.installed &&
                    provider.status !== "error" &&
                    provider.auth.status !== "unauthenticated" &&
                    provider.availability !== "unavailable",
                )
              );
            })
            .map((candidate) => candidate.environmentId)
        : [],
    [
      needsLoadBalancing,
      logicalProjectEnvironments,
      environmentById,
      loadBalancingSettings.loadBalancingWeights,
      activeProviderInstanceId,
      selectedProvider,
    ],
  );
  const loadBalancing = useLoadBalancedEnvironment(
    loadBalancingCandidates,
    loadBalancingSettings.loadBalancingWeights,
  );
  useEffect(() => {
    if (!needsLoadBalancing || loadBalancing.pending || !draftId || sendInFlightRef.current) return;
    const target = logicalProjectEnvironments.find(
      (environment) => environment.environmentId === loadBalancing.environmentId,
    );
    if (!target?.projectId) return;
    const draft = getDraftSession(draftId);
    if (draft) carryFanoutSelections(draft, target.environmentId);
    setDraftThreadContext(draftId, {
      projectRef: scopeProjectRef(target.environmentId, target.projectId),
      environmentSelection: "auto",
      loadBalancedEnvironmentId: target.environmentId,
    });
  }, [
    needsLoadBalancing,
    loadBalancing.pending,
    loadBalancing.environmentId,
    draftId,
    logicalProjectEnvironments,
    getDraftSession,
    setDraftThreadContext,
  ]);
  const [draftComputerModelSwitch, setDraftComputerModelSwitch] = useState<
    | {
        readonly kind: "pending";
        readonly draftId: DraftId;
        readonly environmentId: EnvironmentId;
        readonly computerLabel: string;
        readonly modelLabel: string;
        readonly sourceDriver: ProviderDriverKind | null;
        readonly selection: ModelSelection;
        readonly auto: boolean;
      }
    | ({ readonly kind: "fallback" } & DraftComputerModelFallback)
    | null
  >(null);
  const onAutoEnvironment = () => {
    if (envLocked || !draftId) return;
    if (composerHasAttachments) {
      toastManager.add({
        type: "warning",
        id: "load-balancing-attachments",
        title: "Keep attachments on this computer",
        description:
          "Remove attachments before choosing automatic routing, then attach them on the selected computer.",
      });
      return;
    }
    setDraftComputerModelSwitch(null);
    loadBalancing.refresh(
      logicalProjectEnvironments.map((environment) => environment.environmentId),
    );
    setDraftThreadContext(draftId, {
      environmentSelection: "auto",
      loadBalancedEnvironmentId: null,
      branch: null,
      worktreePath: null,
    });
  };
  const onAutoEnvironmentStable = useStableCallback(onAutoEnvironment);
  const autoEnvironmentLabel = automaticEnvironment
    ? draftThread?.loadBalancedEnvironmentId
      ? "Auto balance"
      : loadBalancing.pending
        ? "Checking computers…"
        : loadBalancing.failed
          ? "Auto balance unavailable"
          : "Auto balance"
    : undefined;

  // The machine an in-flight switch is heading to; a newer switch replaces it.
  const environmentChangeRef = useRef<{ readonly environmentId: EnvironmentId } | null>(null);
  const [isRetargetingDraft, setIsRetargetingDraft] = useState(false);
  const pendingDraftComputerModel =
    draftComputerModelSwitch?.kind === "pending" && draftComputerModelSwitch.draftId === draftId
      ? draftComputerModelSwitch
      : null;
  const isEnvironmentChanging = isRetargetingDraft || pendingDraftComputerModel !== null;
  const draftComputerModelMessage =
    draftId && !autoModelSelected
      ? draftComputerModelFallbackMessage(
          draftComputerModelSwitch?.kind === "fallback" ? draftComputerModelSwitch : null,
          environmentId,
          composerSelectedModelSelection,
        )
      : null;
  useEffect(() => {
    const pending = pendingDraftComputerModel;
    if (!pending || environmentId !== pending.environmentId || !serverConfig || !activeProject)
      return;
    let canceled = false;
    // Read once per switch, not subscribed to: the owner's habits do not change mid-switch.
    const used = draftComputerUsedModels(readThreadShells(), readServerConfigs(), Date.now());
    const resolve = (defaults: typeof harnessDefaultsQuery.data) =>
      resolveDraftComputerModel(
        serverConfig,
        activeProject,
        pending.selection,
        pending.sourceDriver,
        defaults,
        used,
      );
    const apply = (result: ReturnType<typeof resolve>) => {
      if (canceled) return;
      const selection = result.selection;
      if (selection) {
        setComposerDraftModelSelection(pending.draftId, selection, {
          explicit: true,
          accountPinned: true,
          replaceOptions: true,
          auto: pending.auto,
        });
      }
      setDraftComputerModelSwitch(
        result.kind === "fallback" && selection
          ? {
              kind: "fallback",
              environmentId,
              computerLabel: pending.computerLabel,
              modelLabel: pending.modelLabel,
              fallbackLabel: draftComputerModelLabel(serverConfig, selection),
              selection,
            }
          : null,
      );
    };
    const result = resolve(null);
    if (result.kind === "matched") apply(result);
    else void readHarnessDefaults(environmentId).then((defaults) => apply(resolve(defaults)));
    return () => {
      canceled = true;
    };
  }, [
    activeProject,
    environmentId,
    pendingDraftComputerModel,
    serverConfig,
    setComposerDraftModelSelection,
  ]);
  useLayoutEffect(() => {
    return () => {
      environmentChangeRef.current = null;
      setIsRetargetingDraft(false);
    };
  }, [draftId, activeProjectKey]);

  const onEnvironmentChange = (
    nextEnvironmentId: EnvironmentId,
    options?: { readonly automatic?: boolean },
  ) => {
    const automatic = options?.automatic === true;
    if (envLocked || !draftId || sendInFlightRef.current) return;
    const originalDraft = getDraftSession(draftId);
    if (!originalDraft || originalDraft.promotedTo) return;
    const target = logicalProjectEnvironments.find(
      (env) => env.environmentId === nextEnvironmentId,
    );
    if (!target) return;
    const request = { environmentId: target.environmentId };
    environmentChangeRef.current = request;
    setIsRetargetingDraft(false);
    let touchedWhileRetargeting = false;
    const retarget = (project: (typeof allProjects)[number]) => {
      const currentDraft = getDraftSession(draftId);
      if (
        environmentChangeRef.current !== request ||
        sendInFlightRef.current ||
        !currentDraft ||
        currentDraft.promotedTo ||
        currentDraft.environmentId !== originalDraft.environmentId ||
        currentDraft.projectId !== originalDraft.projectId ||
        (automatic && (touchedWhileRetargeting || draftHasUserChoices(draftId)))
      )
        return;
      if (currentDraft.environmentId !== target.environmentId) {
        const composer = useComposerDraftStore.getState().getComposerDraft(draftId);
        const pick = composer?.activeProvider
          ? composer.modelSelectionByProvider[composer.activeProvider]
          : null;
        const selection = pick ?? composerSelectedModelSelection ?? activeThread?.modelSelection;
        setDraftComputerModelSwitch(
          selection?.model
            ? {
                kind: "pending",
                draftId,
                environmentId: target.environmentId,
                computerLabel: privateNameNow("Computer", target.environmentId, target.label),
                modelLabel: draftComputerModelLabel(serverConfig, selection),
                sourceDriver:
                  providerStatuses.find(({ instanceId }) => instanceId === selection.instanceId)
                    ?.driver ??
                  settings.providerInstances[selection.instanceId]?.driver ??
                  null,
                selection,
                auto: draftOnAuto,
              }
            : null,
        );
      }
      carryFanoutSelections(currentDraft, target.environmentId);
      if (!automatic) rememberNewChatEnvironment(target.environmentId);
      const projectRef = scopeProjectRef(target.environmentId, project.id);
      if (activeProjectIsScratch) {
        // Scratch projects are machine-local, so move their logical mapping too.
        setLogicalProjectDraftThreadId(
          deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings),
          projectRef,
          draftId,
          {
            environmentSelection: automatic ? "auto" : "manual",
            loadBalancedEnvironmentId: null,
          },
        );
      } else {
        setDraftThreadContext(draftId, {
          projectRef,
          environmentSelection: automatic ? "auto" : "manual",
          loadBalancedEnvironmentId: null,
        });
      }
    };
    const finish = () => {
      if (environmentChangeRef.current === request) {
        environmentChangeRef.current = null;
        setIsRetargetingDraft(false);
      }
    };
    if (target.projectId !== null) {
      const project = allProjects.find(
        (project) =>
          project.environmentId === target.environmentId && project.id === target.projectId,
      );
      if (project) retarget(project);
      finish();
      return;
    }
    if (automatic) {
      const markTouched = () => {
        touchedWhileRetargeting = true;
      };
      const events = ["keydown", "pointerdown", "drop", "paste", "beforeinput"] as const;
      for (const type of events) window.addEventListener(type, markTouched, true);
      void openScratchProject(target.environmentId)
        .then((project) => {
          if (project) retarget(project);
        })
        .finally(() => {
          for (const type of events) window.removeEventListener(type, markTouched, true);
          finish();
        });
      return;
    }
    // Keep send disabled until the destination Scratch project is ready.
    setIsRetargetingDraft(true);
    void openScratchProject(target.environmentId, "Could not switch computer")
      .then((project) => {
        if (project) retarget(project);
      })
      .finally(finish);
  };
  const onEnvironmentChangeStable = useStableCallback(onEnvironmentChange);
  const onAutoEnvironmentChangeStable = useStableCallback((nextEnvironmentId: EnvironmentId) =>
    onEnvironmentChange(nextEnvironmentId, { automatic: true }),
  );
  // Only once it is connected, has a scratch folder, and can be operated: never wake a resting
  // computer or move into one that is signed out.
  const answeredNewChatComputer = resolveRememberedNewChatComputer(
    preferredNewChatEnvironmentId,
    environments,
  );
  const canOperateAnsweredComputer = useEnvironmentScope(
    answeredNewChatComputer,
    AuthOrchestrationOperateScope,
  );
  useLateNewChatComputer(
    draftId,
    activeProjectIsScratch &&
      answeredNewChatComputer !== null &&
      answeredNewChatComputer !== environmentId &&
      canOperateAnsweredComputer &&
      scratchWorkspaceRootFor(answeredNewChatComputer) !== null &&
      logicalProjectEnvironments.some((option) => option.environmentId === answeredNewChatComputer)
      ? answeredNewChatComputer
      : null,
    onAutoEnvironmentChangeStable,
  );

  const activeTerminalGroup =
    terminalUiState.terminalGroups.find(
      (group) => group.id === terminalUiState.activeTerminalGroupId,
    ) ??
    terminalUiState.terminalGroups.find((group) =>
      group.terminalIds.includes(terminalUiState.activeTerminalId),
    ) ??
    null;
  const hasReachedSplitLimit =
    (activeTerminalGroup?.terminalIds.length ?? 0) >= MAX_TERMINALS_PER_GROUP;
  const setThreadError = useMemo(
    () =>
      makeThreadErrorSetter({
        routeThreadRef,
        routeThreadKey,
        draftId,
        serverThreadRef: serverThread
          ? { threadId: serverThread.id, environmentId: serverThread.environmentId }
          : null,
        setLocalServerErrorsByThreadKey,
        setLocalDraftErrorsByDraftId,
      }),
    [draftId, routeThreadKey, routeThreadRef, serverThread?.id, serverThread?.environmentId],
  );

  const focusComposer = () => {
    if (!paneFocused || document.fullscreenElement) return;
    composerRef.current?.focusAtEnd();
  };
  const focusComposerStable = useStableCallback(focusComposer);
  const canInterruptRunningThread =
    canOperateThread &&
    (deriveCanInterruptRunningThread(activeThread !== undefined, activeRuntime) ||
      triesAgainByItself);
  const onInterrupt = async (keepHelpers = false) => {
    if (
      !activeThread ||
      !readEnvironmentScope(activeThread.environmentId, AuthOrchestrationOperateScope)
    )
      return false;
    // A chat in sync names its run, so Stop reaches the agent without reading the chat first.
    const run =
      threadStatus === "live" && serverProjection !== null
        ? runToStop(serverProjection.runs, keepHelpers)
        : undefined;
    const result = await interruptThreadTurn({
      environmentId,
      input: {
        threadId: activeThread.id,
        ...(run === undefined ? {} : { runId: run.id }),
        ...(keepHelpers ? { keepHelpers: true } : {}),
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setThreadError(
        activeThread.id,
        error instanceof Error ? error.message : "Could not stop the agent. Try again.",
      );
    } else if (result._tag === "Success") setThreadError(activeThread.id, null);
    return result._tag === "Success";
  };
  const onInterruptStable = useStableCallback(() => onInterrupt());
  const onStopReplyStable = useStableCallback(() => onInterrupt(true));
  useEffect(() => subscribeSnapShotComposerFocus(focusComposerStable), [focusComposerStable]);
  const scheduleComposerFocus = () => {
    window.requestAnimationFrame(() => {
      focusComposer();
    });
  };
  const scheduleComposerFocusStable = useStableCallback(scheduleComposerFocus);
  const useArtifactTemplate = (template: CodexArtifactTemplate) => {
    const composer = composerRef.current;
    if (!composer) return;

    const currentDraft = composer.getSendContext().prompt;
    const prompt = codexArtifactTemplatePromptToAppend(currentDraft, template);
    if (prompt !== null && !composer.insertTextAtEnd(prompt, { ensureLeadingBoundary: true })) {
      toastManager.add({
        type: "error",
        title: "Could not add to chat",
        description: "The composer is busy; try again once it is ready.",
      });
      return;
    }
    scheduleComposerFocus();
  };
  const useArtifactTemplateStable = useStableCallback(useArtifactTemplate);
  const latestRunForContinue =
    serverProjection !== null && serverProjection.runs.length > 0
      ? serverLatestRun
      : (activeThreadShell?.latestRun ?? null);
  const continueOnModelRunId =
    isServerThread && canOperateThread && latestRunForContinue?.status === "failed"
      ? latestRunForContinue.runId
      : null;
  const continueFailedRun = async (
    words: readonly string[],
    chosen: { modelSelection?: ModelSelection; interactionMode: ProviderInteractionMode },
    failedTitle: string,
  ) => {
    if (continueOnModelRunId === null || !activeThread || continuingOnModelRef.current) return;
    continuingOnModelRef.current = true;
    setContinuingOnModel(true);
    const key = [...words, environmentId, continueOnModelRunId, chosen.modelSelection];
    let result: Awaited<ReturnType<typeof startThreadTurn>>;
    try {
      result = await sendOnce(key, (id) => {
        const { commandId, messageId } = sentMessageIds(id);
        return startThreadTurn({
          environmentId,
          input: {
            commandId,
            threadId: activeThread.id,
            continueWorkOfRunId: continueOnModelRunId,
            message: { messageId, role: "user", text: "Continue.", attachments: [] },
            ...chosen,
            runtimeMode,
            dispatchMode: "auto",
          },
        });
      });
    } finally {
      continuingOnModelRef.current = false;
      setContinuingOnModel(false);
    }
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: failedTitle,
        description: error instanceof Error ? error.message : undefined,
      });
      return;
    }
    setThreadError(activeThread.id, null);
  };
  // The provider refused or hit its limit: the same chat goes on with another model, which
  // receives the conversation through the usual cross-provider handoff.
  const continueOnModel = async (candidate: ContinueCandidate) => {
    if (
      continueOnModelRunId === null ||
      !activeThread ||
      continuingOnModel ||
      continuingOnModelRef.current
    )
      return;
    const remembered =
      useComposerDraftStore.getState().stickyOptionsByModelByProvider[candidate.instanceId]?.[
        candidate.model
      ];
    const { modelSelection, interactionMode: targetInteractionMode } =
      resolveContinueOnModelDispatch({
        providers: providerStatuses,
        candidate,
        rememberedOptions: remembered,
        interactionMode,
        planModeEnabled: settings.planModeEnabled,
      });
    setComposerDraftModelSelection(
      scopeThreadRef(activeThread.environmentId, activeThread.id),
      modelSelection,
      { explicit: true, replaceOptions: true },
    );
    await continueFailedRun(
      ["continue on"],
      { modelSelection, interactionMode: targetInteractionMode },
      `Couldn't continue on ${candidate.label}`,
    );
  };
  const continueOnModelStable = useStableCallback(continueOnModel);
  const tryAgainStable = useStableCallback(() => {
    if (!continuingOnModel && !continuingOnModelRef.current && !triesAgainByItself)
      void continueFailedRun(["try again"], { interactionMode }, "Couldn't try again");
  });
  const continueMinute = useNowMinuteMs(continueOnModelRunId !== null);
  const continueOnModelTarget = useMemo<TimelineContinueOnModel | null>(() => {
    if (continueOnModelRunId === null || !activeThread) return null;
    const candidates = continueOnModelCandidates({
      providers: providerStatuses,
      settings,
      projectId: activeThread.projectId,
      failedInstanceId: activeThread.modelSelection.instanceId,
      failedModel: activeThread.modelSelection.model,
      failedOptions: activeThread.modelSelection.options,
      now: continueMinute,
      // Read once a run has failed, not subscribed to: the choices are the models the owner
      // starts chats with.
      history: readThreadShells()
        .filter((chat) => chat.environmentId === activeThread.environmentId)
        .map((chat) => ({
          createdBy: chat.source.createdBy,
          createdAt: Date.parse(chat.createdAt),
          modelSelection: chat.modelSelection,
        })),
    })
      .filter(
        (candidate) =>
          getStartedThreadModelChangeBlockReason({
            providers: providerStatuses,
            hasStartedSession: activeRuntime !== null,
            supportsProviderSwitchingViaHandoff,
            currentModelSelection: activeThread.modelSelection,
            currentProviderInstanceId: activeRuntime?.providerInstanceId ?? null,
            nextModelSelection: { instanceId: candidate.instanceId, model: candidate.model },
          }) === null,
      )
      .slice(0, 5);
    return {
      runId: continueOnModelRunId,
      candidates,
      busy: continuingOnModel,
      canTryAgain: !triesAgainByItself,
      onContinue: continueOnModelStable,
      onTryAgain: tryAgainStable,
    };
  }, [
    activeRuntime,
    activeThread,
    continueOnModelRunId,
    continueOnModelStable,
    continuingOnModel,
    continueMinute,
    providerStatuses,
    settings,
    supportsProviderSwitchingViaHandoff,
    triesAgainByItself,
    tryAgainStable,
  ]);
  // An MCP App's approved `ui/message`: queued like a typed message, so it
  // never steers or interrupts a running turn.
  const sendAppMessage = async (text: string) => {
    if (!isServerThread || activeThreadId === null) {
      throw new Error("Messages from apps need a started chat.");
    }
    const result = await startThreadTurn({
      environmentId,
      input: {
        threadId: activeThreadId,
        message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        runtimeMode,
        interactionMode,
        dispatchMode: "queue",
      },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      throw error instanceof Error ? error : new Error("Could not send the app's message.");
    }
  };
  const sendAppMessageStable = useStableCallback(sendAppMessage);
  // A bot's empty state offers starters; tapping one sends it as the user's first message.
  const sendBotStarter = (text: string) => {
    void sendAppMessage(text).catch((error: unknown) =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Message not sent",
          description: error instanceof Error ? error.message : "Try again.",
        }),
      ),
    );
  };
  const sendBotStarterStable = useStableCallback(sendBotStarter);
  // A native card action or input submission sends through the normal turn path,
  // steering if a run is currently active.
  const sendCardReply = async (payload: {
    readonly text: string;
    readonly context: import("@t3tools/contracts").OrchestrationMessageContext;
  }) => {
    if (!isServerThread || activeThreadId === null) {
      throw new Error("Card replies need a started chat.");
    }
    const dispatchMode = phase === "running" ? "steer" : "auto";
    const words = ["card reply", environmentId, activeThreadId, payload];
    const result = await sendOnce(words, (id) => {
      const { commandId, messageId } = sentMessageIds(id);
      return startThreadTurn({
        environmentId,
        input: {
          commandId,
          threadId: activeThreadId,
          message: {
            messageId,
            role: "user",
            text: payload.text,
            context: payload.context,
            attachments: [],
          },
          runtimeMode,
          interactionMode,
          dispatchMode,
        },
      });
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      throw error instanceof Error ? error : new Error("Could not send the card reply.");
    }
  };
  const sendCardReplyStable = useStableCallback(sendCardReply);
  const [changingAnswer, setChangingAnswer] = useState<{
    readonly threadKey: string;
    readonly requestId: string;
  } | null>(null);
  // It belongs to the chat it was opened in: the next one must not get the answer.
  if (changingAnswer !== null && changingAnswer.threadKey !== routeThreadKey)
    setChangingAnswer(null);
  const changingAnswerTarget =
    changingAnswer !== null && changingAnswer.threadKey === routeThreadKey
      ? answerToChange(serverVisibleTurnItems, changingAnswer.requestId)
      : null;
  const changeAnswerStable = useStableCallback((requestId: string) => {
    if (answerToChange(serverVisibleTurnItems, requestId) !== null)
      setChangingAnswer({ threadKey: routeThreadKey, requestId });
  });
  // The provider runs a native subagent, so its parent passes a message on,
  // steering in when it's working, as a typed message would.
  const sendThroughParent = async (text: string, sendTypedOnce: typeof sendOnce) => {
    if (parentSubagentThreadRef === null) return false;
    const { environmentId, threadId } = parentSubagentThreadRef;
    const result = await sendTypedOnce([environmentId, activeThreadId, text], (id) => {
      const { commandId, messageId } = sentMessageIds(id);
      return startThreadTurn({
        environmentId,
        input: {
          commandId,
          threadId,
          message: {
            messageId,
            role: "user",
            text: providerSubagentRelayText(activeThread?.title ?? "", text),
            attachments: [],
          },
          runtimeMode,
          interactionMode,
          dispatchMode: "auto",
        },
      });
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: "Couldn't send to the subagent",
        description: error instanceof Error ? error.message : "The parent chat didn't take it.",
      });
      return false;
    }
    if (activeThreadId !== null) rememberRelayedSubagentMessage(activeThreadId, text);
    toastManager.add({
      type: "success",
      title: "Sent to the parent chat",
      description: "It passes your message on to the subagent.",
    });
    return true;
  };
  const sendThroughParentStable = useStableCallback(sendThroughParent);
  const relayedSubagentMessages = useRelayedSubagentMessages(
    isProviderSubagent ? activeThreadId : null,
  );
  const editQueuedRunCommand = useAtomCommand(threadEnvironment.editQueuedRun, {
    reportFailure: false,
  });
  const [restoringRecoveredEdit, setRestoringRecoveredEdit] = useState<string | null>(null);
  const queuedRunsControlRef = useRef<QueuedRunsControlHandle>(null);
  const queuedEditSaveInFlightRef = useRef(false);
  const [savingQueuedEdit, setIsSavingQueuedEdit] = useState(false);
  // Another chat shown meanwhile is free to type in.
  const isSavingQueuedEdit = savingQueuedEdit && editingQueuedRun !== null;
  const queuedEditImageResources = useMemo(
    () =>
      (editingQueuedRun?.existingAttachments ?? [])
        .filter((attachment) => attachment.type === "image")
        .map((attachment) => ({ _tag: "attachment" as const, attachmentId: attachment.id })),
    [editingQueuedRun],
  );
  const queuedEditImageUrls = useAssetUrls(environmentId, queuedEditImageResources);
  const composerQueuedEdit = useMemo(() => {
    if (editingQueuedRun === null) return null;
    const urlByAttachmentId = new Map(
      queuedEditImageResources.map((resource, index) => [
        resource.attachmentId,
        queuedEditImageUrls[index] ?? null,
      ]),
    );
    return {
      attachments: editingQueuedRun.existingAttachments.map((attachment) => ({
        attachment,
        url: urlByAttachmentId.get(attachment.id) ?? null,
      })),
      contextRecords: queuedEditContextRecords({
        entry: editingQueuedRun,
        environmentId,
        urlByAttachmentId,
      }),
    };
  }, [editingQueuedRun, environmentId, queuedEditImageResources, queuedEditImageUrls]);
  /** Shows what another device saved since, unless this edit has changes of its own. */
  const followNewerQueuedMessage = (
    entry: RecoveredQueuedEdit,
    message: Parameters<typeof queuedEditFromNewerMessage>[2],
  ) => {
    if (pendingDraftWork.has(composerTargetKey(entry.draftId))) return null;
    const newer = queuedEditFromNewerMessage(
      entry,
      useComposerDraftStore.getState().getComposerDraft(entry.draftId),
      message,
    );
    if (newer === null) return null;
    useRecoveredQueuedEdits.getState().put(newer);
    setComposerDraftPrompt(newer.draftId, newer.originalText);
    return newer.originalText;
  };
  const followNewerQueuedMessageStable = useStableCallback(followNewerQueuedMessage);
  const beginEditingQueuedRun = (request: EditQueuedRunRequest) => {
    if (!activeThread || editingQueuedRun !== null || restoringRecoveredEdit !== null) return;
    if (pendingUserInputs.length > 0) {
      toastManager.add({ type: "info", title: "Answer the question before editing." });
      return;
    }
    const target = queuedEditDraftTargetFor(request.runId);
    const saved = useRecoveredQueuedEdits.getState().entries[target];
    const message = serverProjection?.messages.find((entry) => entry.id === request.messageId);
    if (saved) {
      if (message) followNewerQueuedMessage(saved, message);
    } else {
      const entry: RecoveredQueuedEdit = {
        draftId: target,
        threadKey: routeThreadKey,
        threadId: activeThread.id,
        runId: request.runId,
        messageId: request.messageId,
        originalText: request.text,
        existingAttachments: request.attachments,
        originalAttachmentIds: request.attachments.map((attachment) => attachment.id),
        context: message?.context,
      };
      try {
        useRecoveredQueuedEdits.getState().put(entry);
      } catch {
        try {
          useRecoveredQueuedEdits.getState().remove(target);
        } catch {
          /* Storage is unavailable. */
        }
        toastManager.add({
          type: "error",
          title: "Could not save an edit backup",
          description: "Free browser storage and try again.",
        });
        return;
      }
      if (!composerDraftHasUserContent(useComposerDraftStore.getState().getComposerDraft(target))) {
        setComposerDraftPrompt(target, request.text);
      }
    }
    setOpenQueuedEditId(target);
    scheduleComposerFocus();
  };
  const beginEditingQueuedRunStable = useStableCallback(beginEditingQueuedRun);
  const cancelEditingQueuedRun = () => {
    if (editingQueuedRun === null) return;
    const target = editingQueuedRun.draftId;
    if (pendingDraftWork.has(composerTargetKey(target))) {
      toastManager.add({ type: "info", title: "Wait for attachments to finish preparing." });
      return;
    }
    // A save in flight still sends these uploads.
    if (queuedEditSaveInFlightRef.current) clearComposerDraftContent(target);
    else discardQueuedEditDraft(target);
    // A refused save's notice is about the edit being thrown away.
    setThreadError(editingQueuedRun.threadId, null);
    useRecoveredQueuedEdits.getState().remove(target);
    setOpenQueuedEditId(null);
    scheduleComposerFocus();
  };
  const cancelEditingQueuedRunStable = useStableCallback(cancelEditingQueuedRun);
  const removeEditingQueuedAttachment = (attachmentId: string) => {
    if (editingQueuedRun === null) return;
    const target = editingQueuedRun.draftId;
    const saved = useRecoveredQueuedEdits.getState().entries[target];
    const remaining = editingQueuedRun.existingAttachments.filter(
      (attachment) => attachment.id !== attachmentId,
    );
    if (saved) useRecoveredQueuedEdits.getState().put({ ...saved, existingAttachments: remaining });
    setComposerDraftPrompt(
      target,
      promptWithoutQueuedAttachment(
        useComposerDraftStore.getState().getComposerDraft(target)?.prompt ?? "",
        editingQueuedRun.context,
        attachmentId,
      ),
    );
  };
  const removeEditingQueuedAttachmentStable = useStableCallback(removeEditingQueuedAttachment);
  // The saved per-run draft remains available even if another client advances the queue.
  useEffect(() => {
    if (
      openQueuedEdit !== null &&
      (editingQueuedRun === null || activeThread?.id !== openQueuedEdit.threadId)
    ) {
      void persistQueuedEditImages(openQueuedEdit.draftId);
      setOpenQueuedEditId(null);
      return;
    }
    if (editingQueuedRun === null) return;
    if (serverProjection === null) return;
    const run = serverProjection.runs.find((candidate) => candidate.id === editingQueuedRun.runId);
    const message = serverProjection.messages.find(
      (candidate) => candidate.id === editingQueuedRun.messageId,
    );
    if (run !== undefined && run.status === "queued") {
      if (!message) return;
      return pendingDraftWork.whenIdle(composerTargetKey(editingQueuedRun.draftId), () => {
        if (
          useRecoveredQueuedEdits.getState().entries[editingQueuedRun.draftId] !== editingQueuedRun
        )
          return;
        const nextPrompt = followNewerQueuedMessageStable(editingQueuedRun, message);
        if (nextPrompt === null) return;
        // What is typed next goes behind the new words, not where the old ones ended.
        composerRef.current?.resetCursorState({
          prompt: nextPrompt,
          cursor: nextPrompt.length,
        });
      });
    }
    const nothingToKeep =
      !pendingDraftWork.has(composerTargetKey(editingQueuedRun.draftId)) &&
      isUnchangedQueuedEdit(
        editingQueuedRun,
        useComposerDraftStore.getState().getComposerDraft(editingQueuedRun.draftId),
        message?.attachments,
      );
    if (nothingToKeep) {
      discardQueuedEditDraft(editingQueuedRun.draftId);
      useRecoveredQueuedEdits.getState().remove(editingQueuedRun.draftId);
    } else {
      void persistQueuedEditImages(editingQueuedRun.draftId);
    }
    toastManager.add(
      stackedThreadToast({
        type: "info",
        title: "Queued message is no longer queued",
        ...(nothingToKeep ? {} : { description: "Your edit is kept above the message box." }),
      }),
    );
    setOpenQueuedEditId(null);
  }, [
    activeThread?.id,
    editingQueuedRun,
    followNewerQueuedMessageStable,
    openQueuedEdit,
    serverProjection,
  ]);
  const restoreRecoveredQueuedEdit = async (entry: RecoveredQueuedEdit) => {
    if (restoringRecoveredEdit !== null || editingQueuedRun !== null) return;
    if (pendingDraftWork.has(composerTargetKey(entry.draftId))) {
      toastManager.add({
        type: "info",
        title: "Wait for the edit's attachments to finish preparing.",
      });
      return;
    }
    if (
      composerDraftHasUserContent(
        useComposerDraftStore.getState().getComposerDraft(baseComposerDraftTarget),
      )
    ) {
      toastManager.add({
        type: "info",
        title: "Clear or stash the current draft before restoring this edit.",
      });
      return;
    }
    setRestoringRecoveredEdit(entry.draftId);
    try {
      const connection = readPreparedConnection(environmentId);
      if (!connection && entry.existingAttachments.length > 0)
        throw new Error("Reconnect to restore this edit's attachments.");
      const files =
        entry.existingAttachments.length === 0
          ? []
          : await prepareRevertedMessageAttachments({
              message: { attachments: entry.existingAttachments },
              environmentId,
              httpBaseUrl: connection!.httpBaseUrl,
              createAssetUrl: createAttachmentAssetUrl,
            });
      if (useRecoveredQueuedEdits.getState().entries[entry.draftId] !== entry)
        throw new Error("The saved edit changed. Try restoring again.");
      restoreQueuedEdit({ entry, destination: baseComposerDraftTarget, files });
      if (currentRouteThreadKeyRef.current === routeThreadKey) scheduleComposerFocus();
      toastManager.add({
        type: "info",
        title: "Edit restored",
        description: "The saved copy remains until you discard it.",
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: "Could not restore the edit",
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setRestoringRecoveredEdit(null);
    }
  };
  const discardRecoveredQueuedEdit = (entry: RecoveredQueuedEdit) => {
    if (pendingDraftWork.has(composerTargetKey(entry.draftId))) {
      toastManager.add({ type: "info", title: "Wait for attachments to finish preparing." });
      return;
    }
    if (!window.confirm("Discard this saved edit?")) return;
    discardQueuedEditDraft(entry.draftId);
    useRecoveredQueuedEdits.getState().remove(entry.draftId);
  };
  const restoreRecoveredQueuedEditStable = useStableCallback(restoreRecoveredQueuedEdit);
  const discardRecoveredQueuedEditStable = useStableCallback(discardRecoveredQueuedEdit);
  const addTerminalContextToDraft = (selection: TerminalChatInput) => {
    if (selection instanceof File) composerRef.current?.addDroppedFiles([selection]);
    else composerRef.current?.addTerminalContext(selection);
  };
  const addTerminalContextToDraftStable = useStableCallback(addTerminalContextToDraft);
  const setTerminalOpen = (open: boolean) => {
    if (!activeThreadRef) return;
    storeSetTerminalOpen(activeThreadRef, open);
  };
  const setTerminalOpenStable = useStableCallback(setTerminalOpen);
  const closePreviewPanel = () => {
    if (activeThreadRef) {
      // Closing the panel on a live browser or device floats it instead of dropping it.
      if (activeRightPanelSurface?.kind === "preview" && activeRightPanelSurface.resourceId) {
        usePreviewMiniPlayerStore
          .getState()
          .open(activeThreadRef, browserMiniPlayerSource(activeRightPanelSurface.resourceId));
      } else if (activeRightPanelSurface?.kind === "device" && activeRightPanelSurface.target) {
        usePreviewMiniPlayerStore
          .getState()
          .open(activeThreadRef, { kind: "device", ...activeRightPanelSurface.target });
      }
      useRightPanelStore.getState().setMaximized(activeThreadRef, false);
      useRightPanelStore.getState().close(activeThreadRef);
    }
  };
  // Never direct keystrokes to a shell behind a sheet or a maximized tab.
  const uncoverTerminalDrawer = () => {
    if (!activeThreadRef || !drawerCovered) return;
    if (rightPanelMaximized) useRightPanelStore.getState().setMaximized(activeThreadRef, false);
    else closePreviewPanel();
  };
  const toggleTerminalVisibility = () => {
    if (!activeThreadRef) return;
    const nextOpen = !drawerVisible;
    if (
      nextOpen &&
      !readEnvironmentScope(environmentId, AuthTerminalReadScope) &&
      !hasTerminalWriteAccess()
    )
      return;
    if (drawerCovered) {
      uncoverTerminalDrawer();
      if (terminalUiState.terminalOpen) {
        setTerminalFocusRequestId((value) => value + 1);
        return;
      }
    }
    if (nextOpen && hasTerminalWriteAccess() && terminalUiState.terminalIds.length === 0) {
      // Server-created setup terminals exist before this client's drawer mounts.
      // Reuse them before allocating a shell from the still-empty UI state.
      const existingTerminalId =
        runningTerminalIds.find((id) => !panelTerminalIds.has(id)) ??
        activeServerOrderedTerminalIds.find((id) => !panelTerminalIds.has(id));
      if (existingTerminalId !== undefined) {
        storeEnsureTerminal(activeThreadRef, existingTerminalId, { open: true, active: true });
        return;
      }
      if (!activeThreadId || !activeProject) {
        return;
      }
      const cwdForOpen = gitCwd ?? activeProject.workspaceRoot;
      if (!cwdForOpen) {
        return;
      }
      const terminalId = allocateTerminalId();
      storeEnsureTerminal(activeThreadRef, terminalId, { open: true });
      void openTerminal({
        environmentId,
        input: {
          threadId: activeThreadId,
          terminalId,
          cwd: cwdForOpen,
          ...(activeThreadWorktreePath != null ? { worktreePath: activeThreadWorktreePath } : {}),
          env: projectScriptRuntimeEnv({
            project: { cwd: activeProject.workspaceRoot },
            worktreePath: activeThreadWorktreePath,
          }),
        },
      });
      return;
    }
    setTerminalOpen(nextOpen);
  };
  const toggleTerminalVisibilityStable = useStableCallback(toggleTerminalVisibility);
  const splitTerminal = (direction: "horizontal" | "vertical" = "horizontal") => {
    if (
      !hasTerminalWriteAccess() ||
      !activeThreadRef ||
      hasReachedSplitLimit ||
      !activeThreadId ||
      !activeProject
    ) {
      return;
    }
    const cwdForOpen = gitCwd ?? activeProject.workspaceRoot;
    if (!cwdForOpen) {
      return;
    }
    const terminalId = allocateTerminalId();
    uncoverTerminalDrawer();
    if (direction === "vertical") {
      storeSplitTerminalVertical(activeThreadRef, terminalId);
    } else {
      storeSplitTerminal(activeThreadRef, terminalId);
    }
    setTerminalFocusRequestId((value) => value + 1);
    void openTerminal({
      environmentId,
      input: {
        threadId: activeThreadId,
        terminalId,
        cwd: cwdForOpen,
        ...(activeThreadWorktreePath != null ? { worktreePath: activeThreadWorktreePath } : {}),
        env: projectScriptRuntimeEnv({
          project: { cwd: activeProject.workspaceRoot },
          worktreePath: activeThreadWorktreePath,
        }),
      },
    });
  };
  const splitTerminalStable = useStableCallback(splitTerminal);
  const createNewTerminal = () => {
    if (!hasTerminalWriteAccess() || !activeThreadRef || !activeThreadId || !activeProject) {
      return;
    }
    const cwdForOpen = gitCwd ?? activeProject.workspaceRoot;
    if (!cwdForOpen) {
      return;
    }
    const terminalId = allocateTerminalId();
    uncoverTerminalDrawer();
    storeNewTerminal(activeThreadRef, terminalId);
    setTerminalFocusRequestId((value) => value + 1);
    void openTerminal({
      environmentId,
      input: {
        threadId: activeThreadId,
        terminalId,
        cwd: cwdForOpen,
        ...(activeThreadWorktreePath != null ? { worktreePath: activeThreadWorktreePath } : {}),
        env: projectScriptRuntimeEnv({
          project: { cwd: activeProject.workspaceRoot },
          worktreePath: activeThreadWorktreePath,
        }),
      },
    });
  };
  const createNewTerminalStable = useStableCallback(createNewTerminal);
  const closeTerminal = (terminalId: string) => {
    if (!hasTerminalWriteAccess() || !activeThreadId || !activeThreadRef) return;
    if (!closeSession(activeThreadRef, terminalId)) return;
    setTerminalFocusRequestId((value) => value + 1);
  };
  const runProjectScript = async (
    script: ProjectScript,
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      worktreePath?: string | null;
      preferNewTerminal?: boolean;
      rememberAsLastInvoked?: boolean;
    },
  ) => {
    if (!hasTerminalWriteAccess() || !activeThreadId || !activeProject || !activeThread) return;
    if (options?.rememberAsLastInvoked !== false) {
      setLastInvokedScriptByProjectId((current) => {
        if (current[activeProject.id] === script.id) return current;
        return { ...current, [activeProject.id]: script.id };
      });
    }
    const targetCwd = options?.cwd ?? gitCwd ?? activeProject.workspaceRoot;
    // The drawer opens for it, so a terminal of the right panel is never the one it runs in.
    const baseTerminalId =
      terminalUiState.activeTerminalId ||
      [...activeKnownTerminalIds, DEFAULT_THREAD_TERMINAL_ID].find(
        (id) => !panelTerminalIds.has(id),
      );
    const wantsNewTerminal =
      Boolean(options?.preferNewTerminal) ||
      baseTerminalId === undefined ||
      runningTerminalIds.includes(baseTerminalId);
    const shouldCreateNewTerminal =
      wantsNewTerminal ||
      !canReuseTerminal ||
      !readEnvironmentScope(environmentId, AuthTerminalReadScope);
    const targetWorktreePath = options?.worktreePath ?? activeThread.worktreePath ?? null;

    setTerminalUiLaunchContext({
      threadId: activeThreadId,
      cwd: targetCwd,
      worktreePath: targetWorktreePath,
    });
    if (!activeThreadRef) {
      return;
    }
    setTerminalFocusRequestId((value) => value + 1);

    const runtimeEnv = projectScriptRuntimeEnv({
      project: {
        cwd: activeProject.workspaceRoot,
      },
      worktreePath: targetWorktreePath,
      ...(options?.env ? { extraEnv: options.env } : {}),
    });
    const targetTerminalId = shouldCreateNewTerminal ? allocateTerminalId() : baseTerminalId;
    const openTerminalInput: TerminalOpenInput = shouldCreateNewTerminal
      ? {
          threadId: activeThreadId,
          terminalId: targetTerminalId,
          cwd: targetCwd,
          ...(targetWorktreePath !== null ? { worktreePath: targetWorktreePath } : {}),
          env: runtimeEnv,
          cols: SCRIPT_TERMINAL_COLS,
          rows: SCRIPT_TERMINAL_ROWS,
        }
      : {
          threadId: activeThreadId,
          terminalId: targetTerminalId,
          cwd: targetCwd,
          ...(targetWorktreePath !== null ? { worktreePath: targetWorktreePath } : {}),
          env: runtimeEnv,
        };

    uncoverTerminalDrawer();
    if (shouldCreateNewTerminal) {
      storeNewTerminal(activeThreadRef, targetTerminalId);
    } else {
      storeEnsureTerminal(activeThreadRef, targetTerminalId, { open: true, active: true });
    }

    const openResult = await openTerminal({ environmentId, input: openTerminalInput });
    if (openResult._tag === "Failure") {
      if (!isAtomCommandInterrupted(openResult)) {
        const error = squashAtomCommandFailure(openResult);
        setThreadError(
          activeThreadId,
          error instanceof Error ? error.message : `Could not run script "${script.name}".`,
        );
      }
      return;
    }

    if (!hasTerminalWriteAccess()) return;
    const writeResult = await writeTerminal({
      environmentId,
      input: {
        threadId: activeThreadId,
        terminalId: targetTerminalId,
        expectedShellId: openResult.value.shellId,
        data: `${script.command}\r`,
      },
    });
    if (writeResult._tag === "Failure") {
      if (!isAtomCommandInterrupted(writeResult)) {
        const error = squashAtomCommandFailure(writeResult);
        setThreadError(
          activeThreadId,
          error instanceof Error ? error.message : `Could not run script "${script.name}".`,
        );
      }
      return;
    }
    if (script.autoOpenPreview && script.previewUrl && isPreviewSupportedInRuntime()) {
      const previewResult = await openUrlInPreview({
        threadRef: activeThreadRef,
        url: resolveDiscoveredServerUrl(activeThreadRef.environmentId, script.previewUrl),
        openPreview,
      });
      if (previewResult._tag === "Failure" && !isAtomCommandInterrupted(previewResult)) {
        const error = squashAtomCommandFailure(previewResult);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not open preview",
            description: error instanceof Error ? error.message : "An unexpected error occurred.",
          }),
        );
      }
    }
  };
  const runProjectScriptStable = useStableCallback(runProjectScript);

  const runProjectScriptRef = useRef(runProjectScriptStable);
  useLayoutEffect(() => {
    runProjectScriptRef.current = runProjectScriptStable;
  }, [runProjectScriptStable]);
  const runShellCommand = (command: string) => {
    void runProjectScriptRef.current(
      {
        id: "chat-code-block",
        name: "Chat code block",
        command,
        icon: "play",
        runOnWorktreeCreate: false,
      },
      { rememberAsLastInvoked: false },
    );
  };
  const runShellCommandStable = useStableCallback(runShellCommand);

  const supportsProjectSettingsOverrides =
    environmentById.get(environmentId)?.serverConfig?.environment.capabilities
      .projectSettingsOverrides === true;
  const persistProjectScripts = async (input: {
    projectId: ProjectId;
    projectCwd: string;
    previousScripts: ReadonlyArray<ProjectScript>;
    nextScripts: ReadonlyArray<ProjectScript>;
    keybinding: NewProjectScriptInput["keybinding"];
    keybindingCommand: KeybindingCommand | null;
  }): Promise<AtomCommandResult<void, unknown>> => {
    const previousKeybinding = keybindingValueForCommand(
      appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.keybindings ?? [],
      input.keybindingCommand,
    );
    const isDeletingScript = !input.nextScripts.some(
      (script) => commandForProjectScript(script.id) === input.keybindingCommand,
    );
    const changesKeybinding =
      input.keybinding !== undefined &&
      (input.keybinding?.trim() || null) !== previousKeybinding &&
      (!isDeletingScript || readEnvironmentScope(environmentId, AuthSettingsWriteScope));
    if (changesKeybinding && !readEnvironmentScope(environmentId, AuthSettingsWriteScope)) {
      return AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            requiredScope: AuthSettingsWriteScope,
            message: "This connection cannot change keyboard shortcuts.",
          }),
        ),
      );
    }
    const keybindingRule = changesKeybinding
      ? decodeProjectScriptKeybindingRule({
          keybinding: input.keybinding,
          command: input.keybindingCommand,
        })
      : null;
    const updateResult = mapAtomCommandResult(
      await updateProjectScriptSettings({
        environmentId,
        input: {
          // The canonical key on servers that understand it; the legacy
          // per-project map is still translated on older ones.
          patch: supportsProjectSettingsOverrides
            ? {
                projectSettingsOverrideKeys: ["defaultProjectScripts"],
                projectSettingsOverrides: {
                  [input.projectId]: {
                    ...settings.projectSettingsOverrides[input.projectId],
                    defaultProjectScripts: input.nextScripts,
                  },
                },
              }
            : {
                projectScriptOverrides: {
                  [input.projectId]: input.nextScripts,
                },
              },
        },
      }),
      () => undefined,
    );
    if (updateResult._tag === "Failure") {
      return updateResult;
    }

    if (!changesKeybinding) return updateResult;
    if (!readEnvironmentScope(environmentId, AuthSettingsWriteScope)) {
      return AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            requiredScope: AuthSettingsWriteScope,
            message: isDeletingScript
              ? "The script was deleted, but its keyboard shortcut could not be removed because permission changed."
              : "The script was saved, but this connection can no longer change keyboard shortcuts.",
          }),
        ),
      );
    }

    const scriptId = input.keybindingCommand
      ? projectScriptIdFromCommand(input.keybindingCommand)
      : null;
    if (!keybindingRule && !input.previousScripts.some((script) => script.id === scriptId)) {
      return updateResult;
    }
    const retainedElsewhere =
      !input.nextScripts.some((script) => script.id === scriptId) &&
      (settings.defaultProjectScripts.some((script) => script.id === scriptId) ||
        Object.entries(settings.projectSettingsOverrides).some(
          ([projectId, entry]) =>
            projectId !== input.projectId &&
            entry.defaultProjectScripts?.some((script) => script.id === scriptId),
        ) ||
        allProjects.some(
          (other) =>
            other.environmentId === environmentId &&
            other.id !== input.projectId &&
            resolveProjectScripts(settings, other).some((script) => script.id === scriptId),
        ));
    if (!keybindingRule && retainedElsewhere) return updateResult;

    const previousRules = (
      environmentById.get(environmentId)?.serverConfig?.keybindings ?? []
    ).flatMap((binding) => {
      if (binding.command !== input.keybindingCommand || binding.whenAst) return [];
      const previous = decodeProjectScriptKeybindingRule({
        keybinding: keybindingValueForCommand([binding], input.keybindingCommand),
        command: input.keybindingCommand,
      });
      return previous ? [previous] : [];
    });
    const previous = previousRules.at(-1);
    for (const rule of keybindingRule ? previousRules.slice(0, -1) : previousRules) {
      const result = await removeKeybinding({ environmentId, input: rule });
      if (result._tag === "Failure") return mapAtomCommandResult(result, () => undefined);
    }
    return keybindingRule
      ? mapAtomCommandResult(
          await upsertKeybinding({
            environmentId,
            input:
              previous && previous.key !== keybindingRule.key
                ? { ...keybindingRule, replace: previous }
                : keybindingRule,
          }),
          () => undefined,
        )
      : updateResult;
  };
  const saveProjectScript = async (
    input: NewProjectScriptInput,
  ): Promise<AtomCommandResult<void, unknown>> => {
    if (!activeProject) {
      return AsyncResult.success(undefined);
    }
    const nextId = nextProjectScriptId(
      input.name,
      activeProjectScripts.map((script) => script.id),
    );
    const nextScript = buildProjectScript(nextId, input);
    const nextScripts = [
      ...activeProjectScripts.map((script) => releaseClaimedRoles(script, input)),
      nextScript,
    ];

    return persistProjectScripts({
      projectId: activeProject.id,
      projectCwd: activeProject.workspaceRoot,
      previousScripts: activeProjectScripts,
      nextScripts,
      keybinding: input.keybinding,
      keybindingCommand: commandForProjectScript(nextId),
    });
  };
  const saveProjectScriptStable = useStableCallback(saveProjectScript);
  const updateProjectScript = async (
    scriptId: string,
    input: NewProjectScriptInput,
  ): Promise<AtomCommandResult<void, unknown>> => {
    if (!activeProject) {
      return AsyncResult.success(undefined);
    }
    const existingScript = activeProjectScripts.find((script) => script.id === scriptId);
    if (!existingScript) {
      return AsyncResult.failure(Cause.fail(new Error("Script not found.")));
    }

    const updatedScript = buildProjectScript(existingScript.id, input);
    const nextScripts = activeProjectScripts.map((script) =>
      script.id === scriptId ? updatedScript : releaseClaimedRoles(script, input),
    );

    return persistProjectScripts({
      projectId: activeProject.id,
      projectCwd: activeProject.workspaceRoot,
      previousScripts: activeProjectScripts,
      nextScripts,
      keybinding: input.keybinding,
      keybindingCommand: commandForProjectScript(scriptId),
    });
  };
  const updateProjectScriptStable = useStableCallback(updateProjectScript);
  const deleteProjectScript = async (
    scriptId: string,
  ): Promise<AtomCommandResult<void, unknown>> => {
    if (!activeProject) {
      return AsyncResult.success(undefined);
    }
    const nextScripts = activeProjectScripts.filter((script) => script.id !== scriptId);

    const deletedName = activeProjectScripts.find((s) => s.id === scriptId)?.name;

    const result = await persistProjectScripts({
      projectId: activeProject.id,
      projectCwd: activeProject.workspaceRoot,
      previousScripts: activeProjectScripts,
      nextScripts,
      keybinding: null,
      keybindingCommand: commandForProjectScript(scriptId),
    });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: `Deleted action "${deletedName ?? "Unknown"}"`,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not delete action",
          description: error instanceof Error ? error.message : "An unexpected error occurred.",
        }),
      );
    }
    return result;
  };
  const deleteProjectScriptStable = useStableCallback(deleteProjectScript);

  const handleRuntimeModeChange = (mode: RuntimeMode) => {
    if (mode === runtimeMode) return;
    if (!isServerThread) setComposerDraftRuntimeMode(composerDraftTarget, mode);
    if (isLocalDraftThread) {
      setDraftThreadContext(composerDraftTarget, { runtimeMode: mode });
    }
    scheduleComposerFocus();
    void pickChatRuntimeMode({
      environmentId,
      projectId: activeThread?.projectId ?? null,
      threadId: isServerThread ? threadId : null,
      mode,
    });
  };
  const handleRuntimeModeChangeStable = useStableCallback(handleRuntimeModeChange);

  const handleInteractionModeChange = (mode: ProviderInteractionMode) => {
    if (mode === "plan" && !interactionModeEnabled) return;
    if (mode === interactionMode) return;
    if (isServerThread) {
      void pickThreadInteractionMode({
        environmentId,
        input: { threadId, interactionMode: mode },
      }).then((result) =>
        toastCommandFailure(
          result,
          mode === "plan" ? "Could not turn on plan mode" : "Could not turn off plan mode",
        ),
      );
    } else {
      setComposerDraftInteractionMode(composerDraftTarget, mode);
    }
    if (isLocalDraftThread) {
      setDraftThreadContext(composerDraftTarget, { interactionMode: mode });
    }
    scheduleComposerFocus();
  };
  const handleInteractionModeChangeStable = useStableCallback(handleInteractionModeChange);
  const toggleInteractionMode = () => {
    if (!interactionModeEnabled) return;
    handleInteractionModeChange(interactionMode === "plan" ? "default" : "plan");
  };
  const toggleInteractionModeStable = useStableCallback(toggleInteractionMode);
  const openProviderSetup = (instanceId: ProviderInstanceId) => {
    // Codex and Claude are installed and signed in from the welcome steps; their settings page
    // has no button for it.
    if (agentToSetUpInWelcome(providerStatuses, instanceId)) {
      void navigate({ to: "/welcome", hash: `agents:${environmentId}` });
      return;
    }
    void navigate({
      to: "/settings/providers",
      search: { environmentId, instanceId },
    });
  };
  const openProviderSetupStable = useStableCallback(openProviderSetup);
  const canOperatePreview = useEnvironmentScope(
    activeThreadRef?.environmentId ?? null,
    AuthPreviewOperateScope,
  );
  const createBrowserSurface = (profileId?: string) => {
    if (!activeThreadRef || !canOperatePreview) return;
    void addBrowserSurface({
      threadRef: activeThreadRef,
      openPreview,
      ...(profileId === undefined ? {} : { profileId }),
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      // Every refusal needs a visible answer: a non-owner connection, a host
      // whose browser cannot start, or unreadable settings all end here.
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not open browser",
          description: error instanceof Error ? error.message : "The browser could not be opened.",
        }),
      );
    });
  };
  const createBrowserSurfaceStable = useStableCallback(createBrowserSurface);
  const addDiffSurface = () => {
    if (!activeThreadRef || !isServerThread || !isGitRepo) return;
    useRightPanelStore.getState().open(activeThreadRef, "diff");
    onDiffPanelOpen?.();
  };
  const addDiffSurfaceStable = useStableCallback(addDiffSurface);
  const openChangesFromThreadPanel = () => {
    if (!activeThreadRef || !isServerThread || !isGitRepo) return;
    useDiffPanelStore.getState().selectGitScope(activeThreadRef, "branch");
    addDiffSurface();
  };
  const openChangesFromThreadPanelStable = useStableCallback(openChangesFromThreadPanel);
  const addFilesSurface = () => {
    if (!activeThreadRef || !activeProject) return;
    useRightPanelStore.getState().open(activeThreadRef, "files");
  };
  const addFilesSurfaceStable = useStableCallback(addFilesSurface);
  const supportsThreadPullRequests =
    serverConfig?.environment.capabilities.threadPullRequests === true;
  const visiblePullRequests = visibleThreadPullRequests(
    (activeThreadShell ?? activeThread)?.pullRequests ?? [],
  );
  const visiblePullRequestCount = visiblePullRequests.length;
  const pullRequestsSurfaceAvailable =
    isServerThread && supportsThreadPullRequests && visiblePullRequestCount > 0;
  const addPullRequestsSurface = () => {
    if (!activeThreadRef || !pullRequestsSurfaceAvailable) return;
    useRightPanelStore.getState().open(activeThreadRef, "pull-requests");
  };
  const addPullRequestsSurfaceStable = useStableCallback(addPullRequestsSurface);
  const [deviceSetupThread, setDeviceSetupThread] = useState<ScopedThreadRef | null>(null);
  const deviceSetupOpen =
    deviceSetupThread !== null &&
    deviceSetupThread.environmentId === activeThreadRef?.environmentId &&
    deviceSetupThread.threadId === activeThreadRef?.threadId;
  const shouldWatchDeviceState =
    deviceSetupOpen ||
    activePreviewMiniPlayer?.source.kind === "device" ||
    // A device opened by hand or from another window must still reach this chat,
    // so agent device access is not required.
    serverConfig?.settings.enableDeviceSupport === true;
  const { state: deviceState, loaded: deviceStateLoaded } = useDeviceState(
    shouldWatchDeviceState ? (activeThreadRef?.environmentId ?? null) : null,
  );
  const addDeviceSurface = () => {
    if (!activeThreadRef) return;
    const loadedDeviceState = readLoadedDeviceState(activeThreadRef.environmentId);
    const needsSetup =
      loadedDeviceState !== null
        ? !loadedDeviceState.onboardingCompleted || loadedDeviceState.hostStatus === "disabled"
        : !serverConfig?.settings.enableDeviceSupport ||
          !serverConfig?.settings.deviceOnboardingCompleted;
    if (needsSetup) {
      setDeviceSetupThread(activeThreadRef);
      return;
    }
    useRightPanelStore.getState().open(activeThreadRef, "device");
  };
  const addDeviceSurfaceStable = useStableCallback(addDeviceSurface);
  // A device the agent opens floats over chat like an agent-driven browser,
  // or becomes a panel tab when floating previews are off. Sessions opened by
  // another client arrive the same way; sheet layouts get neither. The first
  // snapshot is a baseline: persisted tabs restore themselves, and existing
  // sessions must not resurrect closed tabs. A session whose device summary
  // has not arrived yet stays out of the baseline so a later snapshot opens it.
  const autoShowFloatingPreview = useClientSettings(selectAutoShowFloatingPreview);
  const previousDeviceSessions = useRef(new Map<string, Set<string>>());
  useEffect(() => {
    if (!activeThreadRef || !deviceStateLoaded) return;
    const threadKey = `${activeThreadRef.environmentId}:${activeThreadRef.threadId}`;
    const sessions = deviceState.sessions.filter(
      (session) => session.threadId === activeThreadRef.threadId,
    );
    const key = (session: (typeof sessions)[number]) => `${session.hostId}:${session.deviceId}`;
    const deviceFor = (session: (typeof sessions)[number]) =>
      deviceState.devices.find(
        (entry) => entry.hostId === session.hostId && entry.id === session.deviceId,
      );
    const previous = previousDeviceSessions.current.get(threadKey);
    previousDeviceSessions.current.set(
      threadKey,
      new Set(sessions.filter((session) => deviceFor(session) !== undefined).map(key)),
    );
    if (!previous || shouldUsePlanSidebarSheet) return;
    for (const session of sessions) {
      if (previous.has(key(session))) continue;
      const device = deviceFor(session);
      if (!device) continue;
      const target = {
        hostId: session.hostId,
        deviceId: session.deviceId,
        platform: device.platform,
        name: device.name,
      };
      if (autoShowFloatingPreview) {
        usePreviewMiniPlayerStore.getState().open(activeThreadRef, { kind: "device", ...target });
        continue;
      }
      const existing = useRightPanelStore
        .getState()
        .byThreadKey[scopedThreadKey(activeThreadRef)]?.surfaces.some(
          (surface) =>
            surface.kind === "device" &&
            surface.target?.hostId === session.hostId &&
            surface.target.deviceId === session.deviceId,
        );
      if (existing) continue;
      useRightPanelStore.getState().openDevice(activeThreadRef, target, true);
    }
  }, [
    activeThreadRef,
    autoShowFloatingPreview,
    deviceStateLoaded,
    shouldUsePlanSidebarSheet,
    deviceState.sessions,
    deviceState.devices,
  ]);
  // Baseline loaded tabs so reloads never reopen previews the user dismissed.
  const previousServerPreviewTabs = useRef(new Map<string, Map<string, string | undefined>>());
  useEffect(() => {
    if (!activeThreadRef || !activeEnvironmentServerBrowser || !activePreviewState.listLoaded)
      return;
    const threadKey = scopedThreadKey(activeThreadRef);
    const serverSessions = Object.values(activePreviewState.sessions).filter(
      (session) => session.runtime === "server",
    );
    const previous = previousServerPreviewTabs.current.get(threadKey);
    previousServerPreviewTabs.current.set(
      threadKey,
      new Map(serverSessions.map((session) => [session.tabId, session.revealRequest?.id])),
    );
    if (!previous) return;
    for (const session of serverSessions) {
      const requested = session.revealRequest;
      const fresh = requested
        ? previous.get(session.tabId) !== requested.id
        : !previous.has(session.tabId);
      if (!fresh || session.reveal !== true) continue;
      if (!autoShowFloatingPreview && requested?.force !== true) continue;
      const surface = rightPanelState.surfaces.find(
        (surface) => surface.kind === "preview" && surface.resourceId === session.tabId,
      );
      if (surface && requested?.force === true) {
        useRightPanelStore.getState().revealSurface(activeThreadRef, surface.id);
      } else if (!surface) {
        usePreviewMiniPlayerStore
          .getState()
          .open(activeThreadRef, browserMiniPlayerSource(session.tabId));
      }
    }
  }, [
    activeEnvironmentServerBrowser,
    activePreviewState.listLoaded,
    activePreviewState.sessions,
    activeThreadRef,
    autoShowFloatingPreview,
    rightPanelState.surfaces,
  ]);
  // A floating device follows its session: once the agent or another client
  // closes the device there is nothing left to stream.
  useEffect(() => {
    if (!activeThreadRef || !deviceStateLoaded) return;
    const source = activePreviewMiniPlayer?.source;
    if (source?.kind !== "device") return;
    const sessionStillExists = deviceState.sessions.some(
      (session) =>
        session.threadId === activeThreadRef.threadId &&
        session.hostId === source.hostId &&
        session.deviceId === source.deviceId,
    );
    if (!sessionStillExists) usePreviewMiniPlayerStore.getState().close(activeThreadRef);
  }, [activePreviewMiniPlayer, activeThreadRef, deviceState.sessions, deviceStateLoaded]);
  const openFileSurface = (relativePath: string) => {
    if (!activeThreadRef || !activeProject) return;
    useRightPanelStore.getState().openFile(activeThreadRef, relativePath);
  };
  const openFileSurfaceStable = useStableCallback(openFileSurface);
  // The thread's own change request, placed against the project it belongs to. Without a
  // project there is nothing to resolve it against, so the caller falls back to the browser.
  const persistedLinkedThreadPullRequest = isServerThread
    ? (activeThreadShell?.linkedPullRequest ?? activeThread?.linkedPullRequest ?? null)
    : (activeThread?.linkedPullRequest ?? null);
  const activeProjectRepository = sourceControlRepositorySelector(
    activeProject?.repositoryIdentity,
  );
  const persistedLinkedThreadPullRequestStatus = useLinkedThreadPullRequest(
    activeThreadRef?.environmentId ?? null,
    persistedLinkedThreadPullRequest,
  );
  const replacementLinkedThreadPullRequest = useMemo(() => {
    const detected = gitStatusQuery.data?.pr;
    const threadBranch = activeThread?.branch;
    const projectId = activeProject?.id;
    if (
      persistedLinkedThreadPullRequest === null ||
      (persistedLinkedThreadPullRequestStatus?.pr.state !== "merged" &&
        persistedLinkedThreadPullRequestStatus?.pr.state !== "closed") ||
      gitStatusQuery.data?.refName !== threadBranch ||
      detected?.state !== "open" ||
      detected.headRef !== threadBranch ||
      projectId === undefined ||
      activeProjectRepository === null ||
      (persistedLinkedThreadPullRequest.projectId === projectId &&
        persistedLinkedThreadPullRequest.repository.toLowerCase() ===
          activeProjectRepository.toLowerCase() &&
        persistedLinkedThreadPullRequest.number === detected.number)
    ) {
      return null;
    }
    return {
      projectId,
      repository: activeProjectRepository,
      number: detected.number,
      url: detected.url,
    };
  }, [
    activeProject?.id,
    activeProjectRepository,
    activeThread?.branch,
    gitStatusQuery.data,
    persistedLinkedThreadPullRequest,
    persistedLinkedThreadPullRequestStatus?.pr.state,
  ]);
  const linkedThreadPullRequest =
    replacementLinkedThreadPullRequest ?? persistedLinkedThreadPullRequest;
  const linkedThreadPullRequestKey = linkedThreadPullRequest
    ? JSON.stringify([
        linkedThreadPullRequest.projectId,
        linkedThreadPullRequest.repository,
        linkedThreadPullRequest.number,
      ])
    : null;
  const threadPrRelinkKeysRef = useRef(new Map<string, string>());
  const threadPrRelinkWriteRef = useRef(Promise.resolve());
  useEffect(() => {
    if (!isServerThread || activeThreadKey === null || activeThreadRef === null) {
      return;
    }
    if (replacementLinkedThreadPullRequest === null) {
      threadPrRelinkKeysRef.current.delete(activeThreadKey);
      return;
    }
    const relinkKey = `${replacementLinkedThreadPullRequest.projectId}:${replacementLinkedThreadPullRequest.repository}#${replacementLinkedThreadPullRequest.number}`;
    if (threadPrRelinkKeysRef.current.get(activeThreadKey) === relinkKey) return;
    threadPrRelinkKeysRef.current.set(activeThreadKey, relinkKey);
    const openSurface = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      activeThreadRef,
    );
    if (
      openSurface?.kind === "pull-request" &&
      persistedLinkedThreadPullRequest !== null &&
      openSurface.projectId === persistedLinkedThreadPullRequest.projectId &&
      openSurface.repository.toLowerCase() ===
        persistedLinkedThreadPullRequest.repository.toLowerCase() &&
      openSurface.number === persistedLinkedThreadPullRequest.number
    ) {
      useRightPanelStore
        .getState()
        .openPullRequest(activeThreadRef, replacementLinkedThreadPullRequest);
    }

    threadPrRelinkWriteRef.current = threadPrRelinkWriteRef.current.then(async () => {
      if (threadPrRelinkKeysRef.current.get(activeThreadKey) !== relinkKey) return;
      const result = await updateThreadMetadata({
        environmentId: activeThreadRef.environmentId,
        input: {
          threadId: activeThreadRef.threadId,
          linkedPullRequest: replacementLinkedThreadPullRequest,
        },
      });
      if (threadPrRelinkKeysRef.current.get(activeThreadKey) !== relinkKey) return;
      if (result._tag !== "Failure") return;
      threadPrRelinkKeysRef.current.delete(activeThreadKey);
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not update the chat pull request",
          description: chatActionErrorMessage(squashAtomCommandFailure(result)),
        }),
      );
    });
  }, [
    activeThreadKey,
    activeThreadRef,
    isServerThread,
    persistedLinkedThreadPullRequest,
    replacementLinkedThreadPullRequest,
    updateThreadMetadata,
  ]);
  const hasLinkedPullRequestDetail = persistedLinkedThreadPullRequest !== null;
  const proactivePullRequestsKey = pullRequestsSurfaceAvailable
    ? JSON.stringify(
        visiblePullRequests.map((link) => [link.host, link.repository, link.number]).sort(),
      )
    : linkedThreadPullRequestKey;
  const activeRunningTurnId = activeRuntime?.activeRunId ?? null;
  const proactivePanelObservationRef = useRef<ReturnType<
    typeof observeProactivePanelUserChoice
  > | null>(null);
  const observedThreadPullRequestRef = useRef<{
    readonly threadKey: string;
    readonly reference: ThreadLinkedPullRequest | null;
  } | null>(null);

  useEffect(() => {
    if (!isServerThread || activeThreadKey === null || activeThreadRef === null) {
      proactivePanelObservationRef.current = null;
      observedThreadPullRequestRef.current = null;
      return;
    }
    const panels = useRightPanelStore.getState();
    const observation = observeProactivePanelUserChoice(proactivePanelObservationRef.current, {
      threadKey: activeThreadKey,
      runningTurnId: activeRunningTurnId,
      userActionRevision: panels.getUserActionRevision(activeThreadRef),
    });
    proactivePanelObservationRef.current = observation;
    const {
      runningTurnId: previousRunningTurnId,
      targetKey: previousTargetKey,
      userActionRevision,
    } = observation;
    const openSurface = selectActiveRightPanelSurface(panels.byThreadKey, activeThreadRef);
    const previousPullRequest = observedThreadPullRequestRef.current;
    observedThreadPullRequestRef.current = {
      threadKey: activeThreadKey,
      reference: linkedThreadPullRequest,
    };
    const followSelectedPullRequest =
      previousPullRequest?.threadKey === activeThreadKey &&
      shouldRetargetThreadPullRequestPanel(
        previousPullRequest.reference,
        linkedThreadPullRequest,
        openSurface,
      );
    // Following the selected linked PR does not open an unrelated panel, so it
    // remains available with proactive panels off. It still respects a later choice.
    if (followSelectedPullRequest && linkedThreadPullRequest !== null) {
      panels.openProactive(
        activeThreadRef,
        pullRequestSurface(linkedThreadPullRequest),
        userActionRevision,
      );
    }
    if (!clientSettingsHydrated) return;

    const proactivePanelsEnabled = settings.proactivePanelsEnabled && !shouldUsePlanSidebarSheet;
    const eligibleLink =
      proactivePanelsEnabled &&
      shouldOpenProactivePullRequest(previousTargetKey, proactivePullRequestsKey);
    const shouldDeferLink = eligibleLink && !pullRequestsCapabilityKnown;
    proactivePanelObservationRef.current = {
      ...observation,
      targetKey: shouldDeferLink ? (previousTargetKey ?? null) : proactivePullRequestsKey,
    };
    if (eligibleLink && pullRequestsCapabilityKnown) {
      if (
        pullRequestsSurfaceAvailable &&
        (visiblePullRequestCount > 1 || !hasLinkedPullRequestDetail || !supportsPullRequests)
      ) {
        panels.openProactive(
          activeThreadRef,
          { id: "pull-requests", kind: "pull-requests" },
          userActionRevision,
        );
      } else if (
        !followSelectedPullRequest &&
        supportsPullRequests &&
        linkedThreadPullRequest !== null
      ) {
        panels.openProactive(
          activeThreadRef,
          pullRequestSurface(linkedThreadPullRequest),
          userActionRevision,
        );
      }
    }
    if (threadDetailLoading) return;

    const settledTurnId = latestRunSettled ? (activeLatestRun?.runId ?? null) : null;
    const newlyCompletedTurnId = shouldOpenProactiveTurnDiff({
      previousRunningTurnId,
      runningTurnId: activeRunningTurnId,
      settledTurnId,
      turnCompleted: activeLatestRun?.status === "completed",
    })
      ? settledTurnId
      : null;
    const eligibleCompletion =
      proactivePanelsEnabled &&
      newlyCompletedTurnId !== null &&
      !(
        proactivePullRequestsKey !== null &&
        (!pullRequestsCapabilityKnown || supportsPullRequests || pullRequestsSurfaceAvailable)
      );
    const completedCheckpoint = eligibleCompletion
      ? turnDiffSummaries.find((checkpoint) => checkpoint.runId === newlyCompletedTurnId)
      : undefined;
    const diffAction = eligibleCompletion
      ? resolveProactiveTurnDiffAction({
          checkpoint: completedCheckpoint,
          isGitRepo: gitStatusQuery.data?.isRepo,
          activeSurfaceKind: openSurface?.kind ?? null,
        })
      : "ignore";
    proactivePanelObservationRef.current = {
      ...proactivePanelObservationRef.current,
      // Preserve first-entry eligibility while capabilities, checkpoint or repository load.
      runningTurnId:
        diffAction === "defer" || shouldDeferLink ? previousRunningTurnId : activeRunningTurnId,
    };
    if (diffAction !== "open" || newlyCompletedTurnId === null) return;
    if (!panels.openProactive(activeThreadRef, { id: "diff", kind: "diff" }, userActionRevision)) {
      return;
    }
    onDiffPanelOpen?.();
  }, [
    turnDiffSummaries,
    activeLatestRun?.runId,
    activeLatestRun?.status,
    activeRunningTurnId,
    activeThreadKey,
    activeThreadRef,
    clientSettingsHydrated,
    gitStatusQuery.data?.isRepo,
    isServerThread,
    latestRunSettled,
    linkedThreadPullRequest,
    proactivePullRequestsKey,
    hasLinkedPullRequestDetail,
    onDiffPanelOpen,
    pullRequestsCapabilityKnown,
    pullRequestsSurfaceAvailable,
    visiblePullRequestCount,

    settings.proactivePanelsEnabled,
    shouldUsePlanSidebarSheet,
    threadDetailLoading,
  ]);
  const closePreviewPanelStable = useStableCallback(closePreviewPanel);
  const togglePreviewPanel = () => {
    if (!activeThreadRef || !browserAvailable) return;
    if (previewPanelOpen) {
      closePreviewPanel();
      return;
    }
    if (!canOperatePreview) return;
    const activeTabId = activePreviewState.activeTabId;
    if (activeTabId) {
      useRightPanelStore.getState().openBrowser(activeThreadRef, activeTabId);
    } else {
      createBrowserSurface();
    }
  };
  const togglePreviewPanelStable = useStableCallback(togglePreviewPanel);
  const addTerminalSurface = () => {
    if (!hasTerminalWriteAccess() || !activeThreadRef || !activeThreadId || !activeProject) return;
    const cwd = gitCwd ?? activeProject.workspaceRoot;
    const terminalId = allocateTerminalId();
    useRightPanelStore.getState().openTerminal(activeThreadRef, terminalId);
    setPanelTerminalFocusRequestId((value) => value + 1);
    void openTerminal({
      environmentId: activeThreadRef.environmentId,
      input: {
        threadId: activeThreadId,
        terminalId,
        cwd,
        ...(activeThreadWorktreePath != null ? { worktreePath: activeThreadWorktreePath } : {}),
        env: projectScriptRuntimeEnv({
          project: { cwd: activeProject.workspaceRoot },
          worktreePath: activeThreadWorktreePath,
        }),
      },
    });
  };
  const addTerminalSurfaceStable = useStableCallback(addTerminalSurface);
  const splitPanelTerminal = (direction: "horizontal" | "vertical" = "horizontal") => {
    if (
      !hasTerminalWriteAccess() ||
      !activeThreadRef ||
      !activeThreadId ||
      !activeProject ||
      activeRightPanelSurface?.kind !== "terminal" ||
      activeRightPanelSurface.terminalIds.length >= MAX_TERMINALS_PER_GROUP
    ) {
      return;
    }
    const terminalId = allocateTerminalId();
    const cwd = gitCwd ?? activeProject.workspaceRoot;
    useRightPanelStore
      .getState()
      .splitTerminal(activeThreadRef, activeRightPanelSurface.id, terminalId, direction);
    setPanelTerminalFocusRequestId((value) => value + 1);
    void openTerminal({
      environmentId: activeThreadRef.environmentId,
      input: {
        threadId: activeThreadId,
        terminalId,
        cwd,
        ...(activeThreadWorktreePath != null ? { worktreePath: activeThreadWorktreePath } : {}),
        env: projectScriptRuntimeEnv({
          project: { cwd: activeProject.workspaceRoot },
          worktreePath: activeThreadWorktreePath,
        }),
      },
    });
  };
  const splitPanelTerminalStable = useStableCallback(splitPanelTerminal);
  const splitPanelTerminalVertical = () => {
    splitPanelTerminal("vertical");
  };
  const splitPanelTerminalVerticalStable = useStableCallback(splitPanelTerminalVertical);
  const activatePanelTerminal = (terminalId: string) => {
    if (!activeThreadRef || activeRightPanelSurface?.kind !== "terminal") return;
    useRightPanelStore
      .getState()
      .activateTerminal(activeThreadRef, activeRightPanelSurface.id, terminalId);
    setPanelTerminalFocusRequestId((value) => value + 1);
  };
  const activatePanelTerminalStable = useStableCallback(activatePanelTerminal);
  const closePanelTerminal = useCallback(
    (terminalId: string, end?: TerminalSessionEnd) => {
      if (
        !readEnvironmentScope(environmentId, AuthTerminalOperateScope) ||
        !activeThreadRef ||
        activeRightPanelSurface?.kind !== "terminal"
      )
        return;
      if (!closeSession(activeThreadRef, terminalId, end)) return;
      useRightPanelStore
        .getState()
        .closeTerminal(activeThreadRef, activeRightPanelSurface.id, terminalId);
      setPanelTerminalFocusRequestId((value) => value + 1);
    },
    [environmentId, activeThreadRef, activeRightPanelSurface, closeSession],
  );
  const requestCloseTerminal = (terminalId: string) => {
    if (!hasTerminalWriteAccess()) return;
    const label = activeTerminalLabelsById.get(terminalId) ?? getTerminalLabel(terminalId);
    void confirmTerminalClose([label]).then((confirmed) => {
      if (confirmed && readEnvironmentScope(environmentId, AuthTerminalOperateScope)) {
        closeTerminal(terminalId);
      }
    });
  };
  const requestCloseTerminalStable = useStableCallback(requestCloseTerminal);
  const requestClosePanelTerminal = (terminalId: string) => {
    if (!hasTerminalWriteAccess()) return;
    const label = activeTerminalLabelsById.get(terminalId) ?? getTerminalLabel(terminalId);
    void confirmTerminalClose([label]).then((confirmed) => {
      if (confirmed && readEnvironmentScope(environmentId, AuthTerminalOperateScope)) {
        closePanelTerminal(terminalId);
      }
    });
  };
  const requestClosePanelTerminalStable = useStableCallback(requestClosePanelTerminal);
  const activateRightPanelSurface = (surface: RightPanelSurface) => {
    if (!activeThreadRef) return;
    useRightPanelStore.getState().activateSurface(activeThreadRef, surface.id);
    if (surface.kind === "preview" && surface.resourceId) {
      setActivePreviewTab(activeThreadRef, surface.resourceId);
    }
    if (surface.kind === "terminal") {
      setPanelTerminalFocusRequestId((value) => value + 1);
    }
    if (surface.kind === "diff" && !diffOpen) {
      onDiffPanelOpen?.();
    }
  };
  const activateRightPanelSurfaceStable = useStableCallback(activateRightPanelSurface);
  const toggleRightPanel = () => {
    if (!activeThreadRef) return;
    if (rightPanelOpen) {
      closePreviewPanel();
      return;
    }
    useRightPanelStore.getState().toggleVisibility(activeThreadRef);
  };
  const toggleRightPanelStable = useStableCallback(toggleRightPanel);
  const toggleThreadPanel = () => {
    if (!activeThreadRef) return;
    useRightPanelStore
      .getState()
      .setThreadPanelOpen(activeThreadRef, threadPanelPresentation, !threadPanelOpen);
  };
  const toggleThreadPanelStable = useStableCallback(toggleThreadPanel);
  // A thread started for a link the OS opened shows its browser maximized, like a browser window.
  useEffect(() => {
    if (!canMaximizeRightPanel) return;
    if (useRightPanelStore.getState().consumeMaximizeRequest(routeThreadRef)) {
      useRightPanelStore.getState().setMaximized(routeThreadRef, true);
    }
  }, [canMaximizeRightPanel, routeThreadRef]);
  const toggleRightPanelMaximized = () => {
    if (!canMaximizeRightPanel || !activeThreadRef) return;
    useRightPanelStore.getState().setMaximized(activeThreadRef, !rightPanelMaximized);
  };
  const toggleRightPanelMaximizedStable = useStableCallback(toggleRightPanelMaximized);
  const cleanupRightPanelSurfaces = (surfaces: readonly RightPanelSurface[]) => {
    if (!activeThreadRef) return;
    for (const surface of surfaces) {
      // Without preview access only the local surface goes away. The
      // server record is in-memory bookkeeping, not a live view, and stays
      // listed until a client with the scope closes it or the server restarts.
      if (canOperatePreview && surface.kind === "preview" && surface.resourceId) {
        void closePreviewSession({
          closePreview,
          snapshot: activePreviewState.sessions[surface.resourceId] ?? null,
          tabId: surface.resourceId,
          threadRef: activeThreadRef,
        });
      }
      if (
        surface.kind === "terminal" &&
        readEnvironmentScope(activeThreadRef.environmentId, AuthTerminalOperateScope)
      ) {
        for (const terminalId of surface.terminalIds) {
          closeSession(activeThreadRef, terminalId);
        }
      }
    }
  };
  const closeAfterAgentBrowserConfirmation = (
    surfaces: readonly RightPanelSurface[],
    closeSurfaces: () => void,
  ) => {
    const message = agentControlledBrowserCloseConfirmation(
      surfaces,
      activePreviewState.desktopByTabId,
    );
    if (!message) {
      closeSurfaces();
      return;
    }
    const localApi = readLocalApi();
    if (!localApi) return;
    void localApi.dialogs.confirm(message, { variant: "destructive" }).then(
      (confirmed) => {
        if (confirmed) closeSurfaces();
      },
      () => undefined,
    );
  };
  const syncActivePreviewSurface = () => {
    if (!activeThreadRef) return;
    const nextActiveSurface = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      activeThreadRef,
    );
    if (nextActiveSurface?.kind === "preview" && nextActiveSurface.resourceId) {
      setActivePreviewTab(activeThreadRef, nextActiveSurface.resourceId);
    }
  };
  const finishRightPanelSurfaceClose = (surfaces: readonly RightPanelSurface[]) => {
    if (!activeThreadRef) return;
    const store = useRightPanelStore.getState();
    const { activeSurfaceId: activeId, surfaces: current } = selectThreadRightPanelState(
      store.byThreadKey,
      activeThreadRef,
    );
    // Splitting or reopening a tab during confirmation can reuse its id. One that ended by
    // itself has nothing left to close and must not keep the others open.
    const remaining = current.filter((tab) => surfaces.some(({ id }) => id === tab.id));
    if (!remaining.every((tab) => surfaces.includes(tab))) {
      toastManager.add({ type: "info", title: "Tabs changed. Check them and try again." });
      return;
    }
    const ordered = remaining.toSorted(
      (left, right) => Number(left.id === activeId) - Number(right.id === activeId),
    );
    for (const surface of ordered) {
      cleanupRightPanelSurfaces([surface]);
      store.closeSurface(activeThreadRef, surface.id);
    }
    syncActivePreviewSurface();
  };
  /** Closes tabs somebody chose to close: browsers an agent works in and terminals ask first. */
  const closeRightPanelSurfaces = (surfaces: readonly RightPanelSurface[]) => {
    if (!activeThreadRef) return;
    const terminalIds = readEnvironmentScope(
      activeThreadRef.environmentId,
      AuthTerminalOperateScope,
    )
      ? surfaces.flatMap((surface) =>
          surface.kind === "terminal"
            ? [
                surface.activeTerminalId,
                ...surface.terminalIds.filter((id) => id !== surface.activeTerminalId),
              ]
            : [],
        )
      : [];
    const [firstLabel, ...otherLabels] = terminalIds.map(
      (terminalId) => activeTerminalLabelsById.get(terminalId) ?? getTerminalLabel(terminalId),
    );
    const finishClose = () => {
      if (!terminalIds.every((id) => canCloseTerminal(id))) return;
      finishRightPanelSurfaceClose(surfaces);
    };
    closeAfterAgentBrowserConfirmation(surfaces, () => {
      if (firstLabel === undefined) {
        finishClose();
        return;
      }
      void confirmTerminalClose([firstLabel, ...otherLabels]).then((confirmed) => {
        if (confirmed) finishClose();
      });
    });
  };
  const closeRightPanelSurface = (surface: RightPanelSurface) => closeRightPanelSurfaces([surface]);
  const closeRightPanelSurfaceStable = useStableCallback(closeRightPanelSurface);
  const closeOtherRightPanelSurfaces = (surface: RightPanelSurface) =>
    closeRightPanelSurfaces(rightPanelState.surfaces.filter((entry) => entry.id !== surface.id));
  const closeOtherRightPanelSurfacesStable = useStableCallback(closeOtherRightPanelSurfaces);
  const closeRightPanelSurfacesToRight = (surface: RightPanelSurface) => {
    const surfaceIndex = rightPanelState.surfaces.findIndex((entry) => entry.id === surface.id);
    if (surfaceIndex < 0) return;
    closeRightPanelSurfaces(rightPanelState.surfaces.slice(surfaceIndex + 1));
  };
  const closeRightPanelSurfacesToRightStable = useStableCallback(closeRightPanelSurfacesToRight);
  const closeAllRightPanelSurfaces = () => closeRightPanelSurfaces(rightPanelState.surfaces);
  const closeAllRightPanelSurfacesStable = useStableCallback(closeAllRightPanelSurfaces);
  const moveRightPanelSurface = (surfaceId: string, toIndex: number) => {
    if (activeThreadRef)
      useRightPanelStore.getState().moveSurface(activeThreadRef, surfaceId, toIndex);
  };
  const moveRightPanelSurfaceStable = useStableCallback(moveRightPanelSurface);
  const copyRightPanelFilePath = (relativePath: string) => {
    void writeTextToClipboard(relativePath, "path").then(
      () => {
        toastManager.add({
          type: "success",
          title: "Path copied",
          description: privateNameNow("File", relativePath, relativePath),
        });
      },
      (error) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not copy path",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      },
    );
  };
  const copyRightPanelFilePathStable = useStableCallback(copyRightPanelFilePath);
  const copyRightPanelFileStable = useStableCallback(
    ({ attachment, relativePath }: Extract<RightPanelSurface, { kind: "file" }>) => {
      if (!activeThreadRef) return;
      if (attachment) void copyAttachment(activeThreadRef.environmentId, attachment);
      else
        void copyLinkedFile({
          ...activeThreadRef,
          absolutePath: resolvePathLinkTarget(relativePath, activeWorkspaceRoot ?? ""),
        });
    },
  );
  useEffect(
    () =>
      subscribePreviewAction((action) => {
        if (paneFocused && action === "toggle-panel") togglePreviewPanelStable();
      }),
    [paneFocused, togglePreviewPanelStable],
  );
  const persistThreadSettingsForNextTurn = async (input: {
    threadId: ThreadId;
    createdAt: string;
    branch?: string;
    runtimeMode: RuntimeMode;
    interactionMode: ProviderInteractionMode;
    persistModes?: boolean;
  }): Promise<AtomCommandResult<void, unknown>> => {
    if (!serverThread) {
      return AsyncResult.success(undefined);
    }

    let result: AtomCommandResult<void, unknown> = AsyncResult.success(undefined);
    const metadataUpdate = resolveThreadMetadataUpdateForNextTurn({
      currentModelSelection: serverThread.modelSelection,
      currentBranch: serverThread.branch,
      ...(input.branch ? { nextBranch: input.branch } : {}),
    });
    if (metadataUpdate) {
      result = mapAtomCommandResult(
        await updateThreadMetadata({
          environmentId,
          input: {
            threadId: input.threadId,
            ...metadataUpdate,
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        return result;
      }
    }

    if (input.persistModes && input.runtimeMode !== serverThread.runtimeMode) {
      result = mapAtomCommandResult(
        await setThreadRuntimeMode({
          environmentId,
          input: {
            threadId: input.threadId,
            runtimeMode: input.runtimeMode,
            createdAt: input.createdAt,
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        return result;
      }
    }

    if (input.persistModes && input.interactionMode !== serverThread.interactionMode) {
      result = mapAtomCommandResult(
        await setThreadInteractionMode({
          environmentId,
          input: {
            threadId: input.threadId,
            interactionMode: input.interactionMode,
            createdAt: input.createdAt,
          },
        }),
        () => undefined,
      );
    }
    return result;
  };

  // Debounce *showing* the scroll-to-bottom pill so it doesn't flash during
  // thread switches. LegendList fires scroll events with isAtEnd=false while
  // initialScrollAtEnd is settling; hiding is always immediate.
  const showScrollDebouncer = useRef(
    new Debouncer(() => setShowScrollToBottom(true), { wait: 150 }),
  );
  const timelineScrollIntentRef = useRef<"toward-end" | "away-from-end" | null>(null);
  const timelineScrollModeRef = useRef<TimelineScrollMode>("following-end");
  // State mirror of the follow mode refs. LegendList's maintainScrollAtEnd
  // re-pins on its own (independent of the refs), so the timeline needs a
  // render-visible flag to switch it off once the user scrolls away.
  const [timelineLiveFollowEnabled, setTimelineLiveFollowEnabled] = useState(true);
  const newTimelineMessageCount = useTimelineMessageArrivals({
    threadKey: activeThreadKey ?? routeThreadKey,
    messages: timelineMessages,
    followingEnd: timelineLiveFollowEnabled,
  });
  const pendingTimelineAnchorRef = useRef<MessageId | null>(null);
  const positionedTimelineAnchorRef = useRef<MessageId | null>(null);
  const settledTimelineAnchorRef = useRef<MessageId | null>(null);
  const activeTimelineAnchorIndexRef = useRef<number | null>(null);
  const observedTimelineActivityRef = useRef<TimelineRunObservation | null>(null);
  const anchorUserScrollGenerationRef = useRef(0);
  const cancelPositionRestoreRef = useRef<(() => void) | null>(null);
  const liveFollowUserScrollGenerationRef = useRef<number | null>(0);
  const pendingAnchorScrollRestoreRef = useRef<{
    readonly messageId: MessageId;
    readonly offset: number;
    readonly userScrollGeneration: number;
  } | null>(null);
  const anchorScrollRestoreFrameRef = useRef<number | null>(null);
  const cancelTimelineLiveFollowForUserNavigation = () => {
    cancelPositionRestoreRef.current?.();
    anchorUserScrollGenerationRef.current += 1;
    const wasProgrammaticScrollMode = timelineScrollModeRef.current !== "free-scrolling";
    timelineScrollModeRef.current = "free-scrolling";
    liveFollowUserScrollGenerationRef.current = null;
    setTimelineLiveFollowEnabled(false);
    pendingTimelineAnchorRef.current = null;
    positionedTimelineAnchorRef.current = null;
    settledTimelineAnchorRef.current = null;
    activeTimelineAnchorIndexRef.current = null;
    pendingAnchorScrollRestoreRef.current = null;
    if (anchorScrollRestoreFrameRef.current !== null) {
      cancelAnimationFrame(anchorScrollRestoreFrameRef.current);
      anchorScrollRestoreFrameRef.current = null;
    }
    if (wasProgrammaticScrollMode) {
      // While following or anchoring, our scrollToEnd/scrollToOffset calls can
      // sit in LegendList's pending-imperative-scroll queue (it defers them
      // while layout settles) and fire seconds later with stale targets,
      // yanking the view away after the user scrolled. Starting a new
      // imperative scroll cancels everything queued; targeting an item that
      // is not in the data makes the new request itself resolve without ever
      // scrolling, so this is a pure cancel.
      void legendListRef.current?.scrollToItem({
        item: TIMELINE_SCROLL_CANCEL_SENTINEL,
        animated: false,
      });
      // An already-started animated scroll (behavior: smooth) keeps running in
      // the browser regardless of the queue; a same-position instant write is
      // the only way to halt it where it is.
      const scrollNode = legendListRef.current?.getScrollableNode() as
        | { scrollTop?: number }
        | null
        | undefined;
      const currentScrollTop = scrollNode?.scrollTop;
      if (scrollNode && typeof currentScrollTop === "number") {
        scrollNode.scrollTop = currentScrollTop;
      }
    }
  };
  const cancelTimelineLiveFollowForUserNavigationStable = useStableCallback(
    cancelTimelineLiveFollowForUserNavigation,
  );
  const cancelTimelineLiveFollowForUserNavigationRef = useRef(
    cancelTimelineLiveFollowForUserNavigationStable,
  );
  useEffect(() => {
    cancelTimelineLiveFollowForUserNavigationRef.current =
      cancelTimelineLiveFollowForUserNavigationStable;
  }, [cancelTimelineLiveFollowForUserNavigationStable]);
  useEffect(() => {
    const previous = observedTimelineActivityRef.current;
    const dispatchedUserItem =
      previous?.hydrated &&
      previous.threadKey === activeThreadKey &&
      activeActivityRun !== null &&
      previous.runId !== activeActivityRun.runId
        ? serverProjection?.visibleTurnItems.find(
            (row) => row.item.type === "user_message" && row.item.runId === activeActivityRun.runId,
          )
        : undefined;
    const { observation, anchorMessageId: messageId } = observeTimelineRun(previous, {
      threadKey: activeThreadKey,
      hydrated: !isServerThread || (serverProjection !== null && threadStatus === "live"),
      runId: activeActivityRun?.runId ?? null,
      queued: activeActivityRun?.status === "queued",
      messageId:
        dispatchedUserItem?.item.type === "user_message" ? dispatchedUserItem.item.messageId : null,
    });
    observedTimelineActivityRef.current = observation;
    if (messageId === null) return;
    if (
      pendingTimelineAnchorRef.current !== null ||
      timelineScrollModeRef.current === "free-scrolling"
    ) {
      return;
    }

    isAtEndRef.current = true;
    timelineScrollModeRef.current = "anchoring-new-turn";
    liveFollowUserScrollGenerationRef.current = anchorUserScrollGenerationRef.current;
    pendingTimelineAnchorRef.current = messageId;
    activeTimelineAnchorIndexRef.current = null;
    showScrollDebouncer.current.cancel();
    setShowScrollToBottom(false);
    setTimelineAnchor({ threadKey: activeThreadKey, messageId });
  }, [activeActivityRun, activeThreadKey, isServerThread, serverProjection, threadStatus]);
  const timelineRealContentOverflowsViewport = (list?: LegendListRef | null) =>
    timelineContentOverflowsViewport((list ?? legendListRef.current)?.getState(), {
      composerInset: composerTimelineInset,
      anchorOffset: CHAT_TIMELINE_ANCHOR_OFFSET,
    });
  const timelineRealContentOverflowsViewportStable = useStableCallback(
    timelineRealContentOverflowsViewport,
  );
  const pageScrollControllerRef = useRef<ReturnType<typeof createPageScrollController> | null>(
    null,
  );
  const handlePageScrollStart = useEffectEvent((key: PageScrollKey) => {
    timelineScrollIntentRef.current = key === "PageUp" ? "away-from-end" : "toward-end";
    composerRef.current?.collapseForTimelineScrollKey(key);
    if (
      (key === "PageUp" && timelineRealContentOverflowsViewportStable()) ||
      !isTimelineAtLogicalEndStable()
    ) {
      cancelTimelineLiveFollowForUserNavigationStable();
    }
  });
  useEffect(() => {
    const controller = createPageScrollController({
      getContainer: () => legendListRef.current?.getScrollableNode() ?? null,
      getScrollPaddingBottomPx: () => composerOverlayElement?.getBoundingClientRect().height ?? 0,
      onScrollStart: handlePageScrollStart,
    });
    pageScrollControllerRef.current = controller;

    return () => {
      controller.dispose();
      if (pageScrollControllerRef.current === controller) {
        pageScrollControllerRef.current = null;
      }
    };
  }, [composerOverlayElement]);
  const onComposerPageScrollKeyDown = (key: PageScrollKey) => {
    pageScrollControllerRef.current?.handleKeyDown(key);
  };
  const onComposerPageScrollKeyDownStable = useStableCallback(onComposerPageScrollKeyDown);
  const onComposerPageScrollKeyUp = (key: string) => {
    pageScrollControllerRef.current?.handleKeyUp(key);
  };
  const onComposerPageScrollKeyUpStable = useStableCallback(onComposerPageScrollKeyUp);
  const onComposerPageScrollRelease = () => {
    pageScrollControllerRef.current?.releaseActiveKey();
  };
  const onComposerPageScrollReleaseStable = useStableCallback(onComposerPageScrollRelease);
  const resumeTimelineFollow = () => {
    isAtEndRef.current = true;
    timelineScrollModeRef.current = "following-end";
    liveFollowUserScrollGenerationRef.current = anchorUserScrollGenerationRef.current;
    setTimelineLiveFollowEnabled(true);
    setTimelineAnchor(releaseChatTimelineAnchor);
    showScrollDebouncer.current.cancel();
    setShowScrollToBottom(false);
  };
  // Live-follow stays active after send/thread-open until an actual list scroll
  // gesture opts out.
  const scrollToEnd = (animated: boolean = false) => {
    cancelPositionRestoreRef.current?.();
    pendingTimelineAnchorRef.current = null;
    activeTimelineAnchorIndexRef.current = null;
    resumeTimelineFollow();
    // The anchored end space must be gone before the scroll measures, or the
    // list lands short of the real end (#6519).
    requestAnimationFrame(() => {
      if (
        currentRouteThreadKeyRef.current === routeThreadKey &&
        timelineScrollModeRef.current === "following-end"
      ) {
        const list = legendListRef.current;
        void list?.scrollToEnd?.({ animated: animated && !isLongTimelineJump(list.getState()) });
      }
    });
  };
  const scrollToEndStable = useStableCallback(scrollToEnd);
  // Called each time the timeline's list mounts: a chat without rows has none, and its first
  // rows can take seconds to arrive.
  const onTimelineListMountRef = useRef<(() => void) | null>(null);
  const onTimelineListMount = useCallback(() => onTimelineListMountRef.current?.(), []);
  useEffect(() => {
    let removeListeners: (() => void) | null = null;
    let frame: number | null = null;
    const attach = (remainingAttempts: number) => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = null;
        removeListeners?.();
        removeListeners = null;
        const scrollNode = legendListRef.current?.getScrollableNode();
        if (!scrollNode) {
          // The list may not have mounted on the first frame after a thread
          // switch — without a retry the opt-out listeners never attach and
          // live-follow becomes impossible to escape for the whole thread.
          if (remainingAttempts > 0) {
            attach(remainingAttempts - 1);
          }
          return;
        }
        const handleManualNavigation = () => {
          cancelTimelineLiveFollowForUserNavigationRef.current();
        };
        // The gestures below must only break follow when they can actually
        // move the viewport away from the live edge (#5566): a spurious break
        // while pinned at the end produces no scroll event, never re-arms,
        // and streaming silently stops following. Underflowing content can't
        // scroll at all, so nothing there should break follow.
        const contentScrollsUp = () => timelineRealContentOverflowsViewportStable();
        // The follow re-arm band, not the strict flag: streaming growth makes
        // isAtEnd flicker false for a frame before the follow scroll catches
        // up, and a gesture landing in that window while still pinned would
        // otherwise break follow with no scroll event left to re-arm it.
        const viewportIsAwayFromEnd = () =>
          resolveTimelineIsAtEnd(legendListRef.current?.getState()) === false;
        // Only an upward wheel is a navigation intent; wheeling down while
        // following either does nothing (at the end) or moves toward it.
        const upwardWheelIntent = createUpwardWheelIntent();
        const handleWheel = (event: WheelEvent) => {
          if (event.ctrlKey || !isTimelineScrollTarget(event.target, scrollNode, event.deltaY))
            return;
          if (event.deltaY > 0) {
            timelineScrollIntentRef.current = "toward-end";
            if (isAtEndRef.current) {
              composerRef.current?.restoreAfterTimelineReachedEnd();
            }
          } else if (event.deltaY < 0) {
            timelineScrollIntentRef.current = "away-from-end";
          }
          if (upwardWheelIntent(event) && contentScrollsUp()) {
            handleManualNavigation();
          }
        };
        // Touch direction isn't observable here (touchmove fires on any
        // finger motion, scrolling or not), so break only once the drag has
        // actually carried the viewport out of the end band — an upward flick
        // gets there within its first few events and later touchmoves break.
        const handleTouchMove = () => {
          if (viewportIsAwayFromEnd()) {
            handleManualNavigation();
          }
        };
        // A held button can also scroll the timeline with no event here:
        // drag-selecting past its edge, or middle-click autoscroll.
        let pointerHeld = false;
        const releasePointer = () => {
          pointerHeld = false;
        };
        // Scrollbar drags produce no wheel/touch events; they are the only
        // pointerdowns whose target is the scroll node itself rather than a
        // message row. Content clicks break follow only away from the end
        // (reading or selecting up there must hold position); clicking near
        // the live edge keeps following.
        const handlePointerDown = (event: PointerEvent) => {
          if (event.button !== 2) pointerHeld = true;
          if (event.target === scrollNode) {
            if (contentScrollsUp()) {
              handleManualNavigation();
            }
            return;
          }
          if (viewportIsAwayFromEnd()) {
            handleManualNavigation();
          }
        };
        // Keyboard scrolling (PageUp/Home/ArrowUp) bypasses wheel and
        // pointer events entirely; without this the timeline yanks back to
        // the end on the next stream chunk. Clicking message text can leave
        // DOM focus on body, so these keys must also be heard at document.
        const handleKeyDown = (event: KeyboardEvent) => {
          if (!ownsShortcutEventStable(event)) return;
          if (
            !(event.target instanceof Node) ||
            (!scrollNode.contains(event.target) &&
              event.target !== document.body &&
              event.target !== document.documentElement) ||
            event.defaultPrevented ||
            event.isComposing ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.shiftKey ||
            eventPathContainsSelector(event, TYPE_TO_FOCUS_EDITABLE_SELECTOR) ||
            floatingLayerOpen()
          ) {
            return;
          }
          if (!["PageUp", "Home", "ArrowUp", "PageDown", "End", "ArrowDown"].includes(event.key))
            return;
          const scrollDirection = ["PageUp", "Home", "ArrowUp"].includes(event.key) ? -1 : 1;
          if (
            scrollNode.contains(event.target) &&
            !isTimelineScrollTarget(event.target, scrollNode, scrollDirection)
          )
            return;
          switch (event.key) {
            case "PageUp":
            case "Home":
            case "ArrowUp":
              timelineScrollIntentRef.current = "away-from-end";
              if (contentScrollsUp()) {
                handleManualNavigation();
                composerRef.current?.collapseForTimelineScrollKey(event.key);
              }
              break;
            case "PageDown":
            case "End":
            case "ArrowDown":
              timelineScrollIntentRef.current = "toward-end";
              if (viewportIsAwayFromEnd()) {
                handleManualNavigation();
              }
              composerRef.current?.collapseForTimelineScrollKey(event.key);
              if (isTimelineAtLogicalEndStable()) {
                composerRef.current?.restoreAfterTimelineReachedEnd();
              }
              break;
            default:
              break;
          }
        };
        // Input inside an embedded frame reaches none of the listeners above,
        // but its scroll still chains out to the timeline (#17056). Upward
        // moves with no such input are the browser re-clamping the scroll as
        // rows re-measure, and must not drop follow at send or turn end.
        const scrolledUp = createUpwardScrollDetector({
          top: scrollNode.scrollTop,
          height: scrollNode.scrollHeight,
        });
        const handleScroll = () => {
          if (
            scrolledUp({
              top: scrollNode.scrollTop,
              height: scrollNode.scrollHeight,
              programmatic:
                positionedTimelineAnchorRef.current !== null &&
                positionedTimelineAnchorRef.current !== settledTimelineAnchorRef.current,
              readerInput: () => pointerHeld || timelineFrameHasInput(scrollNode),
            }) &&
            timelineScrollModeRef.current !== "free-scrolling" &&
            // LegendList updates its scroll state on the next animation frame.
            resolveTimelineIsAtEnd({
              contentLength: scrollNode.scrollHeight,
              scroll: scrollNode.scrollTop,
              scrollLength: scrollNode.clientHeight,
            }) === false
          ) {
            handleManualNavigation();
          }
        };
        scrollNode.addEventListener("scroll", handleScroll, { passive: true });
        scrollNode.addEventListener("wheel", handleWheel, {
          passive: true,
        });
        scrollNode.addEventListener("touchmove", handleTouchMove, {
          passive: true,
        });
        scrollNode.addEventListener("pointerdown", handlePointerDown, {
          passive: true,
        });
        document.addEventListener("pointerup", releasePointer, { passive: true });
        document.addEventListener("pointercancel", releasePointer, { passive: true });
        document.addEventListener("contextmenu", releasePointer, { passive: true });
        window.addEventListener("blur", releasePointer);
        document.addEventListener("keydown", handleKeyDown);
        removeListeners = () => {
          scrollNode.removeEventListener("scroll", handleScroll);
          scrollNode.removeEventListener("wheel", handleWheel);
          scrollNode.removeEventListener("touchmove", handleTouchMove);
          scrollNode.removeEventListener("pointerdown", handlePointerDown);
          document.removeEventListener("pointerup", releasePointer);
          document.removeEventListener("pointercancel", releasePointer);
          document.removeEventListener("contextmenu", releasePointer);
          window.removeEventListener("blur", releasePointer);
          document.removeEventListener("keydown", handleKeyDown);
        };
      });
    };
    attach(12);
    onTimelineListMountRef.current = () => attach(12);

    return () => {
      onTimelineListMountRef.current = null;
      if (frame !== null) {
        cancelAnimationFrame(frame);
      }
      removeListeners?.();
    };
  }, [
    activeThread?.id,
    ownsShortcutEventStable,
    isTimelineAtLogicalEndStable,
    timelineRealContentOverflowsViewportStable,
  ]);

  const onTimelineAnchorReady = (messageId: MessageId, anchorIndex: number) => {
    if (pendingTimelineAnchorRef.current === messageId) {
      pendingTimelineAnchorRef.current = null;
    }
    activeTimelineAnchorIndexRef.current = anchorIndex;
    if (positionedTimelineAnchorRef.current === messageId) {
      return;
    }
    positionedTimelineAnchorRef.current = messageId;
    settledTimelineAnchorRef.current = null;
    const positionAnchor = (remainingAttempts: number) => {
      requestAnimationFrame(() => {
        if (positionedTimelineAnchorRef.current !== messageId) {
          return;
        }
        const list = legendListRef.current;
        if (!list) {
          if (remainingAttempts > 0) {
            positionAnchor(remainingAttempts - 1);
          }
          return;
        }
        // LegendList waits for queued layout and the animation before resolving.
        void list
          .scrollToIndex({
            index: anchorIndex,
            animated:
              !window.matchMedia("(prefers-reduced-motion: reduce)").matches &&
              !isLongTimelineJump(list.getState(), anchorIndex),
            viewPosition: 0,
            viewOffset: CHAT_LIST_ANCHOR_OFFSET,
          })
          .then(() => {
            if (
              legendListRef.current === list &&
              positionedTimelineAnchorRef.current === messageId
            ) {
              settledTimelineAnchorRef.current = messageId;
            }
          });
      });
    };
    requestAnimationFrame(() => positionAnchor(12));
  };
  const onTimelineAnchorReadyStable = useStableCallback(onTimelineAnchorReady);
  const onTimelineAnchorSizeChanged = (messageId: MessageId) => {
    if (settledTimelineAnchorRef.current !== messageId) {
      return;
    }
    if (liveFollowUserScrollGenerationRef.current === anchorUserScrollGenerationRef.current) {
      return;
    }
    const scrollOffset = legendListRef.current?.getState().scroll;
    if (scrollOffset === undefined) {
      return;
    }
    if (pendingAnchorScrollRestoreRef.current === null) {
      pendingAnchorScrollRestoreRef.current = {
        messageId,
        offset: scrollOffset,
        userScrollGeneration: anchorUserScrollGenerationRef.current,
      };
    }
    if (anchorScrollRestoreFrameRef.current !== null) {
      return;
    }
    anchorScrollRestoreFrameRef.current = requestAnimationFrame(() => {
      anchorScrollRestoreFrameRef.current = null;
      const pending = pendingAnchorScrollRestoreRef.current;
      pendingAnchorScrollRestoreRef.current = null;
      if (
        pending &&
        settledTimelineAnchorRef.current === pending.messageId &&
        pending.userScrollGeneration === anchorUserScrollGenerationRef.current
      ) {
        const list = legendListRef.current;
        const currentScrollOffset = list?.getState().scroll;
        if (
          typeof currentScrollOffset === "number" &&
          Math.abs(currentScrollOffset - pending.offset) <= 2
        ) {
          void list?.scrollToOffset({ offset: pending.offset, animated: false });
        }
      }
    });
  };
  const onTimelineAnchorSizeChangedStable = useStableCallback(onTimelineAnchorSizeChanged);

  const onToolOutputCollapsedAtEnd = () => {
    // Pressing a row above the end pauses follow. Closing it can bring the end
    // back without a scroll event, even before the list reported the gap.
    if (timelineScrollModeRef.current === "free-scrolling") resumeTimelineFollow();
    composerRef.current?.restoreAfterTimelineReachedEnd();
  };
  const onToolOutputCollapsedAtEndStable = useStableCallback(onToolOutputCollapsedAtEnd);

  const onIsAtEndChange = (isAtEnd: boolean) => {
    if (
      !isAtEnd &&
      liveFollowUserScrollGenerationRef.current === anchorUserScrollGenerationRef.current
    ) {
      showScrollDebouncer.current.cancel();
      setShowScrollToBottom(false);
      return;
    }
    if (isAtEndRef.current === isAtEnd) return;
    if (isAtEnd) {
      if (timelineScrollIntentRef.current === "toward-end") {
        composerRef.current?.restoreAfterTimelineReachedEnd();
      }
      resumeTimelineFollow();
    } else {
      isAtEndRef.current = false;
      timelineScrollModeRef.current = "free-scrolling";
      liveFollowUserScrollGenerationRef.current = null;
      showScrollDebouncer.current.maybeExecute();
    }
  };
  const onIsAtEndChangeStable = useStableCallback(onIsAtEndChange);

  useLayoutEffect(() => {
    if (timelineScrollModeRef.current !== "anchoring-new-turn") return;
    if (
      shouldReleaseTimelineAnchor({
        anchorMessageId: timelineAnchorMessageId,
        liveFollowEnabled: timelineLiveFollowEnabled,
        runningTurnId: activeRunningTurnId,
        timelineEntries,
      })
    ) {
      scrollToEndStable();
    }
  }, [
    activeRunningTurnId,
    scrollToEndStable,
    timelineAnchorMessageId,
    timelineEntries,
    timelineLiveFollowEnabled,
  ]);

  useEffect(() => {
    setPullRequestDialogState(null);
    const followEnd = readTimelinePosition(routeThreadKey)?.atEnd !== false;
    isAtEndRef.current = followEnd;
    timelineScrollIntentRef.current = null;
    timelineScrollModeRef.current = followEnd ? "following-end" : "free-scrolling";
    liveFollowUserScrollGenerationRef.current = followEnd
      ? anchorUserScrollGenerationRef.current
      : null;
    setTimelineLiveFollowEnabled(followEnd);
    pendingTimelineAnchorRef.current = null;
    positionedTimelineAnchorRef.current = null;
    settledTimelineAnchorRef.current = null;
    activeTimelineAnchorIndexRef.current = null;
    showScrollDebouncer.current.cancel();
    setShowScrollToBottom(!followEnd);
    // Environment identity is part of the scroll session too.
  }, [activeThreadKey]);

  useEffect(() => {
    if (!paneFocused || !activeThread?.id || terminalUiState.terminalOpen) return;
    if (
      inSplitPane &&
      document.activeElement?.closest("[data-split-pane]")?.getAttribute("data-split-pane") ===
        routeThreadKey
    )
      return;
    const frame = window.requestAnimationFrame(() => {
      // A double click on the chat's row opens the chat and then its name for editing.
      if (document.activeElement?.closest("[data-chat-title-input], [data-subagent-steps]")) return;
      focusComposerStable();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [
    paneFocused,
    activeThread?.id,
    focusComposerStable,
    routeThreadKey,
    inSplitPane,
    terminalUiState.terminalOpen,
  ]);

  // Tabbing back into the app lands focus wherever it last was, often the right panel or the
  // body. Put it in the composer unless something that takes typing already holds it. The
  // drawer terminal owns keyboard input while it is open, so it opts out here; a right panel
  // terminal is a surface and is recognized by the predicate instead. Mobile is left alone so
  // returning to the app does not raise the keyboard.
  useEffect(() => {
    if (!paneFocused || !activeThread?.id || terminalUiState.terminalOpen || isMobileViewport)
      return;
    let frame: number | null = null;
    let pressed: number | null = null;
    let waitingForRelease = false;
    const refocus = () => {
      // A full-screen app owns the page; refocusing the composer would close it.
      if (document.querySelector("[data-mcp-app-fullscreen]") !== null) return;
      if (shouldRefocusComposerOnWindowFocus(document.activeElement, document.getSelection()))
        focusComposerStable();
    };
    const cancel = () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = null;
      pressed = null;
      waitingForRelease = false;
    };
    const onPress = (event: PointerEvent) => {
      if (event.isPrimary && event.button === 0) pressed = event.pointerId;
    };
    const onRelease = (event: PointerEvent) => {
      if (event.pointerId !== pressed) return;
      pressed = null;
      if (!waitingForRelease) return;
      waitingForRelease = false;
      refocus();
    };
    const onWindowFocus = () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      waitingForRelease = false;
      // The element that held focus receives it again after the window's own event, and the
      // composer ignores that same frame so a restored focus does not lift a scroll-collapsed
      // composer. Wait one more frame so this focus counts as a request to expand it.
      frame = window.requestAnimationFrame(() => {
        frame = window.requestAnimationFrame(() => {
          frame = null;
          // The click that activated the window can still turn into a text selection.
          if (pressed !== null) waitingForRelease = true;
          else refocus();
        });
      });
    };
    window.addEventListener("focus", onWindowFocus);
    window.addEventListener("blur", cancel);
    window.addEventListener("pointerdown", onPress, true);
    window.addEventListener("pointerup", onRelease, true);
    window.addEventListener("pointercancel", cancel, true);
    return () => {
      window.removeEventListener("focus", onWindowFocus);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("pointerdown", onPress, true);
      window.removeEventListener("pointerup", onRelease, true);
      window.removeEventListener("pointercancel", cancel, true);
      cancel();
    };
  }, [
    paneFocused,
    activeThread?.id,
    focusComposerStable,
    isMobileViewport,
    terminalUiState.terminalOpen,
  ]);

  useEffect(() => {
    if (!activeThread?.id || activeMessageCount === 0 || optimisticUserMessages.length === 0)
      return;
    const serverAcknowledgedUserMessageIds = deriveServerAcknowledgedUserMessageIds({
      visibleTurnItems: serverVisibleTurnItems,
      runs: serverProjection?.runs ?? [],
      messages: serverProjection?.messages ?? [],
    });
    const removedMessages = optimisticUserMessages.filter((message) =>
      serverAcknowledgedUserMessageIds.has(message.id),
    );
    if (removedMessages.length === 0) {
      return;
    }
    const timer = window.setTimeout(() => {
      setOptimisticUserMessages((existing) =>
        existing.filter((message) => !serverAcknowledgedUserMessageIds.has(message.id)),
      );
    }, 0);
    for (const removedMessage of removedMessages) {
      const previewUrls = previewUrlsToHandOff(removedMessage);
      if (previewUrls.some((url) => url !== undefined)) {
        handoffAttachmentPreviewsStable(removedMessage.id, previewUrls);
        continue;
      }
      revokeUserMessagePreviewUrls(removedMessage);
    }
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    activeMessageCount,
    activeThread?.id,
    serverProjection?.messages,
    serverProjection?.runs,
    serverVisibleTurnItems,
    handoffAttachmentPreviewsStable,
    optimisticUserMessages,
    setOptimisticUserMessages,
  ]);

  // A message put back into the composer because nothing confirmed it leaves again once the chat
  // shows that it arrived. Before the composer's own effects: they copy an open question's answer
  // over the draft, and its pictures would stay.
  const dropDeliveredDraft = useStableCallback(() => {
    for (const [id, notice] of unconfirmedMessageNotices) {
      if (notice.threadKey !== routeThreadKey || !isDeliveredMessage(id)) continue;
      unconfirmedMessageNotices.delete(id);
      toastManager.close(notice.toastId);
      settleSentDraft(id, "confirmed");
    }
    discardDeliveredSentParts(composerDraftTarget, isDeliveredMessage);
    const messageId = readRestoredSentDraft(composerDraftTarget)?.messageId;
    if (messageId === undefined || !isDeliveredMessage(messageId)) return;
    if (unconfirmedSendRef.current?.messageId === messageId) unconfirmedSendRef.current = null;
    toastManager.close(unconfirmedSendToastId(routeThreadKey));
    // An open question's answer is what the composer shows then.
    if (!discardDeliveredSentDraft(composerDraftTarget) || activePendingUserInput) return;
    promptRef.current = "";
    composerRef.current?.resetCursorState();
  });
  useLayoutEffect(dropDeliveredDraft, [
    composerDraftTarget,
    dropDeliveredDraft,
    routeThreadKey,
    serverMessages,
  ]);

  // Keyed on the thread, not the draft: a draft's promotion to its server
  // route keeps this instance and drops `draftId`, and the send it is still
  // dispatching must survive that swap. A kept view shown again re-runs its
  // effects with its state intact, and must not drop the send it shows.
  const shownThreadIdRef = useRef(threadId);
  useEffect(() => {
    if (shownThreadIdRef.current === threadId) return;
    shownThreadIdRef.current = threadId;
    resetLocalDispatch();
    setExpandedImage(null);
    setPendingServerThreadEnvMode(null);
    setPendingServerThreadBranch(undefined);
  }, [resetLocalDispatch, threadId]);

  const closeExpandedImage = () => {
    setExpandedImage(null);
  };
  const closeExpandedImageStable = useStableCallback(closeExpandedImage);

  const activeWorktreePath = activeThread?.worktreePath ?? null;
  const derivedEnvMode: DraftThreadEnvMode = resolveEffectiveEnvMode({
    activeWorktreePath,
    hasServerThread: isServerThread,
    draftThreadEnvMode: isLocalDraftThread ? draftThread?.envMode : undefined,
    preparingWorktree: isPreparingWorktree,
  });
  const canOverrideServerThreadEnvMode = Boolean(
    isServerThread &&
    activeThread &&
    activeMessageCount === 0 &&
    activeThread.worktreePath === null &&
    !envLocked,
  );
  const envMode: DraftThreadEnvMode = canOverrideServerThreadEnvMode
    ? (pendingServerThreadEnvMode ?? draftThread?.envMode ?? derivedEnvMode)
    : derivedEnvMode;
  const activeThreadBranch =
    canOverrideServerThreadEnvMode && pendingServerThreadBranch !== undefined
      ? pendingServerThreadBranch
      : (activeThread?.branch ?? null);
  const startFromOrigin = isLocalDraftThread
    ? (draftThread?.startFromOrigin ?? false)
    : canOverrideServerThreadEnvMode
      ? (pendingServerThreadStartFromOriginByThreadId[activeThread?.id ?? ""] ??
        activeProjectSettings.settings.newWorktreesStartFromOrigin)
      : false;
  const sendEnvMode = resolveSendEnvMode({
    requestedEnvMode: envMode,
    isGitRepo,
  });
  const localCheckoutBranchMismatch = useMemo(
    () =>
      isServerThread
        ? resolveLocalCheckoutBranchMismatch({
            effectiveEnvMode: envMode,
            activeWorktreePath,
            activeThreadBranch,
            currentGitBranch: gitStatusQuery.data?.refName ?? null,
          })
        : null,
    [activeThreadBranch, activeWorktreePath, envMode, gitStatusQuery.data?.refName, isServerThread],
  );
  const publishComposerOverlayHeight = (height: number) => {
    const nextHeight = Math.ceil(height);
    if (nextHeight <= 0) return;
    const isResting = overlayComposerIsResting({
      composerMounted: composerMountedRef.current,
      composerReportedResting: composerRestingRef.current,
    });
    const modelStrip = composerOverlayElement?.querySelector<HTMLElement>(
      '[data-composer-model-strip="true"]',
    );
    // The model-only strip disappears on expansion; counting it again would
    // add 32px of timeline padding as soon as the empty composer collapses.
    const restingOnlyHeight =
      modelStrip && isResting
        ? Math.max(
            0,
            modelStrip.offsetHeight + Number.parseFloat(getComputedStyle(modelStrip).marginTop),
          )
        : 0;
    const nextInset = resolveComposerTimelineInset({
      currentInset: composerTimelineInsetRef.current,
      overlayHeight: nextHeight,
      isResting,
      restingOnlyHeight,
    });
    lastComposerSpace.inset = nextInset;
    const previousInset = composerTimelineInsetRef.current;
    if (previousInset !== nextInset) {
      composerTimelineInsetRef.current = nextInset;
      setComposerTimelineInset(nextInset);
      if (
        legendListRef.current &&
        shouldFollowTimelineInsetGrowth({
          previousInset,
          nextInset,
          mode: timelineScrollModeRef.current,
          atEnd: isAtEndRef.current,
        })
      ) {
        scrollToEndStable();
      }
    }
    const mainSurface = composerOverlayElement?.querySelector<HTMLElement>(
      '[data-chat-composer-main-surface="true"]',
    );
    const button = scrollToEndButtonRef.current;
    const clearance =
      composerOverlayElement && mainSurface && button
        ? resolveScrollToEndClearance({
            overlayHeight: nextHeight,
            mainSurfaceTop: mainSurface.getBoundingClientRect().top,
            button: button.getBoundingClientRect(),
            attachments: Array.from(
              composerOverlayElement.querySelectorAll<HTMLElement>(
                '[data-composer-banner-surface="attached"]',
              ),
              (element) => element.getBoundingClientRect(),
            ),
          })
        : nextHeight;
    lastComposerSpace.clearance = clearance;
    setScrollToEndClearance(clearance);
    // The transcript's fade (index.css) follows the overlay. Read geometry
    // first and leave the existing style alone when its height is unchanged.
    const style = composerOverlayElement?.parentElement?.style;
    const floor = `${nextHeight}px`;
    if (style && style.getPropertyValue("--chat-composer-floor") !== floor) {
      style.setProperty("--chat-composer-floor", floor);
    }
  };
  const publishComposerOverlayHeightStable = useStableCallback(publishComposerOverlayHeight);
  // The composer reports its resting flag from a layout effect, which runs
  // before this component's own layout effects and before any resize
  // observation, so every measurement below sees the flag for its layout.
  // Only the flag is stored here: the stored height still belongs to the
  // previous layout, and the composer publishes the new layout's height
  // itself once it has measured it.
  const onComposerRestingChange = (resting: boolean) => {
    composerRestingRef.current = resting;
  };
  const onComposerRestingChangeStable = useStableCallback(onComposerRestingChange);
  // Reset the reservation when a different chat or status bar owns the
  // overlay. The next layout effect measures after those refs are current.
  useLayoutEffect(() => {
    composerMountedRef.current = composerMounted;
    composerTimelineInsetRef.current = 0;
  }, [activeThreadKey, composerMounted, composerOverlayElement]);

  useLayoutEffect(() => {
    if (!composerOverlayElement) return;

    const updateHeight = () => {
      publishComposerOverlayHeightStable(composerOverlayElement.getBoundingClientRect().height);
      setComposerMeasured(true);
    };

    updateHeight();
    return observeResize(composerOverlayElement, updateHeight);
  }, [
    activeThreadKey,
    composerMounted,
    composerOverlayElement,
    publishComposerOverlayHeightStable,
    showScrollToBottom,
    // The button grows with the count of new messages, and may then reach a side tab.
    newTimelineMessageCount,
  ]);
  const openPanelPullRequestUrl = useOpenPanelPullRequestUrl(activeThreadRef);
  const activeThreadReferenceCopyTarget = useMemo(
    () =>
      activeThreadId === null || !isServerThread
        ? null
        : resolveThreadReferenceCopyTarget({
            threadId: activeThreadId,
            openPanelPullRequestUrl,
            pullRequests: activeThread?.pullRequests,
            linkedPullRequestUrl: linkedThreadPullRequest?.url ?? null,
          }),
    [
      activeThreadId,
      isServerThread,
      activeThread?.pullRequests,
      linkedThreadPullRequest?.url,
      openPanelPullRequestUrl,
    ],
  );
  const copyActiveThreadReference = () => {
    const target = activeThreadReferenceCopyTarget;
    if (target === null) return;
    void writeTextToClipboard(target.value, target.clipboardTarget).then(
      (didCopy) => {
        if (!didCopy) return;
        toastManager.add({
          type: "success",
          title: target.successTitle,
          description:
            target.kind === "pull-request"
              ? privateNameNow("PR", target.value, target.value)
              : target.value,
        });
      },
      (error) => {
        console.error(error);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: target.failureTitle,
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      },
    );
  };
  const copyActiveThreadReferenceStable = useStableCallback(copyActiveThreadReference);
  const pullRequestPanelTarget = activeThread
    ? threadPullRequestPanelTarget({
        projectId: activeThread.projectId,
        pullRequests: visiblePullRequests,
        linkedPullRequest: linkedThreadPullRequest,
        branchPullRequest: activeThreadShell?.branchPullRequest ?? activeThread.branchPullRequest,
      })
    : null;
  const addPullRequestSurface = () => {
    if (!supportsPullRequests || activeThreadRef === null || pullRequestPanelTarget === null)
      return;
    useRightPanelStore.getState().openPullRequest(activeThreadRef, pullRequestPanelTarget);
  };
  const addPullRequestSurfaceStable = useStableCallback(addPullRequestSurface);
  const pullRequestSurfaceAvailable = supportsPullRequests && pullRequestPanelTarget !== null;
  const supportsSettlement = serverConfig?.environment.capabilities.threadSettlement === true;
  const supportsSnooze = serverConfig?.environment.capabilities.threadSnooze === true;
  const supportsPinning = serverConfig?.environment.capabilities.threadPinning === true;
  const activeThreadPinned = supportsPinning && activeThreadShell?.pinnedAt != null;
  const snoozedUntil = supportsSnooze ? activeThreadShell?.snoozedUntil : null;
  const limitResetAt = serverRuntime?.usageLimitResetAt;
  const wakeDeadlines = useMemo(
    () => [snoozedUntil, limitResetAt].flatMap((at) => (at ? [Date.parse(at)] : [])),
    [snoozedUntil, limitResetAt],
  );
  const deadlineClock = useDeadlineClock(wakeDeadlines);
  const snoozeNow = new Date(deadlineClock).toISOString();
  const activeThreadSnoozed =
    activeThreadShell !== null &&
    supportsSnooze &&
    effectiveSnoozed(activeThreadShell, { now: snoozeNow });
  const activeThreadWokeAt =
    activeThreadShell !== null && supportsSnooze
      ? threadWokeAt(activeThreadShell, { now: snoozeNow })
      : null;
  const acknowledgeThreadWoke = useAcknowledgeThreadWoke();
  const acknowledgeActiveThreadWoke = () => {
    if (activeThreadRef === null || activeThreadWokeAt === null) return;
    acknowledgeThreadWoke(activeThreadRef, activeThreadWokeAt);
  };
  const acknowledgeActiveThreadWokeStable = useStableCallback(acknowledgeActiveThreadWoke);
  // Mirror of the sidebar's Woke pill for the open thread. Same watermark as
  // the sidebar, so an acknowledgement from any device hides it.
  const activeThreadLocalVisitedAt = useUiStateStore((store) =>
    activeThreadKey === null ? undefined : store.threadLastVisitedAtById[activeThreadKey],
  );
  const activeThreadLastVisitedAt = resolveThreadLastVisitedAt(
    activeThreadShell?.lastVisitedAt,
    activeThreadLocalVisitedAt,
  );
  const activeThreadWokeVisible = useMemo(() => {
    if (activeThreadWokeAt === null) return false;
    if (activeThreadShell?.settledOverride === "settled") return false;
    const wokeAtMs = Date.parse(activeThreadWokeAt);
    if (Number.isNaN(wokeAtMs)) return false;
    // Having the thread open counts as a visit at completedAt (the effect
    // above stamps it); folding that floor in here keeps a completion-
    // triggered wake from flashing a banner for one frame before the stamp
    // lands. An unparseable stored visit counts as never-visited: corrupt
    // data must not eat the wake signal.
    const storedVisitMs = activeThreadLastVisitedAt ? Date.parse(activeThreadLastVisitedAt) : NaN;
    const completedAtMs = activeLatestRun?.completedAt
      ? Date.parse(activeLatestRun.completedAt)
      : NaN;
    const lastVisitedMs = Math.max(
      Number.isNaN(storedVisitMs) ? -Infinity : storedVisitMs,
      Number.isNaN(completedAtMs) ? -Infinity : completedAtMs,
    );
    return lastVisitedMs < wokeAtMs;
  }, [
    activeLatestRun?.completedAt,
    activeThreadLastVisitedAt,
    activeThreadShell,
    activeThreadWokeAt,
  ]);
  // The server's own word: the chat list hides a chat as archived while it is still being deleted.
  const archivedAt = serverProjection?.thread.archivedAt ?? null;
  const activeThreadArchivedAt = archivedAt === null ? null : DateTime.formatIso(archivedAt);
  const activeThreadSettled =
    supportsSettlement && activeThreadShell?.settledOverride === "settled";
  const unsettleThreadMutation = useOrchestrationCommand(threadEnvironment.unsettle, {
    reportFailure: false,
  });
  // Keyed by thread, not a boolean: the pending state must follow the thread
  // it belongs to across navigation, and a request resolving for thread A
  // must never clear (or re-enable) thread B's button.
  const [unsettlingThreadKey, setUnsettlingThreadKey] = useState<string | null>(null);
  const isUnsettling = unsettlingThreadKey !== null && unsettlingThreadKey === activeThreadKey;
  const handleUnsettleActiveThread = async () => {
    if (
      !activeThreadRef ||
      !readEnvironmentScope(activeThreadRef.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const threadKey = scopedThreadKey(activeThreadRef);
    setUnsettlingThreadKey(threadKey);
    try {
      const result = await unsettleThreadMutation({
        environmentId: activeThreadRef.environmentId,
        input: { threadId: activeThreadRef.threadId, reason: "user" },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not un-settle chat",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    } finally {
      setUnsettlingThreadKey((current) => (current === threadKey ? null : current));
    }
  };
  const handleUnsettleActiveThreadStable = useStableCallback(handleUnsettleActiveThread);
  const [unarchivingThreadKey, setUnarchivingThreadKey] = useState<string | null>(null);
  const isUnarchiving = unarchivingThreadKey !== null && unarchivingThreadKey === activeThreadKey;
  const handleUnarchiveActiveThread = async () => {
    if (!activeThreadRef || !canOperateThread) return;
    const threadKey = scopedThreadKey(activeThreadRef);
    setUnarchivingThreadKey(threadKey);
    const result = await unarchiveThread(activeThreadRef);
    setUnarchivingThreadKey((current) => (current === threadKey ? null : current));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not unarchive chat",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    }
  };
  const handleUnarchiveActiveThreadStable = useStableCallback(handleUnarchiveActiveThread);
  const unsnoozeThreadMutation = useOrchestrationCommand(threadEnvironment.unsnooze, {
    reportFailure: false,
  });
  const [unsnoozingThreadKey, setUnsnoozingThreadKey] = useState<string | null>(null);
  const isUnsnoozing = unsnoozingThreadKey !== null && unsnoozingThreadKey === activeThreadKey;
  const handleUnsnoozeActiveThread = async () => {
    if (
      !activeThreadRef ||
      !readEnvironmentScope(activeThreadRef.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const threadKey = scopedThreadKey(activeThreadRef);
    setUnsnoozingThreadKey(threadKey);
    try {
      const recovery = activeThreadShell?.limitRecovery;
      const recoveryOwnsSnooze =
        recovery?.snooze === true &&
        recovery.runId === activeThreadShell?.latestRun?.runId &&
        activeThreadShell?.snoozedUntil != null &&
        Date.parse(activeThreadShell.snoozedUntil) === Date.parse(recovery.resetAt);
      const result = recoveryOwnsSnooze
        ? await updateThreadMetadata({
            environmentId: activeThreadRef.environmentId,
            input: {
              threadId: activeThreadRef.threadId,
              limitRecovery: { runId: recovery.runId, resetAt: recovery.resetAt, snooze: false },
            },
          })
        : await unsnoozeThreadMutation({
            environmentId: activeThreadRef.environmentId,
            input: { threadId: activeThreadRef.threadId, reason: "user" },
          });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not wake chat",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    } finally {
      setUnsnoozingThreadKey((current) => (current === threadKey ? null : current));
    }
  };
  const handleUnsnoozeActiveThreadStable = useStableCallback(handleUnsnoozeActiveThread);
  const [isRestoringThreadBranch, setIsRestoringThreadBranch] = useState(false);
  const [branchRestoreConfirmOpen, setBranchRestoreConfirmOpen] = useState(false);
  // Dismissal lives in a module-level set (survives remounts); this tick just
  // forces a re-render so the banner leaves immediately.
  const [, setBranchMismatchDismissTick] = useState(0);
  const activeBranchMismatchKey = branchMismatchKey(
    activeThread?.id ?? null,
    localCheckoutBranchMismatch,
  );
  const showBranchMismatchBanner = useBranchMismatchBanner(
    composerDraftTarget,
    activeBranchMismatchKey,
    isBranchMismatchDismissedForSession(activeBranchMismatchKey),
  );
  const handleSwitchCheckoutToThread = async () => {
    if (!canWriteSourceControl) return;
    if (
      !activeProjectCwd ||
      !activeThread ||
      !localCheckoutBranchMismatch ||
      isRestoringThreadBranch
    ) {
      return;
    }
    setIsRestoringThreadBranch(true);
    const checkoutResult = await switchGitRef({
      environmentId,
      input: {
        cwd: activeProjectCwd,
        refName: localCheckoutBranchMismatch.threadBranch,
      },
    });
    if (checkoutResult._tag === "Failure") {
      setIsRestoringThreadBranch(false);
      if (!isAtomCommandInterrupted(checkoutResult)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not switch checkout",
            ...checkoutFailure(
              squashAtomCommandFailure(checkoutResult),
              environmentId,
              activeThread.id,
              router,
            ),
          }),
        );
      }
      return;
    }

    if (!readEnvironmentScope(environmentId, AuthSourceControlWriteScope)) {
      setIsRestoringThreadBranch(false);
      return;
    }
    const nextBranch = checkoutResult.value.refName ?? localCheckoutBranchMismatch.threadBranch;
    if (nextBranch !== activeThread.branch) {
      const updateResult = await updateThreadMetadata({
        environmentId,
        input: { threadId: activeThread.id, branch: nextBranch, worktreePath: null },
      });
      if (updateResult._tag === "Failure") {
        setIsRestoringThreadBranch(false);
        if (!isAtomCommandInterrupted(updateResult)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Checkout switched, but the chat could not be updated",
              description: chatActionErrorMessage(squashAtomCommandFailure(updateResult)),
            }),
          );
        }
        gitStatusQuery.refresh();
        return;
      }
    }
    gitStatusQuery.refresh();
    setIsRestoringThreadBranch(false);
    scheduleComposerFocus();
  };
  // The stack renders items[0] front-most and tucks the rest behind hover, so
  // ordering is priority: system banners, then the branch-mismatch notice,
  // and the informational parked-thread banner last — it must never cover another.
  // Background work (subagent fleets, workflow runs, watch loops, dev servers) can outlive
  // the turn; once it settles, the composer stop button is gone, so this
  // banner is the only visible stop affordance. The interrupt path also
  // accepts a completed run while its provider still has background work.
  // App-owned monitors (monitor_start) wake the agent like its own background
  // work, so they share this line rather than a strip under the title bar.
  const threadMonitors = useThreadMonitors(environmentId, activeThreadId);
  const helperSubagents = serverProjection?.subagents;
  const helperPullRequests = (activeThreadShell ?? activeThread)?.pullRequests;
  const stopHelperSummary = useMemo(
    () =>
      describeThreadHelpers({
        subagents: helperSubagents ?? [],
        monitors: threadMonitors ?? [],
        pullRequests: helperPullRequests ?? [],
      }),
    [helperSubagents, threadMonitors, helperPullRequests],
  );
  const stopThreadMonitor = useAtomCommand(orchestrationEnvironment.stopMonitor, "monitor stop");
  // Turn items keep their identity across token-usage and other projection ticks.
  const serverTurnItems = serverProjection?.turnItems ?? null;
  const derivedSteerWait = useMemo(
    () => (serverTurnItems === null ? null : deriveSteerWait(serverTurnItems)),
    [serverTurnItems],
  );
  const [stableSteerWait, setStableSteerWait] = useState<SteerWait | null>(derivedSteerWait);
  if (!sameSteerWait(stableSteerWait, derivedSteerWait)) {
    setStableSteerWait(derivedSteerWait);
  }
  const steerWait = sameSteerWait(stableSteerWait, derivedSteerWait)
    ? stableSteerWait
    : derivedSteerWait;
  const backgroundToolCall = useAtomCommand(orchestrationEnvironment.backgroundToolCall, {
    reportFailure: false,
  });
  const sendSteerNow = async (toolItemIds: ReadonlyArray<TurnItemId>) => {
    if (activeThreadId === null) return;
    const error = await requestSendSteerNow(activeThreadId, toolItemIds, (input) =>
      backgroundToolCall({ environmentId, input }),
    );
    if (error !== undefined) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Couldn't send now",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    }
  };
  const sendSteerNowStable = useStableCallback(sendSteerNow);
  const canStopThreadMonitors = useAtomValue(
    orchestrationEnvironment.stopMonitor.permissionAtom(environmentId),
  );
  const [stoppingMonitorId, setStoppingMonitorId] = useState<string | null>(null);
  const hasActiveThreadShell = activeThreadShell !== null;
  const activeBackgroundTasks = useMemo(() => {
    if (activeThreadId === null) return keep.backgroundTasks([]);
    const tasks = mergeBackgroundTasks(
      // While the chat's history catches up after a reconnect or cold open, trust
      // the live shell instead of reviving finished work from a cached projection.
      threadStatus === "live" || !hasActiveThreadShell ? pendingBackgroundTasks : [],
      activeThreadShell?.pendingBackgroundTasks,
    );
    for (const monitor of threadMonitors ?? []) {
      const taskId = `${APP_MONITOR_TASK_PREFIX}${monitor.monitorId}`;
      tasks.set(taskId, {
        kind: "monitor",
        taskId,
        description: monitor.description,
        lastEventAt: monitor.lastEventAt,
        lastEventSummary: monitor.lastEventSummary,
      });
    }
    return keep.backgroundTasks([...tasks.values()]);
  }, [
    activeThreadId,
    activeThreadShell?.pendingBackgroundTasks,
    hasActiveThreadShell,
    keep,
    pendingBackgroundTasks,
    threadMonitors,
    threadStatus,
  ]);
  const composerStopsTurn =
    canInterruptRunningThread &&
    !backgroundLineStopsTurn({
      waitingOnBackgroundWork: waitingOnActiveRun,
      tasks: activeBackgroundTasks,
    });
  const stopMonitors = async (threadId: ThreadId, monitorIds: ReadonlyArray<string>) => {
    const results = await Promise.all(
      monitorIds.map((monitorId) =>
        stopThreadMonitor({ environmentId, input: { threadId, monitorId } }),
      ),
    );
    const stopped = !results.some((result) => result._tag === "Failure");
    setThreadError(threadId, stopped ? null : "Could not stop the monitor. Try again.");
    return stopped;
  };
  // These Stops end work that can't be picked up again and sit beside the list of what is
  // running, so each asks first. Without a dialog host it goes ahead.
  const confirmStop = async (question: string, detail: string) => {
    const confirmation = requestConfirmDialog(`${question}\n${detail}`, {
      variant: "destructive",
    });
    return confirmation === undefined ? true : confirmation;
  };
  const handleStopThreadMonitor = async (monitorId: string, label: string) => {
    if (!activeThread) return;
    if (!(await confirmStop(`Stop monitor “${label}”?`, "The job it runs ends with it."))) return;
    setStoppingMonitorId(monitorId);
    await stopMonitors(activeThread.id, [monitorId]);
    setStoppingMonitorId((current) => (current === monitorId ? null : current));
  };
  const handleStopThreadMonitorStable = useStableCallback(handleStopThreadMonitor);
  const [stoppingBackgroundWorkKey, setStoppingBackgroundWorkKey] = useState<string | null>(null);
  const isStoppingBackgroundWork =
    stoppingBackgroundWorkKey === `${environmentId}:${activeThreadId}`;
  const handleStopBackgroundWork = async () => {
    if (!activeThread || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return;
    if (
      !(await confirmStop(
        "Stop all background work?",
        "Every subagent and monitor still running in this chat stops.",
      ))
    )
      return;
    const requestKey = `${environmentId}:${activeThread.id}`;
    setStoppingBackgroundWorkKey(requestKey);
    // A settled thread's Stop reaches app-owned monitors only through a run,
    // and a thread with nothing else running has none to interrupt.
    let monitorsStopped = true;
    if (canStopThreadMonitors && (threadMonitors?.length ?? 0) > 0) {
      monitorsStopped = await stopMonitors(
        activeThread.id,
        (threadMonitors ?? []).map((monitor) => monitor.monitorId),
      );
    }
    if (!activeBackgroundTasks.some((task) => !task.taskId.startsWith(APP_MONITOR_TASK_PREFIX))) {
      setStoppingBackgroundWorkKey((current) => (current === requestKey ? null : current));
      return;
    }
    const result = await interruptThreadTurn({
      environmentId,
      input: { threadId: activeThread.id },
    });
    // Acceptance does not confirm termination. Allow retry while the provider
    // finishes stopping the tasks or reports a failure.
    setStoppingBackgroundWorkKey((current) => (current === requestKey ? null : current));
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setThreadError(
          activeThread.id,
          error instanceof Error ? error.message : "Could not stop background work.",
        );
      }
    } else if (monitorsStopped) setThreadError(activeThread.id, null);
  };
  const handleStopBackgroundWorkStable = useStableCallback(handleStopBackgroundWork);
  const openThreadRef = (ref: ScopedThreadRef, results?: ReadonlyArray<ScopedThreadRef>) => {
    const target = readThreadShell(ref);
    // A subagent still being set up has no chat to read its lead from.
    if (target === null && activeThreadRef !== null) rememberSubagentLead(ref, activeThreadRef);
    if (openQuestThread({ ...ref, title: target?.title ?? "Chat" })) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
      ...(results && results.length > 1
        ? { state: resultWalkState(ref, results, activeThreadRef) }
        : {}),
    });
  };
  const onOpenRelatedThreadStable = useStableCallback(
    (threadId: ThreadId, results?: ReadonlyArray<ScopedThreadRef>) =>
      openThreadRef(resolveRelatedThreadRef(environmentId, serverProjection, threadId), results),
  );
  // The one that asks says where it runs; this chat's loaded turns may not reach back to its start.
  const openAskingThread = useStableCallback(
    (child: { environmentId: EnvironmentId; id: ThreadId }) =>
      openThreadRef(scopeThreadRef(child.environmentId, child.id)),
  );
  const childThreadInputs = useChildThreadInputs(activeThreadRef);
  const childInputBannerItem = useMemo<ComposerBannerStackItem | null>(() => {
    const first = childThreadInputs[0];
    const parentAwaitingUser =
      activePendingApproval || activePendingUserInput || activeThreadShell?.hasPendingUserInput;
    if (!first || parentAwaitingUser) return null;
    return {
      id: `child-input:${first.id}`,
      variant: "info",
      priority: "activity",
      icon: first.hasPendingApprovals ? <ShieldQuestionIcon /> : <MessageCircleIcon />,
      title: childThreadInputsTitle(childThreadInputs),
      description: childThreadInputs.map((child, index) => (
        <Fragment key={child.id}>
          {index > 0 ? " " : null}
          <span className="whitespace-nowrap">
            <InlineButton tone="muted" onClick={() => openAskingThread(child)}>
              {privateLabel("Chat", child.id, child.title)}
            </InlineButton>
            {index < childThreadInputs.length - 1 ? "," : null}
          </span>
        </Fragment>
      )),
      actions: (
        <Button size="xs" variant="ghost" onClick={() => openAskingThread(first)}>
          {first.hasPendingApprovals ? "Open approval" : "Open question"}
        </Button>
      ),
    };
  }, [
    childThreadInputs,
    activePendingApproval,
    activePendingUserInput,
    activeThreadShell?.hasPendingUserInput,
    openAskingThread,
    privateLabel,
  ]);

  // An agent may go on after it asked for a key, which leaves the card far above.
  const awaitedRequestId = activeThreadShell?.source.pendingRuntimeRequest?.id;
  const awaitedSecretId =
    serverProjection !== null && awaitedRequestId?.startsWith(SECRET_REQUEST_TURN_ITEM_ID_PREFIX)
      ? TurnItemId.make(awaitedRequestId)
      : null;
  const awaitedSecretHidden = useSecretRequestHidden(awaitedSecretId);
  const awaitedSecretLabel = useMemo(() => {
    if (!awaitedSecretHidden) return undefined;
    const asked = serverVisibleTurnItems.findLast((row) => row.item.id === awaitedSecretId)?.item;
    // An older part of the chat may not be loaded yet.
    if (asked?.type !== "secret_request") return undefined;
    return secretRequestApproval(asked, "chat")?.heading ?? asked.label;
  }, [awaitedSecretHidden, awaitedSecretId, serverVisibleTurnItems]);
  const secretRequestBannerItem = useMemo<ComposerBannerStackItem | null>(
    () =>
      awaitedSecretId === null || !awaitedSecretHidden
        ? null
        : {
            id: `secret-request:${awaitedSecretId}`,
            variant: "info",
            priority: "activity",
            icon: <KeyRoundIcon />,
            title: "Needs a key",
            description: awaitedSecretLabel,
            actions: (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  focusSecretRequestWhenSeen(awaitedSecretId);
                  setMediaJump({
                    item: { sourceItemId: awaitedSecretId },
                    sequence: ++mediaJumpSequence.current,
                    threadKey: activeThreadKey,
                    highlight: true,
                  });
                }}
              >
                Show
              </Button>
            ),
          },
    [activeThreadKey, awaitedSecretHidden, awaitedSecretId, awaitedSecretLabel],
  );

  // Commands such as /compact and /goal clear run as their own turn. The draft
  // and its attachments stay local.
  const sendStandaloneCommand = async (text: string, failureMessage: string) => {
    if (!activeThread || !clientSettingsHydrated || isSendInFlight()) return;
    const context = composerRef.current?.getSendContext();
    if (!context?.providerAvailable) return;

    const threadId = activeThread.id;
    const draftFingerprint = `standalone-command:${text}`;
    const { commandId, messageId } = idsForSend(
      unconfirmedSendRef.current,
      draftFingerprint,
      () => ({
        commandId: CommandId.make(randomUUID()),
        messageId: newMessageId(),
      }),
    );
    unconfirmedSendRef.current = null;
    toastManager.close(unconfirmedSendToastId(routeThreadKey));
    const createdAt = new Date().toISOString();
    const { send, settle } = claimSend();
    try {
      beginLocalDispatch({ messageId });
      setThreadError(threadId, null);
      setOptimisticUserMessages((messages) => [
        ...messages,
        {
          id: messageId,
          role: "user",
          text,
          runId: null,
          createdAt,
          updatedAt: createdAt,
          streaming: false,
        },
      ]);
      scrollToEnd();
      const settingsRequest = persistThreadSettingsForNextTurn({
        threadId,
        createdAt,
        ...(localCheckoutBranchMismatch
          ? { branch: localCheckoutBranchMismatch.currentBranch }
          : {}),
        runtimeMode,
        interactionMode: context.interactionMode,
      });
      const settingsResult = await settle(settingsRequest);
      if (settingsResult._tag === "Success") {
        // The start now belongs to the session it dispatches on.
        send.generation = connectedGeneration(readSendConnection()) ?? send.generation;
      }
      const result =
        settingsResult._tag === "Failure"
          ? settingsResult
          : await settle(
              startThreadTurn({
                environmentId,
                input: {
                  commandId,
                  threadId,
                  message: { messageId, role: "user", text, attachments: [] },
                  runtimeMode,
                  interactionMode: context.interactionMode,
                  createdAt,
                },
              }),
            );
      if (result._tag === "Failure") {
        setOptimisticUserMessages((messages) =>
          messages.filter((message) => message.id !== messageId),
        );
        if (isUnconfirmedSendFailure(result)) {
          unconfirmedSendRef.current = { commandId, messageId, draftFingerprint };
          const unconfirmedError = isAtomCommandInterrupted(result)
            ? null
            : squashAtomCommandFailure(result);
          const unconfirmedToastId = unconfirmedSendToastId(routeThreadKey);
          toastManager.add({
            ...stackedThreadToast({
              type: "warning",
              title: "Message may not have been sent",
              description: `${
                unconfirmedError instanceof Error
                  ? unconfirmedError.message
                  : "The connection dropped before it was confirmed."
              } Trying again won't send it twice if it already arrived.`,
              timeout: 0,
              actionProps: {
                children: "Try again",
                onClick: () => {
                  if (currentRouteThreadKeyRef.current !== routeThreadKey) {
                    toastManager.update(unconfirmedToastId, {
                      description: "Open the chat it came from, then try again.",
                    });
                    return;
                  }
                  toastManager.close(unconfirmedToastId);
                  void sendStandaloneCommandStable(text, failureMessage);
                },
              },
            }),
            id: unconfirmedToastId,
          });
        } else {
          const error = squashAtomCommandFailure(result);
          setThreadError(threadId, error instanceof Error ? error.message : failureMessage);
        }
      } else {
        clearUsageLimitsFor(routeThreadKey);
      }
    } finally {
      resetLocalDispatch(messageId);
      releaseSend(send);
    }
  };
  const sendStandaloneCommandStable = useStableCallback(sendStandaloneCommand);
  // Settings > Agents token use High: the agent's stages, time left and short updates. The
  // server sends it only at High and only while the chat works.
  const activeThreadTitle = activeThread?.title ?? "";
  const liveProgressBannerItem = useMemo<ComposerBannerStackEntry | null>(() => {
    if (
      activeThreadId === null ||
      activeLiveProgress === undefined ||
      activeConnectionWorkStatus !== null
    )
      return null;
    return {
      id: `live-progress:${activeThreadId}`,
      variant: "default",
      priority: "activity",
      content: (
        <LiveProgressPanel progress={activeLiveProgress} fallbackTitle={activeThreadTitle} />
      ),
    };
  }, [activeConnectionWorkStatus, activeLiveProgress, activeThreadId, activeThreadTitle]);
  // A native /goal keeps the agent working across turns. Stop pauses a Codex
  // goal; once the thread is idle the row offers the native follow-ups.
  const rawActiveGoal = activeThreadShell?.goal ?? null;
  const activeGoal = useMemo(() => keep.goal(rawActiveGoal), [keep, rawActiveGoal]);
  const goalBannerItem = useMemo<ComposerBannerStackItem | null>(() => {
    if (activeThreadId === null || activeGoal === null) return null;
    const presentation = presentProviderGoal(activeGoal, isWorking);
    return {
      id: `goal:${activeThreadId}`,
      variant: "default",
      priority: "activity",
      icon: <TargetIcon />,
      // Usage stays in the title so a long objective cannot clip it.
      title:
        presentation.usage === null
          ? presentation.title
          : `${presentation.title} · ${presentation.usage}`,
      description: presentation.objective,
      actions: isWorking ? undefined : (
        <>
          {presentation.canResume ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                void sendStandaloneCommandStable("/goal resume", "Could not resume goal.")
              }
            >
              Resume
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            onClick={() => void sendStandaloneCommandStable("/goal clear", "Could not clear goal.")}
          >
            Clear
          </Button>
        </>
      ),
    };
  }, [activeGoal, activeThreadId, isWorking, sendStandaloneCommandStable]);

  const progressMinute = useNowMinuteMs(
    activeThreadShell?.source.antigravityCommandQuietSince != null ||
      (!isWorking && activeBackgroundTasks.length > 0),
  );
  const quietCommandMinutes =
    activeEnvironmentConnectionPhase === "connected" &&
    activePendingApproval === null &&
    activePendingUserInput === null
      ? antigravityCommandWaitMinutes(
          activeThreadShell?.source.antigravityCommandQuietSince,
          progressMinute,
        )
      : null;
  const backgroundWorkBannerItem = useMemo<ComposerBannerStackItem | null>(() => {
    if (activeThreadId === null || activeConnectionWorkStatus !== null) return null;
    const warning =
      quietCommandMinutes === null
        ? null
        : {
            variant: "warning" as const,
            icon: <TriangleAlertIcon />,
            title: antigravityCommandWaitMessage(quietCommandMinutes),
          };
    // A single name can also be part of the title or a held message's controls.
    const displayedTasks = privacyMode
      ? activeBackgroundTasks.map((task) =>
          task.kind === "subagent" && task.description
            ? {
                ...task,
                description: privateLabel(
                  "Chat",
                  task.childThreadId ?? task.taskId,
                  task.description,
                ),
              }
            : task,
        )
      : activeBackgroundTasks;
    const presentation = presentPendingBackgroundWork(displayedTasks, {
      leadWorking: isWorking,
    });
    if (presentation === null) {
      return warning === null
        ? null
        : { id: `background-work:${activeThreadId}`, priority: "activity", ...warning };
    }
    const bannerStops = resolveBackgroundWorkBannerStops({
      items: presentation.items,
      isWorking: isWorking || composerStopsTurn,
    });
    const onlyHeld =
      presentation.items.length === 1 && presentation.items[0]?.held !== undefined
        ? presentation.items[0]
        : undefined;
    const progress =
      warning ||
      // Only paused or held subagents: the list names each with its own time.
      !presentation.running ||
      isWorking ||
      activePendingApproval ||
      activePendingUserInput ||
      activeRuntime?.activeRunId != null ||
      activeRuntime?.status === "failed" ||
      activeThreadShell?.pendingSubagentRequest
        ? null
        : waitingChatProgress(
            activeBackgroundTasks,
            progressMinute,
            clockTimeCallback(timestampFormat),
          );
    const watched = progress?.taskId
      ? threadMonitors?.find(
          (monitor) => `${APP_MONITOR_TASK_PREFIX}${monitor.monitorId}` === progress.taskId,
        )
      : undefined;
    const titleRowMonitorId = bannerStops.titleRowMonitorId;
    const titleRowMonitorLabel = presentation.items[0]?.label ?? "monitor";
    const details =
      presentation.items.length === 1 && presentation.items[0]?.childThreadId === undefined
        ? []
        : backgroundWorkDetails(
            presentation.items,
            progress?.taskId ?? null,
            canStopThreadMonitors,
          );
    // A lone subagent's name is the link that opens it, so the title leaves it out
    // instead of reading "Waiting on subagent Review Review". Words after the
    // name ("Subagent Review running") follow the link.
    const [soleItem] = presentation.items;
    const linkedName =
      presentation.items.length === 1 &&
      soleItem?.childThreadId !== undefined &&
      soleItem.held === undefined
        ? ` ${soleItem.label}`
        : null;
    const linkedNameAt = linkedName === null ? -1 : presentation.title.lastIndexOf(linkedName);
    const title =
      linkedNameAt === -1 ? presentation.title : presentation.title.slice(0, linkedNameAt);
    const titleTail =
      linkedName === null || linkedNameAt === -1
        ? null
        : presentation.title.slice(linkedNameAt + linkedName.length) || null;
    return {
      id: `background-work:${activeThreadId}`,
      variant: "default",
      priority: "activity",
      // A dev server can run for hours after the agent is done, so only work
      // that will wake the agent pulses.
      icon: (
        <span
          className={cn(
            "size-1.5 rounded-full bg-foreground",
            presentation.waiting && "animate-status-pulse",
          )}
          aria-hidden="true"
        />
      ),
      title:
        watched && progress ? (
          <>
            {progress.team === null ? null : `${progress.team} · `}
            <Popover>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    className="max-w-full truncate text-left text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
              >
                {progress.watching}
              </PopoverTrigger>
              <PopoverPopup>
                {watched.lastEventAt && (
                  <time dateTime={watched.lastEventAt}>
                    {new Date(watched.lastEventAt).toLocaleString()}
                  </time>
                )}
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-xs">
                  {watched.output?.trimEnd().split("\n").slice(-20).join("\n") || "No output yet"}
                </pre>
              </PopoverPopup>
            </Popover>
          </>
        ) : (
          (progress?.line ?? title)
        ),
      description:
        details.length === 0
          ? undefined
          : details.map(({ item, label }, index) => {
              const childThreadId = item.childThreadId;
              // The watched monitor's stop square stands behind the title, not in the list.
              const separator = label !== null && index < details.length - 1 ? "," : null;
              const monitorId = item.taskId.startsWith(APP_MONITOR_TASK_PREFIX)
                ? item.taskId.slice(APP_MONITOR_TASK_PREFIX.length)
                : null;
              return (
                <Fragment key={item.taskId}>
                  {index > 0 ? " " : null}
                  {item.held !== undefined ? (
                    <span className="inline-flex items-center gap-0.5">
                      <InlineButton
                        tone="muted"
                        aria-label={`Open subagent ${item.label}`}
                        onClick={() =>
                          childThreadId !== undefined && onOpenRelatedThreadStable(childThreadId)
                        }
                      >
                        {formatPendingBackgroundWorkItem(item)}
                      </InlineButton>
                      {onlyHeld === undefined ? (
                        <HeldBackgroundWorkActions environmentId={environmentId} item={item} />
                      ) : null}
                      {separator}
                    </span>
                  ) : monitorId !== null && canStopThreadMonitors ? (
                    <span className="inline-flex items-center gap-0.5 whitespace-nowrap">
                      {label}
                      <Button
                        variant="ghost"
                        size="icon-tiny"
                        aria-label={`Stop monitor: ${item.label}`}
                        disabled={stoppingMonitorId !== null}
                        onClick={() => void handleStopThreadMonitorStable(monitorId, item.label)}
                      >
                        <SquareIcon />
                      </Button>
                      {separator}
                    </span>
                  ) : childThreadId === undefined ? (
                    <>
                      {item.label}
                      {separator}
                    </>
                  ) : (
                    <span className="whitespace-nowrap">
                      <InlineButton
                        tone="muted"
                        aria-label={`Open subagent ${item.label}`}
                        onClick={() => onOpenRelatedThreadStable(childThreadId)}
                      >
                        {item.label}
                      </InlineButton>
                      {separator}
                      {titleTail}
                    </span>
                  )}
                </Fragment>
              );
            }),
      ...warning,
      // While the agent works, the composer's Stop covers the turn. A lone
      // app monitor is the exception: its own square stays on this row,
      // because the banner Stop would interrupt the agent.
      actions:
        onlyHeld !== undefined ? (
          <HeldBackgroundWorkActions environmentId={environmentId} item={onlyHeld} />
        ) : titleRowMonitorId !== null && canStopThreadMonitors ? (
          <Button
            variant="ghost"
            size="icon-tiny"
            aria-label={`Stop monitor: ${titleRowMonitorLabel}`}
            disabled={stoppingMonitorId !== null}
            onClick={() =>
              void handleStopThreadMonitorStable(titleRowMonitorId, titleRowMonitorLabel)
            }
          >
            <SquareIcon />
          </Button>
        ) : bannerStops.showBannerStop ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={!canOperateThread || isStoppingBackgroundWork}
            onClick={() => void handleStopBackgroundWorkStable()}
          >
            {isStoppingBackgroundWork ? "Stopping…" : "Stop"}
          </Button>
        ) : undefined,
    };
  }, [
    activeBackgroundTasks,
    activeConnectionWorkStatus,
    activeThreadId,
    environmentId,
    composerStopsTurn,
    canOperateThread,
    canStopThreadMonitors,
    handleStopBackgroundWorkStable,
    handleStopThreadMonitorStable,
    isStoppingBackgroundWork,
    isWorking,
    onOpenRelatedThreadStable,
    privacyMode,
    privateLabel,
    quietCommandMinutes,
    stoppingMonitorId,
    activePendingApproval,
    activePendingUserInput,
    activeRuntime?.status,
    activeRuntime?.activeRunId,
    activeThreadShell?.pendingSubagentRequest,
    progressMinute,
    threadMonitors,
    timestampFormat,
  ]);
  // Archived, settled, snoozed, and woke are thread state, not composer actions: each
  // gets one quiet line after the last message instead of a banner. A woken
  // thread announces itself here, not just in the sidebar pill. Dismissing
  // marks the wake as seen (same acknowledgment as the pill); sending a
  // message clears it as a side effect of the send path.
  // Memoized: it is the timeline's list footer, and a new element re-renders that footer.
  const statusLineKind = threadStatusLineKind({
    archivedAt: activeThreadArchivedAt,
    movedAway: movedTo !== undefined,
    snoozed: activeThreadSnoozed,
    settled: activeThreadSettled,
    wokeVisible: activeThreadWokeVisible,
  });
  const statusMinute = useNowMinuteMs(
    statusLineKind === "archived" || statusLineKind === "snoozed" || statusLineKind === "settled",
  );
  const threadStatusLine = useMemo(() => {
    return statusLineKind === "archived" && activeThreadArchivedAt !== null ? (
      <ThreadStatusLine
        icon={<ArchiveIcon />}
        label={`Archived ${formatRelativeTimeLabel(activeThreadArchivedAt, statusMinute)}`}
        actionLabel={isUnarchiving ? "Unarchiving…" : "Unarchive"}
        actionDisabled={!canOperateThread || isUnarchiving}
        onAction={() => void handleUnarchiveActiveThreadStable()}
      />
    ) : statusLineKind === "snoozed" ? (
      <ThreadStatusLine
        icon={<AlarmClockIcon />}
        label={
          activeThreadShell?.snoozedUntil
            ? `Snoozed, ${formatRelativeTimeUntilLabel(activeThreadShell.snoozedUntil, statusMinute)}`
            : "Snoozed"
        }
        actionLabel={isUnsnoozing ? "Waking…" : "Wake now"}
        actionDisabled={!canOperateThread || isUnsnoozing}
        onAction={() => void handleUnsnoozeActiveThreadStable()}
      />
    ) : statusLineKind === "settled" ? (
      <ThreadStatusLine
        icon={<CheckCircle2Icon />}
        label={
          activeThreadShell?.settledAt
            ? `Settled ${formatRelativeTimeLabel(activeThreadShell.settledAt, statusMinute)}`
            : "Settled"
        }
        actionLabel={isUnsettling ? "Un-settling…" : "Un-settle"}
        actionDisabled={!canOperateThread || isUnsettling}
        onAction={() => void handleUnsettleActiveThreadStable()}
      />
    ) : statusLineKind === "woke" ? (
      <ThreadStatusLine
        icon={<AlarmClockIcon />}
        label="Woke from snooze"
        actionLabel="Dismiss"
        onAction={acknowledgeActiveThreadWokeStable}
      />
    ) : null;
  }, [
    acknowledgeActiveThreadWokeStable,
    activeThreadArchivedAt,
    activeThreadShell?.settledAt,
    activeThreadShell?.snoozedUntil,
    canOperateThread,
    handleUnarchiveActiveThreadStable,
    handleUnsettleActiveThreadStable,
    handleUnsnoozeActiveThreadStable,
    isUnarchiving,
    isUnsettling,
    isUnsnoozing,
    statusMinute,
    statusLineKind,
  ]);
  const activeThreadHasCompactableConversation = hasCompactableConversation({
    visibleTurnItems: serverVisibleTurnItems,
    hasMoreHistory: serverThreadHistory.hasMoreHistory,
    latestUserMessageAt: activeThreadShell?.latestUserMessageAt ?? null,
  });
  const pendingHandoff = useMemo(
    () =>
      resolvePendingHandoff(
        serverProjection,
        composerSelectedModelSelection ?? activeThread?.modelSelection,
        providerStatuses,
      ),
    [
      serverProjection,
      composerSelectedModelSelection,
      activeThread?.modelSelection,
      providerStatuses,
    ],
  );
  const compactThreadUnavailable =
    !canOperateThread ||
    !activeThread ||
    !activeThreadHasCompactableConversation ||
    !activeProject ||
    !isServerThread ||
    !manualCompactionProviderAvailable ||
    isWorking ||
    isRevertingCheckpoint ||
    threadDetailLoading ||
    isPreparingWorktree ||
    activeEnvironmentUnavailable ||
    feedbackUploading ||
    pendingApprovals.length > 0 ||
    pendingUserInputs.length > 0 ||
    showPlanFollowUpPrompt;
  const compactDisabled = compactThreadUnavailable;
  const compactDisabledReason = compactDisabled
    ? !canOperateThread
      ? scopesPending
        ? NO_SCOPE_ANSWER_MESSAGE
        : CANNOT_CHANGE_CHATS_MESSAGE
      : !activeProject
        ? "Choose a project before compacting"
        : !manualCompactionProviderAvailable
          ? "Compaction is unavailable for this provider"
          : "Compacting is unavailable right now"
    : null;
  const handleRestoreThreadBranch = () => {
    if (!canWriteSourceControl || !activeProjectCwd || !localCheckoutBranchMismatch) return;
    const branch = localCheckoutBranchMismatch.threadBranch;
    void beforeBranchChange(
      {
        environmentId,
        folder: activeProjectCwd,
        title: `Switch to “${privateNameNow("Branch", branch, branch)}”?`,
      },
      () => {
        if (gitStatusQuery.data?.hasWorkingTreeChanges) setBranchRestoreConfirmOpen(true);
        else void handleSwitchCheckoutToThread();
      },
    );
  };
  const handleRestoreThreadBranchStable = useStableCallback(handleRestoreThreadBranch);
  const feedbackBannerItems = useMemo(
    () =>
      feedbackSubmissions.flatMap((submission) => {
        const item = feedbackBannerItem(submission, () => {
          setFeedbackSubmissionsByThreadKey((current) => ({
            ...current,
            [routeThreadKey]: (current[routeThreadKey] ?? []).filter(
              (entry) => entry.id !== submission.id,
            ),
          }));
        });
        return item ? [item] : [];
      }),
    [feedbackSubmissions, routeThreadKey],
  );
  const usageLimited =
    serverRuntime?.status === "failed" && serverRuntime.lastErrorClass === "usage_limit";
  const limitMinute = useNowMinuteMs(usageLimited);
  const limitRecoveryBanner =
    usageLimited && activeThreadShell?.latestRun
      ? usageLimitRecoveryBannerItem({
          runId: activeThreadShell.latestRun.runId,
          resetAt: serverRuntime.usageLimitResetAt ?? null,
          stoppedAt: activeThreadShell.latestRun.completedAt ?? activeThreadShell.updatedAt,
          recovery: activeThreadShell.limitRecovery ?? null,
          snoozedUntil: activeThreadShell.snoozedUntil,
          timestampFormat,
          nowMs: Math.max(deadlineClock, limitMinute),
          onChange: async (limitRecovery) => {
            const result = await updateThreadMetadata({
              environmentId,
              input: { threadId: activeThreadShell.id, limitRecovery },
            });
            if (result._tag === "Failure") throw squashAtomCommandFailure(result);
          },
          onResumeNow: resumableRunId !== null ? () => onResume() : undefined,
        })
      : null;
  const composerBannerItems = useMemo<ComposerBannerStackEntry[]>(() => {
    const limitRecoveryItems = limitRecoveryBanner === null ? [] : [limitRecoveryBanner];
    const backgroundWorkItems = [
      secretRequestBannerItem,
      childInputBannerItem,
      liveProgressBannerItem,
      goalBannerItem,
      backgroundWorkBannerItem,
    ].filter((item) => item !== null);
    // The user asked for this one, so it leads the notice tier instead of trailing it.
    const usageLimitsItems = usageLimitsBanner === null ? [] : [usageLimitsBanner];
    const projectCloneItems = projectCloneBannerItem === null ? [] : [projectCloneBannerItem];
    if (!localCheckoutBranchMismatch || !showBranchMismatchBanner || !activeBranchMismatchKey) {
      return [
        ...feedbackBannerItems,
        ...limitRecoveryItems,
        ...usageLimitsItems,
        ...projectCloneItems,
        ...systemComposerBannerItems,
        ...backgroundWorkItems,
      ];
    }
    return [
      ...feedbackBannerItems,
      ...limitRecoveryItems,
      ...usageLimitsItems,
      ...projectCloneItems,
      ...systemComposerBannerItems,
      ...backgroundWorkItems,
      {
        id: `branch-mismatch:${activeBranchMismatchKey}`,
        variant: "info",
        compact: true,
        icon: <GitBranchIcon />,
        title: (
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="shrink-0 font-normal text-muted-foreground">Branch was</span>
            <Tooltip>
              <TooltipTrigger
                render={
                  <code className="min-w-0 truncate font-medium text-foreground">
                    {localCheckoutBranchMismatch.threadBranch}
                  </code>
                }
              />
              <TooltipPopup side="top">
                This chat last ran on {localCheckoutBranchMismatch.threadBranch}. Sending will
                continue on {localCheckoutBranchMismatch.currentBranch}.
              </TooltipPopup>
            </Tooltip>
          </span>
        ),
        actions: (
          <Button
            size="xs"
            variant="ghost"
            disabled={!canWriteSourceControl || isRestoringThreadBranch}
            onClick={handleRestoreThreadBranchStable}
          >
            {isRestoringThreadBranch ? "Restoring…" : "Restore branch"}
          </Button>
        ),
        dismissLabel: "Dismiss branch change notice",
        onDismiss: () => {
          dismissBranchMismatchForSession(activeBranchMismatchKey);
          setBranchMismatchDismissTick((tick) => tick + 1);
        },
      },
    ];
  }, [
    activeBranchMismatchKey,
    canWriteSourceControl,
    feedbackBannerItems,
    limitRecoveryBanner,
    handleRestoreThreadBranchStable,
    isRestoringThreadBranch,
    backgroundWorkBannerItem,
    childInputBannerItem,
    goalBannerItem,
    liveProgressBannerItem,
    localCheckoutBranchMismatch,
    projectCloneBannerItem,
    secretRequestBannerItem,
    showBranchMismatchBanner,
    systemComposerBannerItems,
    usageLimitsBanner,
  ]);

  useEffect(() => {
    if (canOverrideServerThreadEnvMode) {
      return;
    }
    setPendingServerThreadEnvMode(null);
    setPendingServerThreadBranch(undefined);
  }, [canOverrideServerThreadEnvMode]);

  useEffect(() => {
    if (!activeThreadId) {
      setTerminalUiLaunchContext(null);
      return;
    }
    setTerminalUiLaunchContext((current) => {
      if (!current) return current;
      if (current.threadId === activeThreadId) return current;
      return null;
    });
  }, [activeThreadId]);

  useEffect(() => {
    if (!activeThreadId || !activeProjectCwd) {
      return;
    }
    setTerminalUiLaunchContext((current) => {
      if (!current || current.threadId !== activeThreadId) {
        return current;
      }
      const settledCwd = projectScriptCwd({
        project: { cwd: activeProjectCwd },
        worktreePath: activeThreadWorktreePath,
      });
      if (
        settledCwd === current.cwd &&
        (activeThreadWorktreePath ?? null) === current.worktreePath
      ) {
        return null;
      }
      return current;
    });
  }, [activeProjectCwd, activeThreadId, activeThreadWorktreePath]);

  useEffect(() => {
    if (terminalUiState.terminalOpen) {
      return;
    }
    setTerminalUiLaunchContext((current) =>
      current?.threadId === activeThreadId ? null : current,
    );
  }, [activeThreadId, terminalUiState.terminalOpen]);

  useEffect(() => {
    if (!activeThreadKey) return;
    const previous = terminalUiOpenByThreadRef.current[activeThreadKey] ?? false;
    const current = Boolean(terminalUiState.terminalOpen);

    if (!previous && current) {
      terminalUiOpenByThreadRef.current[activeThreadKey] = current;
      setTerminalFocusRequestId((value) => value + 1);
      return;
    } else if (previous && !current) {
      terminalUiOpenByThreadRef.current[activeThreadKey] = current;
      const frame = window.requestAnimationFrame(() => {
        focusComposerStable();
      });
      return () => {
        window.cancelAnimationFrame(frame);
      };
    }

    terminalUiOpenByThreadRef.current[activeThreadKey] = current;
  }, [activeThreadKey, focusComposerStable, terminalUiState.terminalOpen]);

  const getShortcutContext = (eventTarget: EventTarget | null = document.activeElement) => ({
    terminalFocus: getTerminalFocusOwner() !== null,
    terminalOpen: Boolean(terminalUiState.terminalOpen),
    previewFocus: isPreviewFocused(),
    previewOpen: previewPanelOpen,
    editableFocus: isEditableFocused(eventTarget),
    modelPickerOpen: composerRef.current?.isModelPickerOpen() ?? false,
    composerFocus: document.activeElement?.getAttribute("data-testid") === "composer-editor",
    draftThreadRoute: routeKind === "draft",
    turnRunning: phase === "running",
    isWeb: !isElectron,
    isDesktop: isElectron,
  });
  const getShortcutContextStable = useStableCallback(getShortcutContext);
  const sharedSkills = useSharedSkillsCatalog(environmentId);
  // The merged list is a new array each time, which would redraw the whole conversation.
  const timelineSkills = useMemo(
    () =>
      activeProviderStatus
        ? resolveProviderSkillsForCwd(activeProviderStatus, gitCwd, {
            catalog: sharedSkills,
            agentId: mascotAgentId,
          })
        : EMPTY_PROVIDER_SKILLS,
    [activeProviderStatus, gitCwd, mascotAgentId, sharedSkills],
  );
  const threadFindControlsRef = useRef<ThreadFindControls | null>(null);
  const openThreadFind = () => threadFindControlsRef.current?.open();
  const openThreadFindStable = useStableCallback(openThreadFind);
  const closeThreadFind = () => threadFindControlsRef.current?.close();
  const closeThreadFindStable = useStableCallback(closeThreadFind);

  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (!ownsShortcutEventStable(event)) return;
      if (preventRepeatedTerminalCloseShortcut(event, keybindings)) {
        event.stopPropagation();
        return;
      }
      // Let contextual controls claim Escape before the bubbling find handler.
      if (isThreadFindActive && event.key === "Escape") return;
      if (isTerminalCloseConfirmPending() && preventTerminalCloseShortcut(event, keybindings)) {
        event.stopPropagation();
        return;
      }
      if (!activeThreadId || isCommandPaletteOpen()) {
        return;
      }
      const terminalFocusOwner = getTerminalFocusOwner();
      if (event.defaultPrevented && terminalFocusOwner === null) {
        return;
      }
      let cachedShortcutContext: ReturnType<typeof getShortcutContextStable> | undefined;
      const getShortcutContext = () => {
        if (cachedShortcutContext === undefined) {
          cachedShortcutContext = getShortcutContextStable(event.target);
        }
        return cachedShortcutContext;
      };

      const command = resolveChatShortcutCommand(event, keybindings, scriptKeybindings, {
        readContext: getShortcutContext,
      });

      if (!command && shouldTypeToFocusComposer(event)) {
        const shortcutContext = getShortcutContext();
        if (
          !shortcutContext.terminalFocus &&
          !shortcutContext.modelPickerOpen &&
          composerRef.current?.insertTextAtEnd(event.key)
        ) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }

      if (!command) return;
      // A held key does a thing once: its repeats would settle the next chat, open more
      // terminals or run a script again. They stay taken, so nothing else acts on them.

      if (command === "thread.copyReference") {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) copyActiveThreadReferenceStable();
        return;
      }

      if (command === "thread.settle") {
        if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        if (!isServerThread || !activeThreadRef || !supportsSettlement) return;
        if (activeThreadSettled) {
          void handleUnsettleActiveThreadStable();
          return;
        }
        // Same as the sidebar Settle button: settle, then open the next thread.
        if (settleAndAdvance(activeThreadRef)) return;

        void settleThread(activeThreadRef).then((result) => {
          if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not settle chat",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        });
        return;
      }

      if (command === "thread.pin") {
        if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        if (!isServerThread || !activeThreadRef || !supportsPinning) return;
        const pinned = activeThreadPinned;
        void (pinned ? confirmAndUnpinThread(activeThreadRef) : pinThread(activeThreadRef)).then(
          (result) => {
            if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: pinned ? "Could not unpin chat" : "Could not pin chat",
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
          },
        );
        return;
      }

      if (command === "terminal.toggle") {
        if (!terminalUiState.terminalOpen && !canReadTerminal && !canOperateTerminal) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        toggleTerminalVisibilityStable();
        return;
      }

      // Drafts and servers without thread search leave Mod+F to the browser.
      if (command === "chat.find" && isServerThread && serverConfig?.threadFind === true) {
        event.preventDefault();
        event.stopPropagation();
        openThreadFindStable();
        return;
      }

      if (command === "chat.previousPrompt" || command === "chat.nextPrompt") {
        const shortcutContext = getShortcutContext();
        if (
          !shortcutContext.terminalFocus &&
          !shortcutContext.previewFocus &&
          !shortcutContext.modelPickerOpen
        ) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) {
            closeThreadFindStable();
            timelinePromptNavigationRef.current?.(command === "chat.previousPrompt" ? -1 : 1);
          }
          return;
        }
      }

      if (command === "rightPanel.toggle") {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) toggleRightPanelStable();
        return;
      }

      if (command === "rightPanel.toggleMaximized") {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) toggleRightPanelMaximizedStable();
        return;
      }

      if (command === "threadPanel.toggle") {
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        toggleThreadPanelStable();
        return;
      }

      if (command === "rightPanel.close") {
        // Nothing open: leave the event alone so the shortcut keeps its
        // native meaning (close window on desktop, close tab in a browser).
        if (!activeRightPanelSurface) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) closeRightPanelSurfaceStable(activeRightPanelSurface);
        return;
      }

      if (command === "terminal.split") {
        // Without operate access the key keeps its native meaning, as it
        // does when nothing is open.
        if (!canOperateTerminal) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        if (terminalFocusOwner === "right-panel") {
          splitPanelTerminalStable();
          return;
        }
        if (!terminalUiState.terminalOpen) {
          setTerminalOpenStable(true);
        }
        splitTerminalStable();
        return;
      }

      if (command === "terminal.splitVertical") {
        // Without operate access the key keeps its native meaning, as it
        // does when nothing is open.
        if (!canOperateTerminal) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        if (terminalFocusOwner === "right-panel") {
          splitPanelTerminalStable("vertical");
          return;
        }
        if (!terminalUiState.terminalOpen) {
          setTerminalOpenStable(true);
        }
        splitTerminalStable("vertical");
        return;
      }

      if (command === "terminal.close") {
        // Without operate access the key keeps its native meaning, as it
        // does when nothing is open.
        if (!canOperateTerminal) return;
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel" && activeRightPanelSurface?.kind === "terminal") {
          requestClosePanelTerminalStable(activeRightPanelSurface.activeTerminalId);
          return;
        }
        if (!terminalUiState.terminalOpen) return;
        requestCloseTerminalStable(terminalUiState.activeTerminalId);
        return;
      }

      if (command === "terminal.new") {
        // Without operate access the key keeps its native meaning, as it
        // does when nothing is open.
        if (!canOperateTerminal) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        if (terminalFocusOwner === "right-panel") {
          addTerminalSurfaceStable();
          return;
        }
        if (!terminalUiState.terminalOpen) {
          setTerminalOpenStable(true);
        }
        createNewTerminalStable();
        return;
      }

      if (command === "diff.toggle") {
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        onToggleDiffStable();
        return;
      }

      if (command === "modelPicker.toggle") {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) composerRef.current?.toggleModelPicker();
        return;
      }

      if (
        command === "composer.host" ||
        command === "composer.effort" ||
        command === "composer.mode" ||
        command === "composer.workspace"
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) composerRef.current?.openControl(command);
        return;
      }

      if (command === "composer.cycleHost") {
        if (envLocked || !draftId || !hasMultipleEnvironments) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        // Step from where a pending switch is heading, so repeated presses keep advancing.
        const currentId = environmentChangeRef.current?.environmentId ?? environmentId;
        const index = logicalProjectEnvironments.findIndex(
          (env) => env.environmentId === currentId,
        );
        const next = logicalProjectEnvironments[(index + 1) % logicalProjectEnvironments.length];
        if (next) onEnvironmentChangeStable(next.environmentId);
        return;
      }

      if (command === "composer.branch") {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) branchToolbarRef.current?.openBranchPicker();
        return;
      }

      if (command === "composer.previousWorktree") {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) branchToolbarRef.current?.usePreviousWorktree();
        return;
      }

      if (command === "thread.steerQueuedMessage") {
        if (routeKind === "draft") return;
        if (!queuedRunsControlRef.current?.steerNext(event.repeat)) return;
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      if (command === "thread.editQueuedMessage") {
        if (routeKind === "draft") return;
        // Anywhere else in the draft the key keeps moving the caret, so a
        // second press from the first paragraph reaches the queue.
        if (!composerRef.current?.isCaretAtStart()) return;
        if (!queuedRunsControlRef.current?.editLatest(event.repeat)) return;
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      if (command === "thread.stop") {
        // An unavailable command should not shadow contextual shortcuts such as Escape to close a dialog.
        if (!canInterruptRunningThread) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        void onInterruptStable();
        return;
      }

      const scriptId = projectScriptIdFromCommand(command);
      if (!scriptId || !activeProject || !canOperateTerminal) return;
      const script = activeProjectScripts.find((entry) => entry.id === scriptId);
      if (!script) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void runProjectScriptStable(script);
    };
    const dismissFind = (event: KeyboardEvent) => {
      if (!ownsShortcutEventStable(event)) return;
      if (
        event.key !== "Escape" ||
        !isThreadFindActive ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        isCommandPaletteOpen()
      )
        return;
      const context = getShortcutContextStable(event.target);
      if (context.terminalFocus || context.previewFocus || context.modelPickerOpen) return;
      event.preventDefault();
      // Escape in the bar restores its opener. Outside it, keep the user's new focus.
      closeThreadFindStable();
    };
    window.addEventListener("keydown", handler, true);
    window.addEventListener("keydown", dismissFind);
    return () => {
      window.removeEventListener("keydown", handler, true);
      window.removeEventListener("keydown", dismissFind);
    };
  }, [
    ownsShortcutEventStable,
    activeProject,
    activeRightPanelSurface,
    activeProjectScripts,
    canReadTerminal,
    canOperateTerminal,
    addTerminalSurfaceStable,
    activeThreadRef,
    activeThreadPinned,
    activeThreadSettled,
    canInterruptRunningThread,
    terminalUiState.terminalOpen,
    terminalUiState.activeTerminalId,
    activeThreadId,
    closeRightPanelSurfaceStable,
    requestCloseTerminalStable,
    requestClosePanelTerminalStable,
    createNewTerminalStable,
    setTerminalOpenStable,
    runProjectScriptStable,
    splitTerminalStable,
    splitPanelTerminalStable,
    keybindings,
    scriptKeybindings,
    handleUnsettleActiveThreadStable,
    isServerThread,
    serverConfig?.threadFind,
    onInterruptStable,
    onToggleDiffStable,
    pinThread,
    settleThread,
    supportsPinning,
    supportsSettlement,
    confirmAndUnpinThread,
    copyActiveThreadReferenceStable,
    getShortcutContextStable,
    openThreadFindStable,
    closeThreadFindStable,
    isThreadFindActive,
    toggleRightPanelStable,
    toggleRightPanelMaximizedStable,
    toggleThreadPanelStable,
    toggleTerminalVisibilityStable,
    composerRef,
    draftId,
    environmentId,
    envLocked,
    hasMultipleEnvironments,
    logicalProjectEnvironments,
    onEnvironmentChangeStable,
  ]);

  // A focused desktop browser page forwards these chords as menu actions.
  useEffect(() => {
    if (props.comparisonColumn || !paneFocused) return;
    return window.desktopBridge?.onMenuAction((action) => {
      if (action === "rightPanel.toggle") toggleRightPanelStable();
      else if (action === "rightPanel.toggleMaximized") toggleRightPanelMaximizedStable();
      else if (action === "rightPanel.close" && activeRightPanelSurface)
        closeRightPanelSurfaceStable(activeRightPanelSurface);
    });
  }, [
    activeRightPanelSurface,
    closeRightPanelSurfaceStable,
    paneFocused,
    props.comparisonColumn,
    toggleRightPanelStable,
    toggleRightPanelMaximizedStable,
  ]);

  // Paste-to-focus: the resting composer blurs on a click into the timeline,
  // so a paste that follows has no editable target and would be dropped.
  // Route it to the composer like a typed key, which also expands it.
  useEffect(() => {
    const keyHandler = (event: KeyboardEvent) => {
      if (!ownsShortcutEventStable(event)) return;
      if (
        shouldRedirectInputToComposer(event) &&
        isPasteAsTextShortcut(event, isMacPlatform(navigator.platform))
      ) {
        pasteAsTextShortcutUntilRef.current = Date.now() + 1_000;
      }
    };
    const handler = (event: ClipboardEvent) => {
      if (!ownsShortcutEventStable(event)) return;
      if (!activeThreadId || isCommandPaletteOpen()) return;
      if (getTerminalFocusOwner() !== null) return;
      if (composerRef.current?.isModelPickerOpen()) return;
      const text = pasteTextToFocusComposer(event);
      const clipboardData = event.clipboardData;
      if (text === null || clipboardData === null) return;
      const bypassAutoAttachment = Date.now() <= pasteAsTextShortcutUntilRef.current;
      pasteAsTextShortcutUntilRef.current = 0;
      if (
        ((readPastedComposerContext(clipboardData)?.records.length ?? 0) === 0 &&
          composerRef.current?.pasteTextAtEnd(text, { bypassAutoAttachment })) ||
        composerRef.current?.insertTextAtEnd(text, { clipboardData })
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("keydown", keyHandler, true);
    window.addEventListener("paste", handler, true);
    return () => {
      window.removeEventListener("keydown", keyHandler, true);
      window.removeEventListener("paste", handler, true);
    };
  }, [activeThreadId, composerRef, ownsShortcutEventStable]);

  const [pendingRevert, setPendingRevert] = useState<{
    turnCount: number;
    messageId: MessageId;
    routeThreadKey: string;
    canRestoreFiles: boolean;
    startsNewSession: boolean;
    /** The newest run the chat showed when the question came up. */
    throughRunOrdinal: number | undefined;
  } | null>(null);

  if (pendingRevert && pendingRevert.routeThreadKey !== routeThreadKey) {
    setPendingRevert(null);
  }

  /** Puts a message that left the chat into its message box, below what is written there. */
  const putMessageBack = (
    message: RewindBackup["message"],
    files: ReadonlyArray<File>,
    late: boolean,
  ) => {
    if (!activeThread) return;
    const store = useComposerDraftStore.getState();
    const current = store.getComposerDraft(baseComposerDraftTarget);
    const currentPrompt = current?.prompt ?? "";
    const restored = sentMessageDraft({
      message,
      files,
      threadId: activeThread.id,
      takenIds: new Set(
        [...(current?.images ?? []), ...(current?.files ?? [])].map(({ id }) => id),
      ),
    });
    const nextPrompt =
      restored.prompt.length === 0
        ? currentPrompt
        : currentPrompt.length > 0
          ? `${currentPrompt}\n\n${restored.prompt}`
          : restored.prompt;
    store.setPrompt(baseComposerDraftTarget, nextPrompt);
    // The restored prompt already carries the chips; this adds only what they stand for.
    const placed = { appendReference: false };
    store.addThreadContexts(baseComposerDraftTarget, restored.threadContexts, placed);
    store.addTerminalContexts(baseComposerDraftTarget, restored.terminalContexts, placed);
    for (const comment of restored.reviewComments)
      store.addReviewComment(baseComposerDraftTarget, comment, placed);
    for (const annotation of restored.previewAnnotations)
      store.addPreviewAnnotation(baseComposerDraftTarget, annotation, placed);
    const finalPrompt = restoreDraftAttachments(
      baseComposerDraftTarget,
      restored.images,
      restored.files,
      { allowDuplicates: true },
    );
    if (
      currentRouteThreadKeyRef.current === routeThreadKey &&
      editingQueuedRunRef.current === null
    ) {
      promptRef.current = finalPrompt;
      composerRef.current?.resetCursorState({ prompt: finalPrompt, cursor: finalPrompt.length });
      if (!late)
        requestAnimationFrame(() => {
          if (currentRouteThreadKeyRef.current === routeThreadKey)
            composerRef.current?.focusAtEnd();
        });
    }
    // The words are nowhere else once their backup goes.
    flushDrafts();
  };

  // A page reloaded while a message left the chat finds its words in a backup, not in the draft.
  const rewindLeftBehind = leftRewind(routeThreadKey);
  const rewindLeftBehindEnd =
    rewindLeftBehind === null || serverProjection === null
      ? null
      : rewindEnd(serverProjection, rewindLeftBehind);
  const finishRewindLeftBehind = useStableCallback(async () => {
    if (rewindLeftBehind === null || !activeThread) return;
    const { message, requestId } = rewindLeftBehind;
    let files: File[] = [];
    let lost: unknown = null;
    if (rewindLeftBehindEnd === "gone" && message.attachments?.length) {
      const connection = readPreparedConnection(environmentId);
      if (!connection) return;
      try {
        files = await prepareRevertedMessageAttachments({
          message,
          environmentId,
          httpBaseUrl: connection.httpBaseUrl,
          createAssetUrl: createAttachmentAssetUrl,
        });
      } catch (error) {
        lost = error;
      }
    }
    // Another window can have done it, and this one twice.
    if (!takeRewind(routeThreadKey, requestId) || rewindLeftBehindEnd !== "gone") return;
    putMessageBack(message, files, true);
    if (lost !== null)
      setThreadError(
        activeThread.id,
        lost instanceof Error ? lost.message : "Could not restore the attachments.",
      );
  });
  const canFinishRewindLeftBehind =
    rewindLeftBehindEnd !== null && !isRevertingCheckpoint && !activeEnvironmentUnavailable;
  useEffect(() => {
    if (canFinishRewindLeftBehind) void finishRewindLeftBehind();
  }, [canFinishRewindLeftBehind, finishRewindLeftBehind, routeThreadKey]);

  const onRevertToTurnCount = async (
    turnCount: number,
    messageId: MessageId,
    restoreFiles?: boolean,
    throughRunOrdinal = serverProjection ? newestRunOrdinal(serverProjection.runs) : undefined,
  ) => {
    const localApi = readLocalApi();
    if (
      !localApi ||
      !activeThread ||
      isRevertingCheckpoint ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const sourceMessage = serverProjection?.messages.find((message) => message.id === messageId);
    const message = sourceMessage
      ? {
          id: sourceMessage.id,
          role: sourceMessage.role,
          text: sourceMessage.text,
          attachments: sourceMessage.attachments,
          context: sourceMessage.context,
          runId: sourceMessage.runId,
          streaming: false,
          createdAt: DateTime.formatIso(sourceMessage.createdAt),
          updatedAt: DateTime.formatIso(sourceMessage.updatedAt),
        }
      : undefined;
    if (!message || message.role !== "user") return;

    if (!supportsConversationRollback) {
      setThreadError(
        activeThread.id,
        "This provider does not support reverting conversation history. Start a new chat instead.",
      );
      return;
    }
    if (activeEnvironmentUnavailable && activeEnvironmentUnavailableLabel) {
      setThreadError(
        activeThread.id,
        `Reconnect ${activeEnvironmentUnavailableLabel} before reverting checkpoints.`,
      );
      return;
    }
    if (phase === "running" || isSendBusy || isConnecting) {
      setThreadError(activeThread.id, "Interrupt the current turn before reverting checkpoints.");
      return;
    }
    const rewindPlan =
      serverProjection === null || message.runId === null
        ? null
        : deriveMessageRewindPlan(serverProjection, message.runId);
    // A message from an earlier page of the chat has no plan, but the same rule applies to it.
    const canRestoreFiles =
      rewindPlan?.canRestoreFiles ?? serverProjection?.thread.worktreePath != null;
    // The row only counts back by one; the plan knows which runs an earlier rewind took out.
    const targetTurnCount = rewindPlan?.turnCount ?? turnCount;
    // Stopped right away and nothing changed on disk: one click, no dialog.
    const skipConfirmation = rewindPlan?.skipConfirmation === true;
    if (restoreFiles === undefined && !skipConfirmation) {
      setPendingRevert({
        turnCount,
        messageId,
        routeThreadKey,
        canRestoreFiles,
        startsNewSession: rewindPlan?.startsNewSession ?? false,
        throughRunOrdinal,
      });
      return;
    }
    // Without git checkpoints there are no files to restore.
    const restore = canRestoreFiles && restoreFiles === true;

    useComposerDraftStore.setState((store) => ({
      rewindingThreadKeys: new Set(store.rewindingThreadKeys).add(routeThreadKey),
    }));
    setThreadError(activeThread.id, null);
    try {
      if (composerRef.current?.hasPendingAttachments()) {
        throw new Error("Wait for attachments to finish preparing before rewinding.");
      }
      const connection = readPreparedConnection(environmentId);
      if (!connection) throw new Error("The computer is not connected.");
      const files = await prepareRevertedMessageAttachments({
        message,
        environmentId,
        httpBaseUrl: connection.httpBaseUrl,
        createAssetUrl: createAttachmentAssetUrl,
      });
      const store = useComposerDraftStore.getState();
      const draft = store.getComposerDraft(baseComposerDraftTarget);
      if (
        (draft?.images.length ?? 0) + (draft?.files.length ?? 0) + files.length >
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS
      ) {
        throw new Error(
          "Make room for this message's attachments in the composer before rewinding.",
        );
      }
      const commandId = CommandId.make(randomUUID());
      const rewind = () =>
        revertThreadCheckpoint({
          environmentId,
          input: {
            commandId,
            threadId: activeThread.id,
            turnCount: targetTurnCount,
            ...(throughRunOrdinal === undefined ? {} : { throughRunOrdinal }),
            knownCheckpoints: serverProjection?.checkpoints ?? [],
            restoreFiles: restore,
          },
        });
      const putBack = (late: boolean) => {
        putMessageBack(message, files, late);
        takeRewind(routeThreadKey, commandId);
      };
      const putBackLate = () => {
        setThreadError(activeThread.id, null);
        putBack(true);
      };
      const backup = backUpRewind(routeThreadKey, {
        requestId: commandId,
        message: {
          id: message.id,
          runId: message.runId,
          text: message.text,
          attachments: message.attachments,
          context: message.context,
        },
        afterOrdinal: targetTurnCount,
        throughOrdinal: throughRunOrdinal ?? 0,
      });
      try {
        await waitForRevertedMessage(routeThreadRef, backup.pending, rewind, putBackLate);
      } catch (error) {
        if (!isRewindUnheard(routeThreadRef)) backup.refuse();
        throw error;
      }
      putBack(false);
    } catch (error) {
      setThreadError(
        activeThread.id,
        error instanceof Error ? error.message : "The chat could not go back. Try again.",
      );
    } finally {
      useComposerDraftStore.setState((store) => {
        const remaining = new Set(store.rewindingThreadKeys);
        remaining.delete(routeThreadKey);
        return { rewindingThreadKeys: remaining };
      });
    }
  };
  const onRevertToTurnCountStable = useStableCallback(onRevertToTurnCount);

  const onRollbackCheckpoint = async (input: {
    readonly checkpointId: string;
    readonly scopeId: string;
  }) => {
    if (!activeThread || isRevertingCheckpoint) return;
    if (activeEnvironmentUnavailable && activeEnvironmentUnavailableLabel) {
      setThreadError(
        activeThread.id,
        `Reconnect ${activeEnvironmentUnavailableLabel} before reverting checkpoints.`,
      );
      return;
    }
    if (phase === "running" || isSendBusy || isConnecting) {
      setThreadError(activeThread.id, "Interrupt the current turn before reverting checkpoints.");
      return;
    }
    const throughRunOrdinal = serverProjection && newestRunOrdinal(serverProjection.runs);
    const localApi = readLocalApi();
    const confirmed =
      localApi == null
        ? window.confirm("Roll back this chat to the selected checkpoint?")
        : await localApi.dialogs.confirm(
            "Roll back this chat to the selected checkpoint?\nThis action cannot be undone.",
          );
    if (!confirmed) return;

    useComposerDraftStore.setState((store) => ({
      rewindingThreadKeys: new Set(store.rewindingThreadKeys).add(routeThreadKey),
    }));
    setThreadError(activeThread.id, null);
    const result = await revertThreadCheckpoint({
      environmentId,
      input: {
        threadId: activeThread.id,
        checkpointId: input.checkpointId,
        scopeId: input.scopeId,
        ...(throughRunOrdinal === null ? {} : { throughRunOrdinal }),
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setThreadError(
        activeThread.id,
        error instanceof Error ? error.message : "The chat could not go back. Try again.",
      );
    }
    useComposerDraftStore.setState((store) => {
      const remaining = new Set(store.rewindingThreadKeys);
      remaining.delete(routeThreadKey);
      return { rewindingThreadKeys: remaining };
    });
  };

  const onForkFromRun = async (input: {
    readonly sourceThreadId: ThreadId;
    readonly runId: RunId;
  }) => {
    if (!activeThread || activeEnvironmentUnavailable) return;
    let targetThreadRef = scopeThreadRef(environmentId, activeThread.id);
    let targetThreadReady = false;
    const sentFrom = router.state.location.pathname;
    const result = await sendOnce(["fork", environmentId, input.runId], async (id) => {
      targetThreadRef = scopeThreadRef(environmentId, ThreadId.make(id));
      const reply = await forkThreadFromRun({
        environmentId,
        input: {
          commandId: CommandId.make(`fork:${id}`),
          sourceThreadId: input.sourceThreadId,
          targetThreadId: targetThreadRef.threadId,
          runId: input.runId,
          title: forkTitle(activeThread.title),
        },
      });
      if (reply._tag === "Failure" && !isUnanswered(reply)) return reply;
      // The list can confirm this exact fork after its reply was lost. Tell sendOnce
      // before returning so a later, deliberate fork gets a fresh id.
      targetThreadReady = await waitForThreadShell(targetThreadRef);
      return targetThreadReady ? AsyncResult.success(undefined) : reply;
    });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) {
        setThreadError(activeThread.id, CONNECTION_DROPPED_MESSAGE);
      } else {
        const error = squashAtomCommandFailure(result);
        setThreadError(
          activeThread.id,
          error instanceof Error ? error.message : "Could not fork this response.",
        );
      }
      return;
    }
    if (!targetThreadReady) {
      setThreadError(
        activeThread.id,
        "The fork was created, but its chat data did not reach this client. Reconnect and try opening it from the sidebar.",
      );
      return;
    }
    if (
      openQuestThread({
        ...targetThreadRef,
        title: readThreadShell(targetThreadRef)?.title ?? "Chat",
      })
    )
      return;
    arriveAtChat(router, sentFrom, targetThreadRef, "Fork ready");
  };
  const onForkFromRunStable = useStableCallback(onForkFromRun);
  const canRunThreadCommand =
    activePendingApproval === null && pendingUserInputs.length === 0 && editingQueuedRun === null;
  const forkEnabled = Boolean(
    activeThread && canRunThreadCommand && canOperateThread && !activeEnvironmentUnavailable,
  );
  const forkTargetAtom = environmentThreadDetails.latestForkTargetAtom(
    forkEnabled ? routeThreadDetailRef : null,
  );
  const forkTarget = useAtomValue(forkTargetAtom);
  const forkLatest = useStableCallback(async (consumeCommand: () => boolean) => {
    const target = await resolveLatestForkTarget(appAtomRegistry, forkTargetAtom, async (input) => {
      const result = await loadEarlierThreadHistory(input);
      return result._tag === "Success" ? result.value : null;
    });
    if (currentRouteThreadKeyRef.current !== routeThreadKey) return;
    if (!target || !forkEnabled) {
      toastManager.add({ type: "info", title: FORK_UNAVAILABLE });
      return;
    }
    if (consumeCommand()) await onForkFromRunStable(target);
  });
  const onForkLatest = forkTarget ? forkLatest : undefined;
  const pinMessageCommand = useAtomCommand(threadEnvironment.pinMessage, "pin message");
  const pinnedMessages = activeThreadShell?.pinnedMessages;
  const pinnedMessageIds = useMemo(
    () => new Set((pinnedMessages ?? []).map((pin) => pin.messageId)),
    [pinnedMessages],
  );
  const onToggleMessagePin = (messageId: MessageId, pinned: boolean, text?: string) => {
    if (!isServerThread || !activeThreadRef) return;
    void pinMessageCommand({
      environmentId: activeThreadRef.environmentId,
      input: { threadId: activeThreadRef.threadId, messageId, pinned, ...(text ? { text } : {}) },
    }).then((result) =>
      toastCommandFailure(
        result,
        pinned ? "Could not pin the message" : "Could not unpin the message",
      ),
    );
  };
  const onToggleMessagePinStable = useStableCallback(onToggleMessagePin);
  const onCompactContext = () => {
    if (compactDisabled) return;
    void sendStandaloneCommand("/compact", "Could not compact context.");
  };

  const onResume = async () => {
    if (
      !activeThread ||
      (resumableRunId === null && !hasHeldQueuedRuns) ||
      isSendBusy ||
      isResuming ||
      isConnecting ||
      isRevertingCheckpoint ||
      threadDetailLoading ||
      activeEnvironmentUnavailable ||
      isSendInFlight()
    ) {
      return;
    }
    const threadId = activeThread.id;
    const { send, settle } = claimSend();
    try {
      setResumingThreadKeys((current) => new Set(current).add(routeThreadKey));
      setThreadError(threadId, null);
      const resume = async () => {
        if (resumableRunId === null) {
          return settle(resumeThreadQueue({ environmentId, input: { threadId } }));
        }
        const createdAt = new Date().toISOString();
        const settingsRequest = persistThreadSettingsForNextTurn({
          threadId,
          createdAt,
          ...(localCheckoutBranchMismatch
            ? { branch: localCheckoutBranchMismatch.currentBranch }
            : {}),
          runtimeMode,
          interactionMode,
        });
        const settingsResult = await settle(settingsRequest);
        if (settingsResult._tag === "Failure") return settingsResult;
        const turnRequest = startThreadTurn({
          environmentId,
          input: {
            threadId,
            manualContinuationOfRunId: resumableRunId,
            message: {
              messageId: newMessageId(),
              role: "user",
              text: "Continue where you left off.",
              attachments: [],
            },
            runtimeMode,
            interactionMode,
            dispatchMode: "start",
          },
        });
        const turnResult = await settle(turnRequest);
        if (turnResult._tag === "Failure" || !hasHeldQueuedRuns) return turnResult;
        clearUsageLimitsFor(routeThreadKey);
        return settle(resumeThreadQueue({ environmentId, input: { threadId } }));
      };
      const result = await resume();
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          setThreadError(
            threadId,
            error instanceof Error ? error.message : "Could not resume chat.",
          );
        }
      } else {
        clearUsageLimitsFor(routeThreadKey);
        if (currentRouteThreadKeyRef.current === routeThreadKey) scrollToEnd();
      }
    } finally {
      releaseSend(send);
      setResumingThreadKeys((current) => {
        const next = new Set(current);
        next.delete(routeThreadKey);
        return next;
      });
    }
  };

  const applyDraftSubagentsChoice = async (threadId: ThreadId) => {
    if (!isLocalDraftThread || draftThread?.subagentsEnabled === undefined) return;
    const result = await applyChatControls({
      environmentId,
      input: { action: "subagents", threadId, enabled: draftThread.subagentsEnabled },
    });
    if (result._tag === "Failure") {
      toastCommandFailure(result, "Could not apply the Subagents setting to the new chat", {
        cutOffToo: true,
      });
    }
  };

  const scheduledWorkspaceStrategy = (worktreePath: string | null) =>
    worktreePath
      ? {
          type: "existing_worktree" as const,
          worktreePath,
          ...(activeThreadBranch ? { branch: activeThreadBranch } : {}),
        }
      : isLocalDraftThread && envMode === "worktree"
        ? { type: "worktree" as const, baseRef: activeThreadBranch ?? "main", startFromOrigin }
        : {
            type: "root" as const,
            ...(activeThreadBranch ? { branch: activeThreadBranch } : {}),
          };
  const onScheduleMessage = async (runAt: string, commandId: CommandId) => {
    const context = composerRef.current?.getSendContext();
    const unavailable = scheduledMessageUnavailableReason(
      appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId),
    );
    if (unavailable) throw new Error(unavailable);
    if (
      !canScheduleMessage ||
      !activeThread ||
      !activeProject ||
      !context?.providerAvailable ||
      activeEnvironmentUnavailable ||
      isConnecting ||
      isSendInFlight()
    ) {
      throw new Error("Connect to the computer before scheduling a message.");
    }
    if (!context.prompt.trim()) throw new Error("Write a message first.");
    if (isLocalDraftThread && envMode === "worktree" && !activeThreadBranch)
      throw new Error("Choose a base branch before scheduling a message.");
    if (
      context.images.length ||
      context.files.length ||
      context.terminalContexts.length ||
      context.previewAnnotations.length ||
      context.reviewComments.length ||
      context.threadContexts.length ||
      assistantCitationsToPlainText(context.prompt) !== context.prompt ||
      stripInlineContextReferences(context.prompt) !== context.prompt ||
      context.multipleModelSelections !== null ||
      editingQueuedRun !== null
    ) {
      throw new Error(
        "Scheduled messages support a text prompt and one model. Remove attachments and context first.",
      );
    }
    const fingerprint = approvalRedirectDraftFingerprint(
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
    );
    const text = formatOutgoingPrompt({
      provider: context.selectedProvider,
      model: context.selectedModel,
      models: context.selectedProviderModels,
      effort: context.selectedPromptEffort,
      text: context.prompt,
    });
    if (!composerRef.current?.validateProviderInput(text))
      throw new Error("The message is too long for this provider.");
    const title = deriveThreadTitleSeed({ text: context.prompt.trim(), attachments: [] });
    const target =
      scheduledMessageTargetRef.current?.commandId === commandId
        ? scheduledMessageTargetRef.current
        : {
            commandId,
            wasDraft: isLocalDraftThread,
            autoModel: autoModelSelected,
            workspaceStrategy: scheduledWorkspaceStrategy(activeThread.worktreePath),
          };
    scheduledMessageTargetRef.current = target;
    const { send, settle } = claimSend();
    try {
      if (target.wasDraft) {
        const creation = createThread({
          environmentId,
          input: {
            commandId: CommandId.make(`scheduled-message-thread:${activeThread.id}`),
            threadId: activeThread.id,
            projectId: activeProject.id,
            title,
            modelSelection: context.selectedModelSelection,
            runtimeMode,
            interactionMode: context.interactionMode,
            branch: activeThreadBranch,
            worktreePath: activeThread.worktreePath,
            createdAt: activeThread.createdAt,
          },
        });
        const created = await settle(creation);
        if (created._tag === "Failure") throw squashAtomCommandFailure(created);
        const applied = await settle(
          settlePromise(() => applyDraftSubagentsChoice(activeThread.id)),
        );
        if (applied._tag === "Failure") throw squashAtomCommandFailure(applied);
      }
      const input = {
        title,
        prompt: text,
        enabled: true,
        schedule: {
          type: "once",
          runAt,
          ...(target.wasDraft ? { prepareWorkspace: true } : {}),
        },
        projectId: activeProject.id,
        threadId: activeThread.id,
        workspaceStrategy: target.workspaceStrategy,
        modelSelection: context.selectedModelSelection,
        // Decided when it is sent, from this message.
        ...(target.autoModel && { autoModel: true }),
        runtimeMode,
        interactionMode: context.interactionMode,
        creationSource: "web",
      } satisfies ScheduledTaskUpsertInput;
      const scheduled = await scheduleMessageOnce(
        environmentId,
        activeThread.id,
        text,
        runAt,
        (id) =>
          settle(upsertScheduledMessage({ environmentId, input: { ...input, commandId: id } })),
      );
      const computer = privateNameNow(
        "Computer",
        environmentId,
        activeEnvironment?.label ?? "this computer",
      );
      if (isUnanswered(scheduled)) {
        throw new Error(
          `Could not confirm the schedule on ${computer}. Try again with the same message to check.`,
        );
      }
      if (scheduled._tag === "Failure") throw squashAtomCommandFailure(scheduled);
      scheduledMessageTargetRef.current = null;
      const task = scheduled.value.task;
      const sameMessage = task.threadId === activeThread.id && task.prompt === text.trim();
      if (
        sameMessage &&
        fingerprint ===
          approvalRedirectDraftFingerprint(
            useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
          )
      ) {
        clearComposerDraftContent(composerDraftTarget);
        // A new window can open before the next debounced draft write.
        flushDrafts();
        if (currentRouteThreadKeyRef.current === routeThreadKey) {
          promptRef.current = "";
          composerRef.current?.resetCursorState();
        }
      }
      toastManager.add(
        stackedThreadToast({
          ...(sameMessage
            ? scheduledMessageConfirmation(task, runAt, computer, timestampFormat)
            : {
                type: "warning" as const,
                title: "The scheduled message changed",
                description: `Your draft was kept. Check the task on ${computer} before scheduling again.`,
              }),
          actionProps: {
            children: "View",
            onClick: () => {
              void navigate({
                to: "/settings/scheduled-tasks",
                search: { environmentId, taskId: task.id },
              });
            },
          },
        }),
      );
    } finally {
      releaseSend(send);
    }
  };
  const onScheduleMessageStable = useStableCallback(onScheduleMessage);
  const [repeatInWindow, setRepeatInWindow] = useState<RepeatedMessage | null>(null);
  // The words stay in the chat: nothing is saved until the new task is.
  const onRepeatMessageStable = useStableCallback((timeOfDay: string) => {
    const context = composerRef.current?.getSendContext();
    if (!context || !activeThread || !activeProject) return;
    const message: RepeatedMessage = {
      environmentId,
      timeOfDay,
      prompt: context.prompt.trim(),
      projectId: activeProject.id,
      threadId: isLocalDraftThread ? null : activeThread.id,
      workspaceStrategy: scheduledWorkspaceStrategy(activeThread.worktreePath),
      modelSelection: context.selectedModelSelection,
      accountPinned:
        isLocalDraftThread &&
        draftAccountPinned &&
        draftSelectedModelSelection?.instanceId === context.selectedModelSelection.instanceId,
      runtimeMode,
      interactionMode: context.interactionMode,
    };
    // A chat window forwards only a path to the main window. Keep its draft and editor together.
    if (isChatWindow()) return setRepeatInWindow(message);
    void navigate({
      to: "/settings/scheduled-tasks",
      search: { environmentId },
      state: { repeatedMessageId: setRepeatedMessage(message) },
    });
  });
  const onManageScheduledMessagesStable = useStableCallback(() => {
    void navigate({ to: "/settings/scheduled-tasks", search: { environmentId } });
  });

  const sendReadyAfterLoad =
    !threadDetailLoading && clientSettingsHydrated && !sendPermissionPending;
  const readDraftFingerprint = () =>
    approvalRedirectDraftFingerprint(
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
    );
  // Also covers a message put back after a restart, which this view never sent itself.
  const readUnconfirmedSend = (): UnconfirmedSend | null => {
    if (unconfirmedSendRef.current !== null) return unconfirmedSendRef.current;
    const restored = readRestoredSentDraft(composerDraftTarget);
    return restored === null
      ? null
      : {
          commandId: restored.commandId,
          messageId: restored.messageId,
          draftFingerprint: approvalRedirectDraftFingerprint(restored.draft),
        };
  };
  const showSendRetry = (
    title: string,
    description: string,
    draftFingerprint: string,
    retry: () => void,
  ) => {
    const toastId = unconfirmedSendToastId(routeThreadKey);
    toastManager.add({
      ...stackedThreadToast({
        type: "warning",
        title,
        description,
        timeout: 0,
        actionProps: {
          children: "Try again",
          onClick: () => {
            if (currentRouteThreadKeyRef.current !== routeThreadKey) {
              toastManager.update(toastId, {
                description: "Open the chat it came from, then try again.",
              });
              return;
            }
            if (readDraftFingerprint() !== draftFingerprint) {
              toastManager.update(toastId, {
                description: "The draft changed. Review it before sending.",
              });
              return;
            }
            toastManager.close(toastId);
            retry();
          },
        },
      }),
      id: toastId,
    });
    // The chat can show the message already, and then nothing has to change in it again.
    dropDeliveredDraft();
  };
  const showMessageBesideDraft = (
    messageId: MessageId,
    unconfirmed: boolean,
    notice: ReturnType<typeof stackedThreadToast>,
  ) => {
    if (!unconfirmed) return toastManager.add(notice);
    const toastId = toastManager.add({
      ...notice,
      type: "warning",
      title: "Message may not have been sent",
      description: "Your message is kept here. Check the chat before sending it again.",
      onClose: () => unconfirmedMessageNotices.delete(messageId),
    });
    unconfirmedMessageNotices.set(messageId, { threadKey: routeThreadKey, toastId });
    dropDeliveredDraft();
    return toastId;
  };
  /** For a message without attachments that failed while the composer already held newer text. */
  const showFailedTextToast = (messageId: MessageId, text: string, unconfirmed: boolean) =>
    showMessageBesideDraft(
      messageId,
      unconfirmed,
      stackedThreadToast({
        type: "error",
        title: "Message not sent",
        description: "Your new draft was kept. Copy the failed message to send it again.",
        timeout: 0,
        data: { hideCopyButton: true, onClose: () => settleSentDraft(messageId, "failed") },
        actionProps: {
          children: "Copy message",
          onClick: () => {
            void writeTextToClipboard(text, "failed message").catch(() => undefined);
          },
        },
      }),
    );
  const onSend = async (
    e?: { preventDefault: () => void },
    dispatchMode: ComposerDispatchMode = "auto",
    submissionIntent: ComposerSubmissionIntent = "foreground",
    directAnnotation?: {
      annotation: PreviewAnnotationPayload;
      image: ComposerImageAttachment | null;
    },
  ) => {
    const retryThisSend = () => retryUnconfirmedSendRef.current?.(dispatchMode, submissionIntent);
    e?.preventDefault();
    if (terminalHandoff.blockReason || isEnvironmentChanging) return;
    if (activeThread && !sendReadyAfterLoad && !directAnnotation) {
      holdSendUntilLoaded(dispatchMode, submissionIntent);
      return;
    }
    if (
      canRunThreadCommand &&
      !directAnnotation &&
      !composerHasNonPromptContent &&
      isForkComposerCommand(promptRef.current)
    ) {
      if (!onForkLatest) {
        toastManager.add({ type: "info", title: FORK_UNAVAILABLE });
        return;
      }
      const promptAtSend = promptRef.current;
      await onForkLatest(() => {
        if (
          currentRouteThreadKeyRef.current !== routeThreadKey ||
          promptRef.current !== promptAtSend
        ) {
          return false;
        }
        promptRef.current = "";
        setComposerDraftPrompt(composerDraftTarget, "");
        composerRef.current?.resetCursorState();
        return true;
      });
      return;
    }

    // Typed out in full rather than picked from the menu. Attachments or contexts
    // mean the user is sending a prompt, so those go through as usual.
    if (
      !activePendingProgress &&
      usageLimitsOffered &&
      usageLimitsKey !== null &&
      !directAnnotation &&
      !composerHasNonPromptContent &&
      isUsageLimitsCommand(promptRef.current)
    ) {
      if (openUsageLimits()) {
        promptRef.current = "";
        setComposerDraftPrompt(composerDraftTarget, "");
        composerRef.current?.resetCursorState();
      }
      return;
    }

    // `/btw …` on Claude and `/side …` on Codex ask the harness's own side
    // chat. They never reach the thread, so they work mid-turn too.
    const sideChatCommand =
      !activePendingProgress && !directAnnotation && !composerHasNonPromptContent
        ? parseSideChatCommand(
            promptRef.current,
            sideChatKindForDriver(lockedProvider ?? selectedProvider),
          )
        : null;
    if (sideChatCommand !== null) {
      if (editingQueuedRun !== null) {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: "The queued message hasn't changed",
            description: `Finish editing, then ask /${SIDE_CHAT_COMMAND_BY_KIND[sideChatCommand.kind]} in the main message box.`,
          }),
        );
        return;
      }
      if (sideChatCommand.prompt.length === 0) {
        toastManager.add({
          type: "info",
          title: `Add a question after /${SIDE_CHAT_COMMAND_BY_KIND[sideChatCommand.kind]}`,
        });
        return;
      }
      if (!isServerThread || !activeThread) {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: "Side chats need a started chat",
            description: "Send a message in this chat first, then open a side chat.",
          }),
        );
        return;
      }
      void sideChat.open({
        environmentId: activeThread.environmentId,
        threadRef: scopeThreadRef(activeThread.environmentId, activeThread.id),
        kind: sideChatCommand.kind,
        prompt: sideChatCommand.prompt,
      });
      promptRef.current = "";
      setComposerDraftPrompt(composerDraftTarget, "");
      composerRef.current?.resetCursorState();
      return;
    }

    const notifyDirectAnnotationAttached = () => {
      if (!directAnnotation) return;
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: "Annotation attached to draft",
          description: "Sending is unavailable right now. Finish the current action, then send.",
        }),
      );
    };
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      !activeThread ||
      isConnecting ||
      isRevertingCheckpoint ||
      !clientSettingsHydrated ||
      threadDetailLoading ||
      environmentChangeRef.current !== null ||
      feedbackUploadsInFlightRef.current.has(routeThreadKey)
    ) {
      notifyDirectAnnotationAttached();
      return;
    }
    // A send that is still waiting for the host would otherwise swallow this one silently.
    // One bound to a session a reconnect has replaced settles on its own and does not count.
    const sendInFlightIsStale = sendInFlightRef.current !== null && !isSendInFlight();
    const localDispatchAbandoned = localDispatchIsAbandoned(
      localDispatchStartedAt,
      isSendInFlight(),
    );
    if (localDispatchAbandoned) resetLocalDispatch();
    // The server has the last message; a chat that exists can take the next one.
    const lastSendAccepted = localDispatchAccepted && isServerThread;
    if (
      (isSendBusy &&
        !sendQueuesBehindSetup &&
        !sendInFlightIsStale &&
        !localDispatchAbandoned &&
        !lastSendAccepted) ||
      isSendInFlight()
    ) {
      if (directAnnotation) {
        notifyDirectAnnotationAttached();
      } else if (
        promptRef.current.trim().length > 0 ||
        composerDraftHasUserContent(
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
        )
      ) {
        // A second Enter on the composer the send just emptied says nothing.
        if (isSendInFlight() && sendInFlightRef.current === messageSendRef.current) {
          holdFollowUpSend(dispatchMode, submissionIntent);
          return;
        }
        toastManager.add({
          ...stackedThreadToast({
            type: "info",
            title: "Still sending your previous message.",
            description: "Send again once it goes through or fails.",
          }),
          id: "chat-send-still-sending",
        });
      }
      return;
    }
    if (needsLoadBalancing) {
      toastManager.add({
        type: "warning",
        title: loadBalancing.pending
          ? "Checking computer resources"
          : "Choose a computer to continue",
        description: loadBalancing.pending
          ? "Resource checks are still running. You can choose a computer in the composer."
          : "No eligible computer has available resources. Choose a computer in the composer to override.",
      });
      return;
    }
    if (
      activeEnvironmentUnavailable &&
      (!canWaitForComposerConnection(activeEnvironmentConnectionPhase) ||
        (!activePendingProgress && (pendingApprovals.length > 0 || showPlanFollowUpPrompt)))
    ) {
      const toastSlot = environmentUnavailableSendToastSlotRef.current;
      environmentUnavailableSendToastSlotRef.current =
        (toastSlot + 1) % ENVIRONMENT_UNAVAILABLE_SEND_TOAST_TRAIL_SIZE;
      toastManager.add({
        ...stackedThreadToast({
          type: "warning",
          title: "Message still in the composer",
          description: "Reconnect the computer to send it.",
        }),
        id: `chat-send-environment-unavailable:${toastSlot}`,
      });
      return;
    }
    const sendCtx = composerRef.current?.getSendContext();
    const markAutoModelSent = composerRef.current?.markAutoModelSent;
    if (activePendingProgress) {
      if (directAnnotation) {
        notifyDirectAnnotationAttached();
        return;
      }
      // The latest answer, not the one of the last render.
      onAdvanceActivePendingUserInputStable();
      return;
    }
    if (pendingUserInputs.length > 0) {
      toastManager.add({ type: "info", title: "Answer the pending request before sending." });
      return;
    }
    if (directAnnotation && pendingApprovals.length > 0) {
      notifyDirectAnnotationAttached();
      return;
    }
    const approvalIdsAtSend = pendingApprovals.map((approval) => approval.requestId);
    const draftFingerprintAtSend =
      approvalIdsAtSend.length > 0
        ? approvalRedirectDraftFingerprint(
            useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
          )
        : "";
    if (!sendCtx?.providerAvailable) {
      notifyDirectAnnotationAttached();
      return;
    }
    const multipleModelSelections = sendCtx.multipleModelSelections;
    if (
      multipleModelSelections !== null &&
      serverConfig?.environment.capabilities.modelComparisons !== true
    ) {
      setThreadError(
        activeThread.id,
        "Update SSHCode on this computer to start several models at once.",
      );
      return;
    }
    if (multipleModelSelections !== null) {
      const reason =
        comparisonSelectionError(multipleModelSelections) ??
        (!isLocalDraftThread
          ? "Start a comparison in a new chat."
          : isGitRepo && !activeThreadBranch
            ? "Choose a base branch for the comparison."
            : null);
      if (reason) {
        setThreadError(activeThread.id, reason);
        return;
      }
    }
    const {
      images: sendContextImages,
      files: composerFiles,
      terminalContexts: composerTerminalContexts,
      previewAnnotations: sendContextPreviewAnnotations,
      reviewComments: composerReviewComments,
      threadContexts: composerThreadContexts,
      selectedProvider: ctxSelectedProvider,
      selectedModel: ctxSelectedModel,
      selectedProviderModels: ctxSelectedProviderModels,
      selectedPromptEffort: ctxSelectedPromptEffort,
      selectedModelSelection: ctxSelectedModelSelection,
      interactionMode: sendInteractionMode,
      interactionModeEnabled: sendInteractionModeEnabled,
    } = sendCtx;
    const annotationImageAlreadyAttached =
      directAnnotation?.image !== undefined &&
      sendContextImages.some((image) => image.id === directAnnotation.image?.id);
    // A full composer (e.g. 8 files) cannot take the annotation screenshot;
    // over the cap the server rejects the whole turn.
    const annotationImageAppended =
      directAnnotation?.image !== undefined &&
      !annotationImageAlreadyAttached &&
      sendContextImages.length + composerFiles.length < PROVIDER_SEND_TURN_MAX_ATTACHMENTS;
    const composerImages =
      directAnnotation?.image && annotationImageAppended
        ? [...sendContextImages, directAnnotation.image]
        : sendContextImages;
    const composerPreviewAnnotations =
      directAnnotation &&
      !sendContextPreviewAnnotations.some(
        (annotation) => annotation.id === directAnnotation.annotation.id,
      )
        ? [
            ...sendContextPreviewAnnotations,
            {
              ...directAnnotation.annotation,
              // Claim an attached crop only when the screenshot really rides
              // along; a cap-dropped image must not produce a lying prompt.
              screenshot:
                directAnnotation.annotation.screenshot &&
                (annotationImageAppended || annotationImageAlreadyAttached)
                  ? { ...directAnnotation.annotation.screenshot, dataUrl: "" }
                  : null,
            },
          ]
        : sendContextPreviewAnnotations;
    // A direct "send annotation" writes the draft and sends in the same tick; the reference
    // must be in the text now, not after the next render.
    const promptForSend = directAnnotation
      ? ensureInlineContextReferences(promptRef.current, [
          previewAnnotationContextReference(directAnnotation.annotation),
        ])
      : promptRef.current;
    if (editingQueuedRun !== null) {
      // Edit mode repurposes the composer: sending saves the queued message
      // in place instead of dispatching a new turn.
      if (queuedEditSaveInFlightRef.current) return;
      const editText = sentPromptText(promptForSend);
      const newEditImages = [...composerImages];
      const newEditFiles = [...composerFiles];
      const newEditAttachments = [...newEditImages, ...newEditFiles];
      if (
        editingQueuedRun.existingAttachments.length + newEditAttachments.length >
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS
      ) {
        setThreadError(
          editingQueuedRun.threadId,
          `A message can have at most ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} attachments.`,
        );
        return;
      }
      if (
        editText.length === 0 &&
        editingQueuedRun.existingAttachments.length === 0 &&
        newEditImages.length === 0 &&
        newEditFiles.length === 0
      ) {
        return;
      }
      queuedEditSaveInFlightRef.current = true;
      setIsSavingQueuedEdit(true);
      try {
        if (activeEnvironmentUnavailable) {
          const error = await waitForComposerDraftConnection(
            () => useComposerDraftStore.getState().getComposerDraft(editingQueuedRun.draftId),
            () => waitForSendConnection({ environmentId, input: undefined }),
          );
          if (error || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
            setThreadError(editingQueuedRun.threadId, error ?? CANNOT_CHANGE_CHATS_MESSAGE);
            return;
          }
        }
        const uploads = await prepareQueuedEditAttachments({
          existingAttachments: editingQueuedRun.existingAttachments,
          images: newEditImages,
          files: newEditFiles,
          readImage: readFileAsDataUrl,
          uploadFiles: async (files) => {
            const validateFiles = () => {
              const config =
                appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId) ?? null;
              const reason = fileAttachmentCapabilityBlockReason({
                files,
                attachmentUploadsCapabilityKnown: config !== null,
                supportsAttachmentUploads:
                  config?.environment.capabilities.attachmentUploads === true,
                maxFileAttachmentBytes:
                  config?.environment.capabilities.fileAttachments?.maxUploadBytes ?? null,
              });
              if (reason !== null) throw new Error(reason);
            };
            validateFiles();
            for (const file of files)
              startAttachmentUpload({
                environmentId,
                image: file,
                draftTarget: composerDraftTarget,
              });
            await awaitAttachmentUploads(files.map((file) => file.id));
            validateFiles();
            const uploaded = getUploadedAttachments({ environmentId, images: files });
            if (uploaded === null)
              throw new Error(
                "Some files were not uploaded. Try them again or remove them, then save.",
              );
            return uploaded;
          },
        });
        const result = await editQueuedRunCommand({
          environmentId: activeThread.environmentId,
          input: {
            threadId: editingQueuedRun.threadId,
            runId: editingQueuedRun.runId,
            text: editText.length === 0 ? ATTACHMENT_ONLY_BOOTSTRAP_PROMPT : editText,
            edit: {
              messageId: editingQueuedRun.messageId,
              attachments: uploads,
              context: {
                version: 1,
                records: [
                  ...new Map(
                    [
                      ...(editingQueuedRun.context?.records ?? []).filter(
                        (record) =>
                          !("attachmentId" in record) ||
                          editingQueuedRun.existingAttachments.some(
                            (attachment) => attachment.id === record.attachmentId,
                          ),
                      ),
                      ...(buildMessageContext({
                        terminalContexts: composerTerminalContexts.filter(
                          (context) => context.text.trim().length > 0,
                        ),
                        reviewComments: composerReviewComments,
                        previewAnnotations: composerPreviewAnnotations,
                        threadContexts: composerThreadContexts,
                        attachments: newEditAttachments.map((attachment, index) => ({
                          attachment,
                          attachmentId:
                            uploads[editingQueuedRun.existingAttachments.length + index]?.id ??
                            attachment.id,
                        })),
                      })?.records ?? []),
                    ].map((record) => [record.contextId, record] as const),
                  ).values(),
                ],
              },
            },
          },
        });
        if (result._tag === "Failure") {
          setThreadError(editingQueuedRun.threadId, "Could not save the edited queued message.");
          return;
        }
        setThreadError(editingQueuedRun.threadId, null);
        releaseDraftAttachments(newEditAttachments);
        completeQueuedEditSave({
          routeIsCurrent:
            currentRouteThreadKeyRef.current === routeThreadKey &&
            composerDraftKeyRef.current === composerTargetKey(editingQueuedRun.draftId),
          clearDraft: () => clearComposerDraftContent(editingQueuedRun.draftId),
          removeRecovered: () =>
            useRecoveredQueuedEdits.getState().remove(editingQueuedRun.draftId),
          clearPromptRef: () => {
            promptRef.current = "";
          },
          resetCursor: () => composerRef.current?.resetCursorState(),
          clearEditing: () =>
            setOpenQueuedEditId((current) =>
              current === editingQueuedRun.draftId ? null : current,
            ),
          focusComposer: scheduleComposerFocus,
        });
      } catch (error) {
        setThreadError(
          editingQueuedRun.threadId,
          error instanceof Error ? error.message : "Could not save the edited queued message.",
        );
      } finally {
        queuedEditSaveInFlightRef.current = false;
        setIsSavingQueuedEdit(false);
      }
      return;
    }
    const {
      trimmedPrompt: trimmed,
      sendableTerminalContexts: sendableComposerTerminalContexts,
      expiredTerminalContextCount,
      hasSendableContent,
    } = deriveComposerSendState({
      prompt: promptForSend,
      imageCount: composerImages.length + composerFiles.length,
      terminalContexts: composerTerminalContexts,
      elementContextCount:
        composerPreviewAnnotations.length +
        composerReviewComments.length +
        composerThreadContexts.length,
    });
    const feedbackCommand =
      ctxSelectedProvider === "codex" &&
      composerImages.length === 0 &&
      composerFiles.length === 0 &&
      sendableComposerTerminalContexts.length === 0 &&
      composerPreviewAnnotations.length === 0 &&
      composerReviewComments.length === 0 &&
      composerThreadContexts.length === 0
        ? parseCodexFeedbackCommand(trimmed)
        : null;
    if (feedbackCommand && multipleModelSelections === null) {
      if (!isServerThread || activeThread.activeProviderThreadId === null) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: "Start a Codex chat first",
            description: "Send a message before you submit feedback.",
          }),
        );
        return;
      }
      feedbackUploadsInFlightRef.current.add(routeThreadKey);
      await submitCodexFeedback({
        submission: {
          id: newMessageId(),
          command: trimmed,
          createdAt: new Date().toISOString(),
        },
        clearDraft: () => {
          promptRef.current = "";
          clearComposerDraftContent(composerDraftTarget);
          composerRef.current?.resetCursorState();
        },
        onUpdate: (submission) => {
          setFeedbackSubmissionsByThreadKey((current) => {
            const existing = current[routeThreadKey] ?? [];
            const found = existing.some((entry) => entry.id === submission.id);
            return {
              ...current,
              [routeThreadKey]: found
                ? existing.map((entry) => (entry.id === submission.id ? submission : entry))
                : [...existing, submission],
            };
          });
        },
        upload: () =>
          uploadThreadFeedback({
            environmentId: activeThread.environmentId,
            input: { threadId: activeThread.id, ...feedbackCommand },
          }),
      }).finally(() => {
        feedbackUploadsInFlightRef.current.delete(routeThreadKey);
      });

      return;
    }
    if (
      !directAnnotation &&
      pendingApprovals.length === 0 &&
      sendInteractionModeEnabled &&
      showPlanFollowUpPrompt &&
      activeProposedPlan &&
      composerImages.length === 0 &&
      composerFiles.length === 0
    ) {
      const followUp = resolvePlanFollowUpSubmission({
        draftText: promptForSend,
        planMarkdown: activeProposedPlan.planMarkdown,
      });
      const outgoingFollowUpText = formatOutgoingPrompt({
        provider: ctxSelectedProvider,
        model: ctxSelectedModel,
        models: ctxSelectedProviderModels,
        effort: ctxSelectedPromptEffort,
        text: followUp.text,
      });
      if (composerRef.current?.validateProviderInput(outgoingFollowUpText) === false) {
        return;
      }
      // The composer is cleared before the send resolves, so hold everything it carried: a
      // transient failure must give the prose and its context back, as the ordinary send does.
      // Snapshot exactly what was sent, copied, so later mutations cannot alias the backup.
      const followUpPromptSnapshot = promptRef.current;
      const followUpTerminalContexts = [...sendableComposerTerminalContexts];
      const followUpReviewComments = [...composerReviewComments];
      const followUpPreviewAnnotations = [...composerPreviewAnnotations];
      const followUpThreadContexts = [...composerThreadContexts];
      const followUpFingerprint = readDraftFingerprint();
      const followUpIds = idsForSend(readUnconfirmedSend(), followUpFingerprint, () => ({
        commandId: CommandId.make(randomUUID()),
        messageId: newMessageId(),
      }));
      holdSentDraft(composerDraftTarget, followUpIds);
      promptRef.current = "";
      clearComposerDraftContent(composerDraftTarget);
      composerRef.current?.resetCursorState();
      const followUpSent = await onSubmitPlanFollowUp({
        text: followUp.text,
        context: buildMessageContext({
          terminalContexts: sendableComposerTerminalContexts,
          reviewComments: composerReviewComments,
          previewAnnotations: composerPreviewAnnotations,
          threadContexts: composerThreadContexts,
        }),
        interactionMode: followUp.interactionMode,
        draftFingerprint: followUpFingerprint,
        ids: followUpIds,
      });
      if (followUpSent) settleSentDraft(followUpIds.messageId, "confirmed");
      if (!followUpSent) {
        const draftHasUserContent = composerDraftHasUserContent(
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
        );
        restorePlanFollowUpComposer({
          snapshot: {
            prompt: followUpPromptSnapshot,
            terminalContexts: followUpTerminalContexts,
            reviewComments: followUpReviewComments,
            previewAnnotations: followUpPreviewAnnotations,
            threadContexts: followUpThreadContexts,
          },
          draftHasUserContent,
          routeIsCurrent: currentRouteThreadKeyRef.current === routeThreadKey,
          writeComposerRefs: (snapshot) => {
            promptRef.current = snapshot.prompt;
            composerTerminalContextsRef.current = [...snapshot.terminalContexts];
          },
          writePrompt: (prompt) => setComposerDraftPrompt(composerDraftTarget, prompt),
          writeTerminalContexts: (contexts) =>
            setComposerDraftTerminalContexts(composerDraftTarget, [...contexts]),
          writeReviewComments: (comments) =>
            setComposerDraftReviewComments(composerDraftTarget, [...comments]),
          writePreviewAnnotations: (annotations) =>
            setComposerDraftPreviewAnnotations(composerDraftTarget, [...annotations]),
          writeThreadContexts: (records) =>
            setComposerDraftThreadContexts(composerDraftTarget, [...records]),
          resetCursor: (options) => composerRef.current?.resetCursorState(options),
        });
        const unconfirmed = unconfirmedSendRef.current;
        const isUnconfirmed = unconfirmed?.draftFingerprint === followUpFingerprint;
        if (draftHasUserContent && followUpPromptSnapshot.trim().length > 0) {
          // Settled when the toast closes: the newer draft is not this message.
          showFailedTextToast(followUpIds.messageId, followUpPromptSnapshot, isUnconfirmed);
        } else {
          settleSentDraft(followUpIds.messageId, isUnconfirmed ? "unconfirmed" : "failed");
        }
        if (!draftHasUserContent && unconfirmed && isUnconfirmed) {
          const restoredFingerprint = readDraftFingerprint();
          unconfirmedSendRef.current = { ...unconfirmed, draftFingerprint: restoredFingerprint };
          showSendRetry(
            "Message may not have been sent",
            "It's back in the composer. Trying again won't send it twice if it already arrived.",
            restoredFingerprint,
            retryThisSend,
          );
        }
      } else if (
        submissionIntent === "background" &&
        currentRouteThreadKeyRef.current === routeThreadKey
      ) {
        handleNewThreadInActiveProject();
      }
      return;
    }
    // Providers without the legacy toggle receive their native commands unchanged.
    const standaloneSlashCommand =
      sendInteractionModeEnabled &&
      composerImages.length === 0 &&
      composerFiles.length === 0 &&
      sendableComposerTerminalContexts.length === 0 &&
      composerPreviewAnnotations.length === 0 &&
      composerReviewComments.length === 0 &&
      composerThreadContexts.length === 0
        ? parseStandaloneComposerSlashCommand(trimmed)
        : null;
    if (standaloneSlashCommand && multipleModelSelections === null) {
      handleInteractionModeChange(standaloneSlashCommand);
      promptRef.current = "";
      clearComposerDraftContent(composerDraftTarget);
      composerRef.current?.resetCursorState();
      return;
    }
    if (!hasSendableContent) {
      if (expiredTerminalContextCount > 0) {
        const toastCopy = buildExpiredTerminalContextToastCopy(
          expiredTerminalContextCount,
          "empty",
        );
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: toastCopy.title,
            description: toastCopy.description,
          }),
        );
      }
      return;
    }
    if (!activeProject) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "Choose a project first",
          description: "This draft no longer points to an available project.",
        }),
      );
      return;
    }
    const threadIdForSend = activeThread.id;
    const isFirstMessage = !sendQueuesBehindSetup && (!isServerThread || activeMessageCount === 0);
    const baseBranchForWorktree =
      isFirstMessage && sendEnvMode === "worktree" && !activeThread.worktreePath
        ? activeThreadBranch
        : null;

    // In worktree mode, require an explicit base branch so we don't silently
    // fall back to local execution when branch selection is missing.
    const shouldCreateWorktree =
      isFirstMessage && sendEnvMode === "worktree" && !activeThread.worktreePath;
    if (shouldCreateWorktree && !activeThreadBranch) {
      setThreadError(threadIdForSend, "Select a base branch before sending in New worktree mode.");
      return;
    }

    const modelPick = isLocalDraftThread
      ? useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.modelPick
      : undefined;
    const composerImagesSnapshot = [...composerImages];
    const composerFilesSnapshot = [...composerFiles];
    const composerAttachmentsSnapshot = [...composerImagesSnapshot, ...composerFilesSnapshot];
    const composerTerminalContextsSnapshot = [...sendableComposerTerminalContexts];
    const composerPreviewAnnotationsSnapshot = [...composerPreviewAnnotations];
    const composerReviewCommentsSnapshot: ReviewCommentContext[] = [...composerReviewComments];
    const composerThreadContextsSnapshot = [...composerThreadContexts];
    // Expired terminal excerpts are not sent; their chips leave the text with them.
    const messageTextForSend = sentPromptText(
      composerTerminalContexts
        .filter((context) => !composerTerminalContextsSnapshot.includes(context))
        .reduce(
          (text, context) =>
            removeInlineContextReference(text, terminalContextReference(context).contextId).prompt,
          promptForSend,
        ),
    );
    // Records bind attachments by the id each side knows: the local id for the optimistic
    // row, the upload id (or local id on the data-URL path) on the wire; the server
    // rebinds them to the persisted id.
    const buildOutgoingMessageContext = (attachmentIds: ReadonlyArray<string>) =>
      buildMessageContext({
        terminalContexts: composerTerminalContextsSnapshot,
        reviewComments: composerReviewCommentsSnapshot,
        previewAnnotations: composerPreviewAnnotationsSnapshot,
        threadContexts: composerThreadContextsSnapshot,
        attachments: composerAttachmentsSnapshot.map((attachment, index) => ({
          attachment,
          attachmentId: attachmentIds[index] ?? attachment.id,
        })),
      });
    const outgoingMessageContext = buildOutgoingMessageContext(
      composerAttachmentsSnapshot.map((attachment) => attachment.id),
    );
    // Sending an unconfirmed draft again keeps its ids, so the server answers from its receipt.
    const submittedDraftFingerprint = readDraftFingerprint();
    const { commandId: commandIdForSend, messageId: messageIdForSend } = idsForSend(
      readUnconfirmedSend(),
      submittedDraftFingerprint,
      () => ({ commandId: CommandId.make(randomUUID()), messageId: newMessageId() }),
    );
    const messageCreatedAt = new Date().toISOString();
    const turnDispatchMode =
      sendQueuesBehindSetup && dispatchMode !== "steer" ? "queue" : dispatchMode;
    const shouldQueueBehindActiveRun =
      sendQueuesBehindSetup || (phase === "running" && dispatchMode === "queue");
    const outgoingMessageText = formatOutgoingPrompt({
      provider: ctxSelectedProvider,
      model: ctxSelectedModel,
      models: ctxSelectedProviderModels,
      effort: ctxSelectedPromptEffort,
      text: messageTextForSend || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
    });
    if (composerRef.current?.validateProviderInput(outgoingMessageText) === false) {
      return;
    }

    const readLiveAttachmentCapabilities = () => {
      const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId) ?? null;
      const liveSupportsAttachmentUploads =
        config?.environment.capabilities.attachmentUploads === true;
      return {
        supportsAttachmentUploads: liveSupportsAttachmentUploads,
        fileBlockReason: fileAttachmentCapabilityBlockReason({
          files: composerFilesSnapshot,
          attachmentUploadsCapabilityKnown: config !== null,
          supportsAttachmentUploads: liveSupportsAttachmentUploads,
          maxFileAttachmentBytes:
            config?.environment.capabilities.fileAttachments?.maxUploadBytes ?? null,
        }),
      };
    };

    const multipleTargets = [];
    for (const selection of multipleModelSelections ?? []) {
      const provider = providerInstanceEntries.find(
        (entry) => entry.instanceId === selection.instanceId,
      );
      if (!provider?.enabled || !provider.isAvailable || provider.status !== "ready") {
        setThreadError(threadIdForSend, `Provider for ${selection.model} is unavailable.`);
        return;
      }
      const providerBlockReason = getAntigravitySendBlockReason(provider.snapshot, selection.model);
      if (providerBlockReason) {
        setThreadError(threadIdForSend, providerBlockReason);
        return;
      }
      const providerState = getComposerProviderState({
        provider: provider.driverKind,
        model: selection.model,
        models: provider.models,
        modelOptions: selection.options,
        promptInjectionState: getComposerPromptInjectionState(messageTextForSend),
        planModeEnabled: settings.planModeEnabled,
      });
      const text = formatOutgoingPrompt({
        provider: provider.driverKind,
        model: selection.model,
        models: provider.models,
        effort: providerState.promptEffort,
        text: messageTextForSend || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
      });
      if (composerRef.current?.validateProviderInput(text) === false) return;
      multipleTargets.push({
        selection: createModelSelection(
          selection.instanceId,
          selection.model,
          providerState.modelOptionsForDispatch,
        ),
        text,
        interactionMode: resolveComposerInteractionMode({
          planModeEnabled: settings.planModeEnabled,
          provider: provider.snapshot,
          interactionMode: sendInteractionMode,
        }).interactionMode,
      });
    }

    // The chat itself takes over from the "just sent" state, so the end of the send leaves it.
    let shownByChat = false;
    const { send, settle } = claimSend();
    messageSendRef.current = send;
    let delivered = false;
    const prepareSendStep = async <A,>(step: Promise<AtomCommandResult<A, unknown>>) => {
      const result = await settle(step);
      if (result._tag === "Failure") {
        const error = squashAtomCommandFailure(result);
        if (error instanceof SendTimeoutError) throw error;
      }
      return result;
    };
    try {
      unconfirmedSendRef.current = null;
      toastManager.close(unconfirmedSendToastId(routeThreadKey));
      const sendGeneration = ++composerSendGenerationRef.current;
      if (activeEnvironmentUnavailable) {
        // Keep the durable draft intact during an outage. Navigation can change the
        // visible composer; delivery and its draft check still target the original chat.
        appAtomRegistry.update(fanoutStateAtom, (current) => ({
          ...current,
          waitingForConnection: true,
        }));
        const error = await waitForComposerDraftConnection(
          () => useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
          () => prepareSendStep(waitForSendConnection({ environmentId, input: undefined })),
        ).finally(() => {
          appAtomRegistry.update(fanoutStateAtom, (current) => ({
            ...current,
            waitingForConnection: false,
          }));
        });
        if (error || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
          setThreadError(threadIdForSend, error ?? CANNOT_CHANGE_CHATS_MESSAGE);
          return;
        }
        send.generation = connectedGeneration(readSendConnection());
      }
      const attachmentCapabilitiesBeforeUpload = readLiveAttachmentCapabilities();
      if (attachmentCapabilitiesBeforeUpload.fileBlockReason !== null) {
        setThreadError(threadIdForSend, attachmentCapabilitiesBeforeUpload.fileBlockReason);
        return;
      }
      const turnUsesAttachmentUploads =
        composerFilesSnapshot.length > 0
          ? attachmentCapabilitiesBeforeUpload.supportsAttachmentUploads
          : supportsAttachmentUploads;
      if (turnUsesAttachmentUploads && composerAttachmentsSnapshot.length > 0) {
        for (const attachment of composerAttachmentsSnapshot) {
          const upload =
            readAttachmentUpload(attachment.id)?.status === "failed"
              ? retryAttachmentUpload
              : startAttachmentUpload;
          upload({
            environmentId,
            image: attachment,
            draftTarget: composerDraftTarget,
          });
        }
      }

      if (
        shouldDockDraftHeroForSubmission({ isDraftHeroState, activeThreadKey, submissionIntent }) &&
        activeThreadKey
      ) {
        const docking = runMobileComposerTransition(
          () => {
            if (sendInFlightRef.current !== send) return;
            captureDraftHeroComposerRect();
            setDockedDraftHeroThreadKey(activeThreadKey);
          },
          {
            active: panelAnimationsActive,
            durationMs: panelAnimationDurationMs,
          },
        );
        // Awaiting only a real transition keeps an inline dock in the same render as the send.
        if (docking) await prepareSendStep(settlePromise(() => docking));
      }

      const attachmentCapabilitiesBeforeDispatch = readLiveAttachmentCapabilities();
      if (
        !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
        attachmentCapabilitiesBeforeDispatch.fileBlockReason !== null
      ) {
        setThreadError(
          threadIdForSend,
          attachmentCapabilitiesBeforeDispatch.fileBlockReason ?? CANNOT_CHANGE_CHATS_MESSAGE,
        );
        setDockedDraftHeroThreadKey((currentThreadKey) =>
          currentThreadKey === activeThreadKey ? null : currentThreadKey,
        );
        return;
      }
      const prepareTurnAttachments = (stage?: () => void) =>
        prepareComposerSendAttachments({
          environmentId,
          attachments: composerAttachmentsSnapshot,
          usesAttachmentUploads: turnUsesAttachmentUploads,
          ...(stage ? { stage } : {}),
          readImage: readFileAsDataUrl,
          readFileBlockReason: () => readLiveAttachmentCapabilities().fileBlockReason,
        });
      let preparedAttachments: AtomCommandSuccess<
        Awaited<ReturnType<typeof prepareTurnAttachments>>
      > | null = null;
      if (approvalIdsAtSend.length > 0) {
        // Declining approvals is irreversible, so prepare the redirect's attachments first.
        const preparation = await prepareSendStep(prepareTurnAttachments());
        if (preparation._tag === "Failure") {
          setDockedDraftHeroThreadKey((current) => (current === activeThreadKey ? null : current));
          const error = squashAtomCommandFailure(preparation);
          setThreadError(
            threadIdForSend,
            error instanceof Error
              ? error.message
              : "Could not prepare attachments. Your message was not sent.",
          );
          return;
        }
        preparedAttachments = preparation.value;
        const redirect = await prepareSendStep(
          settlePromise(() =>
            prepareApprovalRedirect({
              threadKey: routeThreadKey,
              approvalIds: approvalIdsAtSend,
              draftFingerprint: draftFingerprintAtSend,
              readState: () => ({
                threadKey: currentRouteThreadKeyRef.current,
                approvals: pendingApprovalsRef.current,
                responding: respondingRequestIdsRef.current,
                blockingRequest: blockingRedirectRequestRef.current,
                draftFingerprint: approvalRedirectDraftFingerprint(
                  useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
                ),
                pendingDraftWork: pendingDraftWork.has(composerTargetKey(composerDraftTarget)),
              }),
              respond: (requestId) =>
                sendInFlightRef.current === send && Date.now() < send.deadlineMs
                  ? onRespondToApproval(requestId, "decline")
                  : Promise.resolve(undefined),
            }),
          ),
        );
        const redirectResult = redirect._tag === "Success" ? redirect.value : "approval-failed";
        if (redirectResult !== "ready") {
          setDockedDraftHeroThreadKey((current) => (current === activeThreadKey ? null : current));
          if (currentRouteThreadKeyRef.current === routeThreadKey) {
            setThreadError(threadIdForSend, approvalRedirectProblem(redirectResult));
          } else {
            toastManager.add(
              stackedThreadToast({
                type: "warning",
                title: "Message not sent",
                description: `You left “${privateNameNow("Chat", activeThread.id, activeThread.title)}” before its approval was declined. The message is still in its composer.`,
              }),
            );
          }
          return;
        }
      } else if (
        currentRouteThreadKeyRef.current === routeThreadKey &&
        (pendingApprovalsRef.current.length > 0 || blockingRedirectRequestRef.current)
      ) {
        setThreadError(threadIdForSend, REQUEST_BEFORE_SEND);
        return;
      }
      if (approvalIdsAtSend.length > 0) {
        const liveCapabilities = readLiveAttachmentCapabilities();
        if (
          !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
          liveCapabilities.fileBlockReason !== null
        ) {
          setDockedDraftHeroThreadKey((current) => (current === activeThreadKey ? null : current));
          setThreadError(
            threadIdForSend,
            liveCapabilities.fileBlockReason ?? CANNOT_CHANGE_CHATS_MESSAGE,
          );
          return;
        }
      }
      if (sendInFlightRef.current !== send) return;
      // A send queued behind setup leaves the first send's dispatch and setup card alone.
      if (sendQueuesBehindSetup) {
        setSetupQueueSendThreadKey(activeThreadKey);
      } else {
        beginLocalDispatch({
          messageId: messageIdForSend,
          preparingWorktree: multipleModelSelections !== null || Boolean(baseBranchForWorktree),
          // Only a draft has a background submission to hide behind its hero.
          submissionIntent:
            submissionIntent === "background" && !isLocalDraftThread
              ? "foreground"
              : submissionIntent,
        });
        setWorktreeSetupRef(
          multipleModelSelections === null && baseBranchForWorktree
            ? {
                environmentId: activeThread.environmentId,
                threadId: threadIdForSend,
                ownerKey: worktreeSetupOwnerKey,
              }
            : null,
        );
      }

      const removeOptimisticMessage = () => {
        setOptimisticUserMessages((existing) => {
          const removed = existing.filter((message) => message.id === messageIdForSend);
          for (const message of removed) revokeUserMessagePreviewUrls(message);
          const next = existing.filter((message) => message.id !== messageIdForSend);
          return next.length === existing.length ? existing : next;
        });
      };
      const restoreSentDraft = () => {
        // The composer shows the answer to an open question, and its next key replaces the draft.
        // Asked of the chat itself: the view can be gone or show another chat by now.
        if (draftFollowsAnswer(routeThreadRef)) return false;
        const restored = restoreFailedComposerSendDraft(composerDraftTarget, {
          prompt: messageTextForSend,
          images: composerImagesSnapshot,
          files: composerFilesSnapshot,
          terminalContexts: composerTerminalContextsSnapshot,
          previewAnnotations: composerPreviewAnnotationsSnapshot,
          reviewComments: composerReviewCommentsSnapshot,
          threadContexts: composerThreadContextsSnapshot,
        });
        if (restored === null) return false;
        if (currentRouteThreadKeyRef.current === routeThreadKey) {
          promptRef.current = restored.prompt;
          composerImagesRef.current = restored.images;
          composerFilesRef.current = restored.files;
          composerTerminalContextsRef.current = restored.terminalContexts;
          composerRef.current?.resetCursorState({
            cursor: collapseExpandedComposerCursor(restored.prompt, restored.prompt.length),
            prompt: restored.prompt,
            detectTrigger: true,
          });
        }
        return true;
      };
      const stageMessage = () => {
        const optimisticAttachments = composerAttachmentsSnapshot.map((attachment) =>
          attachment.type === "image"
            ? {
                type: "image" as const,
                id: attachment.id,
                name: attachment.name,
                mimeType: attachment.mimeType,
                sizeBytes: attachment.sizeBytes,
                previewUrl: attachment.previewUrl,
                ...(attachment.source ? { source: attachment.source } : {}),
              }
            : {
                type: "file" as const,
                id: attachment.id,
                name: attachment.name,
                mimeType: attachment.mimeType,
                sizeBytes: attachment.sizeBytes,
                downloadable: false,
                ...(attachment.source ? { source: attachment.source } : {}),
              },
        );
        if (!shouldQueueBehindActiveRun) {
          // A sent turn returns to the live edge and anchors its new transcript
          // row. Queued input stays in the composer queue and must not move the
          // timeline away from the provider work already in flight.
          isAtEndRef.current = true;
          timelineScrollModeRef.current = "anchoring-new-turn";
          liveFollowUserScrollGenerationRef.current = anchorUserScrollGenerationRef.current;
          setTimelineLiveFollowEnabled(true);
          pendingTimelineAnchorRef.current = messageIdForSend;
          activeTimelineAnchorIndexRef.current = null;
          showScrollDebouncer.current.cancel();
          setShowScrollToBottom(false);
          setTimelineAnchor({
            threadKey: scopedThreadKey(scopeThreadRef(activeThread.environmentId, threadIdForSend)),
            messageId: messageIdForSend,
          });
        }
        setOptimisticUserMessages((existing) => [
          ...existing,
          {
            id: messageIdForSend,
            role: "user",
            text: outgoingMessageText,
            ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
            ...(outgoingMessageContext !== undefined ? { context: outgoingMessageContext } : {}),
            runId: null,
            createdAt: messageCreatedAt,
            updatedAt: messageCreatedAt,
            streaming: false,
            ...(shouldQueueBehindActiveRun
              ? { inputIntent: "queued_turn" as const }
              : phase === "running" && dispatchMode === "steer"
                ? { inputIntent: "steer" as const }
                : {}),
          },
        ]);
        setThreadError(threadIdForSend, null);
        if (expiredTerminalContextCount > 0) {
          const toastCopy = buildExpiredTerminalContextToastCopy(
            expiredTerminalContextCount,
            "omitted",
          );
          toastManager.add(
            stackedThreadToast({
              type: "warning",
              title: toastCopy.title,
              description: toastCopy.description,
            }),
          );
        }
        holdSentDraft(composerDraftTarget, {
          commandId: commandIdForSend,
          messageId: messageIdForSend,
        });
        clearComposerDraftContent(composerDraftTarget);
        // The prompt ref and cursor belong to the thread on screen, which may no longer be this one.
        if (currentRouteThreadKeyRef.current === routeThreadKey) {
          promptRef.current = "";
          composerRef.current?.resetCursorState();
        }
      };
      // Approval redirects have already prepared their attachments before declining.
      if (preparedAttachments !== null) stageMessage();
      const turnAttachmentsPromise =
        preparedAttachments !== null
          ? Promise.resolve(AsyncResult.success(preparedAttachments))
          : prepareTurnAttachments(stageMessage);
      if (multipleModelSelections !== null) {
        const failedSelections: ModelSelection[] = [];
        let releasedComposer = false;
        const clearedDraftSnapshot = useComposerDraftStore
          .getState()
          .getComposerDraft(composerDraftTarget);
        const submittedSelections = multipleModelSelectionsRef.current;
        const canRestoreDraft = () =>
          currentRouteThreadKeyRef.current === routeThreadKey &&
          composerSendGenerationRef.current === sendGeneration &&
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget) ===
            clearedDraftSnapshot &&
          multipleModelSelectionsRef.current === submittedSelections;
        const sentFrom = router.state.location.pathname;
        const startedThreadIdsBySelection = new Map<ModelSelection, ThreadId>();
        try {
          const attachmentsResult = await settle(turnAttachmentsPromise);
          if (attachmentsResult._tag === "Failure")
            throw squashAtomCommandFailure(attachmentsResult);
          const attachments = attachmentsResult.value;
          const fileBlockReason = readLiveAttachmentCapabilities().fileBlockReason;
          if (fileBlockReason !== null) throw new Error(fileBlockReason);
          const context = buildOutgoingMessageContext(
            attachments.map((attachment, index) =>
              "id" in attachment && attachment.id !== undefined
                ? attachment.id
                : composerAttachmentsSnapshot[index]!.id,
            ),
          );
          const title = deriveThreadTitleSeed({
            text:
              assistantCitationsToPlainText(stripInlineContextReferences(trimmed)).trim() ||
              composerAttachmentsSnapshot[0]?.name ||
              "New thread",
            attachments: [],
          });
          const comparedTargets = multipleTargets.map((target) => {
            const retryKey = JSON.stringify([
              routeThreadKey,
              target.selection.instanceId,
              target.selection.model,
            ]);
            const uncertainThreadId = uncertainMultipleSubmissionsRef.current.get(retryKey);
            const targetThreadId = uncertainThreadId ?? newThreadId();
            return { target, retryKey, uncertainThreadId, targetThreadId };
          });
          const startAll = () =>
            comparedTargets.map(async ({ target, retryKey, uncertainThreadId, targetThreadId }) => {
              let requestMayHaveStarted = false;
              try {
                if (uncertainThreadId) {
                  throw new Error(
                    "The previous request may have started. Open its chat to check before sending again.",
                  );
                }
                const supportsInlineMessageContext =
                  appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment
                    .capabilities.inlineMessageContext === true;
                requestMayHaveStarted = true;
                const result = await startThreadTurn({
                  environmentId,
                  input: comparisonThreadInput({
                    projectId: activeProject.id,
                    workspaceRoot: activeProject.workspaceRoot,
                    title,
                    isGitRepo,
                    baseBranch: activeThreadBranch,
                    startFromOrigin,
                    turn: {
                      threadId: targetThreadId,
                      message: {
                        messageId: newMessageId(),
                        role: "user",
                        text:
                          context && !supportsInlineMessageContext
                            ? serializeLegacyContextMessage({
                                text: target.text,
                                records: context.records,
                              })
                            : target.text,
                        attachments,
                        ...(context && supportsInlineMessageContext ? { context } : {}),
                      },
                      modelSelection: target.selection,
                      titleSeed: title,
                      runtimeMode,
                      interactionMode: target.interactionMode,
                      createdAt: messageCreatedAt,
                    },
                  }),
                });
                if (result._tag === "Failure") {
                  const error = squashAtomCommandFailure(result);
                  if (wasBootstrapThreadDeleted(error) || wasBootstrapThreadNotCreated(error)) {
                    requestMayHaveStarted = false;
                  }
                  throw error;
                }
                await applyDraftSubagentsChoice(targetThreadId);
                startedThreadIdsBySelection.set(target.selection, targetThreadId);
              } catch (error) {
                if (
                  requestMayHaveStarted &&
                  !uncertainMultipleSubmissionsRef.current.has(retryKey)
                ) {
                  uncertainMultipleSubmissionsRef.current.set(retryKey, targetThreadId);
                }
                failedSelections.push(target.selection);
                const retainedThreadId = uncertainMultipleSubmissionsRef.current.get(retryKey);
                const failureToastId = toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: `Could not start ${target.selection.model}`,
                    description: error instanceof Error ? error.message : "Could not send message.",
                    ...(retainedThreadId
                      ? {
                          timeout: 0,
                          data: {
                            secondaryActionProps: {
                              children: "Allow sending again",
                              onClick: () => {
                                void readLocalApi()
                                  ?.dialogs.confirm(
                                    "The previous request may already be running. Check its chat first. Allow another send that could create a duplicate chat?",
                                  )
                                  .then(
                                    (confirmed) => {
                                      if (
                                        confirmed &&
                                        uncertainMultipleSubmissionsRef.current.get(retryKey) ===
                                          retainedThreadId
                                      ) {
                                        uncertainMultipleSubmissionsRef.current.delete(retryKey);
                                        toastManager.close(failureToastId);
                                      }
                                    },
                                    () => undefined,
                                  );
                              },
                            },
                          },
                          actionProps: {
                            children: "Open chat",
                            onClick: () => {
                              if (
                                openQuestThread({
                                  environmentId,
                                  threadId: retainedThreadId,
                                  title:
                                    readThreadShell(scopeThreadRef(environmentId, retainedThreadId))
                                      ?.title ?? "Chat",
                                })
                              )
                                return;
                              void navigate({
                                to: "/$environmentId/$threadId",
                                params: buildThreadRouteParams(
                                  scopeThreadRef(environmentId, retainedThreadId),
                                ),
                              });
                            },
                          },
                        }
                      : {}),
                  }),
                );
              }
            });
          const { started: startedThreadIds, grouped } = await startCompared({
            comparison: {
              id: newThreadId(),
              title,
              threadIds: comparedTargets.map(({ targetThreadId }) => targetThreadId),
            },
            update: async (input) =>
              (await updateChatTabs({ environmentId, input }))._tag === "Success",
            start: async () => {
              const starts = Promise.all(startAll());
              // Each request now owns its background thread. The original draft is
              // ready for another prompt while checkout and setup scripts finish.
              removeOptimisticMessage();
              setDockedDraftHeroThreadKey((current) =>
                current === activeThreadKey ? null : current,
              );
              releaseSend(send);
              resetLocalDispatch(messageIdForSend);
              releasedComposer = true;
              await starts;
              return {
                // Selection order, even when providers start at different speeds.
                started: comparedTargets.flatMap(
                  ({ target }) => startedThreadIdsBySelection.get(target.selection) ?? [],
                ),
                uncertain: comparedTargets.some(({ retryKey }) =>
                  uncertainMultipleSubmissionsRef.current.has(retryKey),
                ),
              };
            },
          });
          if (startedThreadIds.length >= 2) {
            if (!grouped) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Chats started, but could not group them",
                  description: "Your chats are in the sidebar. Open them to continue.",
                }),
              );
            } else {
              setMultipleModelSelections(null);
              arriveAtComparison(
                router,
                sentFrom,
                scopeThreadRef(environmentId, startedThreadIds[0]!),
              );
            }
          } else if (startedThreadIds.length > 0) {
            toastManager.add(
              stackedThreadToast({
                type: "success",
                title: "Started one chat",
                description: "The other models could not start. Your chat is in the sidebar.",
              }),
            );
          }
          if (failedSelections.length === 0 && turnUsesAttachmentUploads) {
            releaseDraftAttachments(composerAttachmentsSnapshot);
          }
        } catch (error) {
          failedSelections.push(...multipleModelSelections);
          setThreadError(
            threadIdForSend,
            error instanceof Error ? error.message : "Could not send messages.",
          );
        } finally {
          removeOptimisticMessage();
          const restoreFailedDraft = () => {
            if (!restoreSentDraft()) return;
            settleSentDraft(messageIdForSend, "failed");
            setMultipleModelSelections(failedSelections);
          };
          if (failedSelections.length === 0) {
            delivered = true;
            settleSentDraft(messageIdForSend, "confirmed");
          } else {
            if (canRestoreDraft() && composerRef.current) {
              restoreFailedDraft();
            } else {
              const recoveryToastId = toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "A background prompt could not be sent",
                  description:
                    "Your newer draft is unchanged. Restore the failed prompt when this composer is empty.",
                  timeout: 0,
                  data: {
                    onClose: () => settleSentDraft(messageIdForSend, "failed"),
                    ...(messageTextForSend.trim().length > 0
                      ? {
                          secondaryActionProps: {
                            children: "Copy message",
                            onClick: () => {
                              void writeTextToClipboard(messageTextForSend, "failed message").catch(
                                () => undefined,
                              );
                            },
                          },
                        }
                      : {}),
                  },
                  actionProps: {
                    children: "Restore prompt",
                    onClick: () => {
                      if (
                        !draftId ||
                        !useComposerDraftStore.getState().getDraftSession(draftId) ||
                        isSendInFlight() ||
                        composerDraftHasUserContent(
                          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
                        )
                      ) {
                        toastManager.update(recoveryToastId, {
                          description:
                            "Return to the original draft and send or clear its current prompt before restoring.",
                        });
                        return;
                      }
                      restoreFailedDraft();
                      void navigate({ to: "/draft/$draftId", params: { draftId } });
                      toastManager.close(recoveryToastId);
                    },
                  },
                }),
              );
            }
          }
          if (!releasedComposer) {
            setDockedDraftHeroThreadKey((current) =>
              current === activeThreadKey ? null : current,
            );
            releaseSend(send);
            resetLocalDispatch(messageIdForSend);
          }
        }
        return;
      }

      let firstComposerImageName: string | null = null;
      if (composerImagesSnapshot.length > 0) {
        const firstComposerImage = composerImagesSnapshot[0];
        if (firstComposerImage) {
          firstComposerImageName = firstComposerImage.name;
        }
      }
      let titleSeed = assistantCitationsToPlainText(stripInlineContextReferences(trimmed)).trim();
      if (!titleSeed) {
        if (firstComposerImageName) {
          titleSeed = `Image: ${firstComposerImageName}`;
        } else if (composerFilesSnapshot[0]) {
          titleSeed = `File: ${composerFilesSnapshot[0].name}`;
        } else if (composerTerminalContextsSnapshot.length > 0) {
          titleSeed = formatTerminalContextLabel(composerTerminalContextsSnapshot[0]!);
        } else if (composerReviewCommentsSnapshot.length > 0) {
          titleSeed = `Review: ${reviewCommentContextLabel(composerReviewCommentsSnapshot[0]!)}`;
        } else if (composerPreviewAnnotationsSnapshot.length > 0) {
          titleSeed = previewAnnotationContextLabel(composerPreviewAnnotationsSnapshot[0]!);
        } else {
          titleSeed = "New thread";
        }
      }
      const title = deriveThreadTitleSeed({ text: titleSeed, attachments: [] });
      const threadCreateModelSelection = createModelSelection(
        ctxSelectedModelSelection.instanceId,
        ctxSelectedModel || activeProjectDefaultModelSelection?.model || DEFAULT_MODEL,
        ctxSelectedModelSelection.options,
      );

      let failure: AtomCommandResult<unknown, unknown> | null = null;

      if (failure === null && isServerThread) {
        const settingsRequest = persistThreadSettingsForNextTurn({
          threadId: threadIdForSend,
          createdAt: messageCreatedAt,
          ...(localCheckoutBranchMismatch
            ? { branch: localCheckoutBranchMismatch.currentBranch }
            : {}),
          runtimeMode,
          interactionMode: sendInteractionMode,
        });
        const settingsResult = await settle(settingsRequest);
        if (settingsResult._tag === "Failure") {
          failure = settingsResult;
        }
      }

      const turnAttachmentsResult =
        failure ??
        (await settle(
          settlePromise(async () => {
            const prepared = await turnAttachmentsPromise;
            if (prepared._tag === "Failure") throw squashAtomCommandFailure(prepared);
            // Settings persistence can outlast uploads and a reconnect can change file support.
            const liveFileBlockReason = readLiveAttachmentCapabilities().fileBlockReason;
            if (liveFileBlockReason !== null) throw new Error(liveFileBlockReason);
            return prepared.value;
          }),
        ));
      if (failure === null && turnAttachmentsResult._tag === "Failure") {
        failure = turnAttachmentsResult;
      }

      let backgroundDraftOpened = false;
      let turnStartSucceeded = false;
      if (failure === null && turnAttachmentsResult._tag === "Success") {
        const bootstrap =
          isLocalDraftThread || baseBranchForWorktree
            ? {
                ...(isLocalDraftThread
                  ? {
                      createThread: {
                        projectId: activeProject.id,
                        title,
                        modelSelection: threadCreateModelSelection,
                        ...(modelPick?.model === threadCreateModelSelection.model && { modelPick }),
                        ...(autoModelSelected && { autoModel: true }),
                        runtimeMode,
                        interactionMode: sendInteractionMode,
                        branch: activeThreadBranch,
                        worktreePath: activeThread.worktreePath,
                        createdAt: activeThread.createdAt,
                      },
                    }
                  : {}),
                ...(baseBranchForWorktree
                  ? {
                      prepareWorktree: {
                        projectCwd: activeProject.workspaceRoot,
                        baseBranch: baseBranchForWorktree,
                        ...(startFromOrigin ? { startFromOrigin: true } : {}),
                      },
                      runSetupScript: true,
                    }
                  : {}),
              }
            : undefined;
        const backgroundThreadRef =
          submissionIntent === "background" && isLocalDraftThread
            ? scopeThreadRef(environmentId, threadIdForSend)
            : null;
        if (backgroundThreadRef) beginBackgroundDraftSubmissionByRef(backgroundThreadRef);
        // The send now belongs to the session it dispatches on.
        send.generation = connectedGeneration(readSendConnection()) ?? send.generation;
        const startPromise = startThreadTurn({
          environmentId,
          input: {
            commandId: commandIdForSend,
            threadId: threadIdForSend,
            message: {
              messageId: messageIdForSend,
              role: "user",
              text: outgoingMessageText,
              attachments: turnAttachmentsResult.value,
              ...(() => {
                const context = buildOutgoingMessageContext(
                  turnAttachmentsResult.value.map((attachment, index) =>
                    "id" in attachment && attachment.id !== undefined
                      ? attachment.id
                      : composerAttachmentsSnapshot[index]!.id,
                  ),
                );
                if (context === undefined) return {};
                // Read the capability at dispatch time: the upload and persistence
                // awaits above can span a server reconnect that changes it. Servers
                // from before inline context drop the records and forward the links
                // as literal text, so their turns carry the payload the legacy way.
                const supportsInlineMessageContext =
                  appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment
                    .capabilities.inlineMessageContext === true;
                if (!supportsInlineMessageContext) {
                  return {
                    text: serializeLegacyContextMessage({
                      text: outgoingMessageText,
                      records: context.records,
                    }),
                  };
                }
                return { context };
              })(),
            },
            ...(isLocalDraftThread ? { modelSelection: ctxSelectedModelSelection } : {}),
            titleSeed: title,
            runtimeMode,
            interactionMode: sendInteractionMode,
            dispatchMode: turnDispatchMode,
            ...(bootstrap ? { bootstrap } : {}),
            createdAt: messageCreatedAt,
          },
        });
        const startResultPromise = settle(startPromise);
        if (backgroundThreadRef) {
          markPromotedDraftThreadByRef(backgroundThreadRef);
          try {
            const opened = await settle(
              settlePromise(() =>
                handleNewThread(
                  scopeProjectRef(activeProject.environmentId, activeProject.id),
                  resolveBackgroundDraftWorkspaceOptions({
                    envMode: sendEnvMode,
                    branch: activeThreadBranch,
                    startFromOrigin,
                  }),
                ),
              ),
            );
            if (opened._tag === "Failure") throw squashAtomCommandFailure(opened);
            backgroundDraftOpened = Boolean(opened.value);
          } catch (error) {
            clearBackgroundDraftSubmissionByRef(backgroundThreadRef);
            toastManager.add(
              stackedThreadToast({
                type: "warning",
                title: "Could not open a fresh composer",
                description: error instanceof Error ? error.message : undefined,
              }),
            );
          }
        }
        const startResult = await startResultPromise;
        if (startResult._tag === "Failure") {
          failure = startResult;
        } else {
          turnStartSucceeded = true;
          delivered = true;
          settleSentDraft(messageIdForSend, "confirmed");
          // A turn that already runs keeps the chat busy by itself, and a background send or
          // several chats at once leave nothing here to wait for.
          if (
            phase === "running" ||
            shouldQueueBehindActiveRun ||
            submissionIntent === "background" ||
            multipleModelSelections !== null
          ) {
            resetLocalDispatch(messageIdForSend);
          } else {
            acceptLocalDispatch(messageIdForSend);
            shownByChat = true;
          }
          if (shouldQueueBehindActiveRun) {
            setOptimisticUserMessages((messages) =>
              messages.map((message) =>
                message.id === messageIdForSend ? { ...message, acknowledged: true } : message,
              ),
            );
          }
          if (isLocalDraftThread && draftThread?.subagentsEnabled !== undefined) {
            await settle(settlePromise(() => applyDraftSubagentsChoice(threadIdForSend)));
          }
          if (sendCtx.autoModelFeedback && multipleModelSelections === null) {
            markAutoModelSent?.();
            if (
              canRecordAutoModelFeedback &&
              serverConfig?.environment.capabilities.autoModelFeedback === true
            ) {
              void recordAutoModelFeedback({
                environmentId,
                input: {
                  threadId: threadIdForSend,
                  at: messageCreatedAt,
                  task: autoTaskKind(messageTextForSend),
                  ...sendCtx.autoModelFeedback,
                  chosenModel: ctxSelectedModelSelection,
                },
              }).catch(() => undefined);
            }
          }
          // The turn is under way and will spend quota, so that thread's limits
          // snapshot is stale. Uploads may have outlasted a navigation, so only
          // the sending thread's panel clears.
          clearUsageLimitsFor(routeThreadKey);
          if (turnUsesAttachmentUploads) {
            releaseDraftAttachments(composerAttachmentsSnapshot);
          }
          acknowledgeActiveThreadWoke();
          if (backgroundThreadRef) {
            if (backgroundDraftOpened || currentRouteThreadKeyRef.current !== routeThreadKey) {
              finalizePromotedDraftThreadByRef(backgroundThreadRef);
            } else {
              clearBackgroundDraftSubmissionByRef(backgroundThreadRef);
            }
            if (backgroundDraftOpened) {
              toastManager.add(
                stackedThreadToast({
                  type: "success",
                  title: "Started in background",
                  timeout: 5_000,
                  actionProps: {
                    children: "Open",
                    onClick: () => {
                      if (
                        openQuestThread({
                          ...backgroundThreadRef,
                          title: readThreadShell(backgroundThreadRef)?.title ?? "Chat",
                        })
                      )
                        return;
                      void navigate({
                        to: "/$environmentId/$threadId",
                        params: buildThreadRouteParams(backgroundThreadRef),
                      });
                    },
                  },
                }),
              );
            }
          } else if (
            submissionIntent === "background" &&
            currentRouteThreadKeyRef.current === routeThreadKey
          ) {
            // An existing thread keeps running; open a fresh composer like a draft does.
            handleNewThreadInActiveProject();
          }
        }
      }

      if (failure !== null) {
        if (submissionIntent === "background" && draftId && draftThread) {
          restoreFailedBackgroundDraftThread(
            draftId,
            draftThread,
            wasBootstrapThreadDeleted(squashAtomCommandFailure(failure))
              ? newThreadId()
              : threadIdForSend,
          );
          clearBackgroundDraftSubmissionByRef(scopeThreadRef(environmentId, threadIdForSend));
        }
        // Only an acknowledged send replaces its optimistic row, so a failed one leaves the
        // timeline even when the composer is kept. A restored draft clones its images, so the
        // sent previews are no longer used.
        removeOptimisticMessage();
        // The server may already have it. The restored draft keeps this send's ids, so sending it
        // again is answered from the server's command receipt instead of adding it twice.
        const unconfirmed = isUnconfirmedSendFailure(failure);
        const rememberUnconfirmedSend = () => {
          if (!unconfirmed) return;
          unconfirmedSendRef.current = {
            commandId: commandIdForSend,
            messageId: messageIdForSend,
            draftFingerprint: readDraftFingerprint(),
          };
        };
        const settledAs = unconfirmed ? "unconfirmed" : "failed";
        if (restoreSentDraft()) {
          settleSentDraft(messageIdForSend, settledAs);
          rememberUnconfirmedSend();
          if (unconfirmed) {
            const unconfirmedError = isAtomCommandInterrupted(failure)
              ? null
              : squashAtomCommandFailure(failure);
            showSendRetry(
              "Message may not have been sent",
              `${
                unconfirmedError instanceof Error
                  ? unconfirmedError.message
                  : "The connection dropped before it was confirmed."
              } It's back in the composer. Trying again won't send it twice if it already arrived.`,
              readDraftFingerprint(),
              retryThisSend,
            );
          }
        } else {
          const hasFailedText = messageTextForSend.trim().length > 0;
          const restoreMessage = () => {
            if (unconfirmed && !unconfirmedMessageNotices.has(messageIdForSend)) return;
            if (
              currentRouteThreadKeyRef.current !== routeThreadKey ||
              isSendInFlight() ||
              !restoreSentDraft()
            ) {
              toastManager.update(recoveryToastId, {
                description:
                  "Return to the original chat and send or clear its draft before restoring.",
              });
              return;
            }
            settleSentDraft(messageIdForSend, settledAs);
            rememberUnconfirmedSend();
            toastManager.close(recoveryToastId);
          };
          const recoveryToastId = showMessageBesideDraft(
            messageIdForSend,
            unconfirmed,
            stackedThreadToast({
              type: "error",
              title: "Message not sent",
              description: hasFailedText
                ? composerAttachmentsSnapshot.length > 0
                  ? "Your new draft was kept. Copy the text, or restore the message and attachments when this composer is empty."
                  : "Your new draft was kept. Copy the failed message to send it again."
                : "Your new draft was kept. Restore the failed message when this composer is empty.",
              // Keep the sent snapshot available until it is restored or dismissed.
              timeout: 0,
              data: {
                hideCopyButton: true,
                onClose: () => settleSentDraft(messageIdForSend, "failed"),
                ...(hasFailedText && composerAttachmentsSnapshot.length > 0
                  ? {
                      secondaryActionProps: {
                        children: "Restore message",
                        onClick: restoreMessage,
                      },
                    }
                  : {}),
              },
              actionProps: hasFailedText
                ? {
                    children: "Copy message",
                    onClick: () => {
                      void writeTextToClipboard(messageTextForSend, "failed message").catch(
                        () => undefined,
                      );
                    },
                  }
                : { children: "Restore message", onClick: restoreMessage },
            }),
          );
        }
        if (!unconfirmed) {
          const error = squashAtomCommandFailure(failure);
          setThreadError(
            threadIdForSend,
            error instanceof Error ? error.message : "Could not send message.",
          );
          if (backgroundDraftOpened && draftId) {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Background task failed",
                description: error instanceof Error ? error.message : "Could not send message.",
                actionProps: {
                  children: "Open draft",
                  onClick: () => {
                    void navigate({ to: "/draft/$draftId", params: { draftId } });
                  },
                },
              }),
            );
          }
        }
      }
      setSetupQueueSendThreadKey((current) => (current === activeThreadKey ? null : current));
      if (!turnStartSucceeded) {
        setDockedDraftHeroThreadKey((currentThreadKey) =>
          currentThreadKey === activeThreadKey ? null : currentThreadKey,
        );
      }
    } catch (error) {
      // Nothing that went wrong here may leave this chat looking busy.
      setSetupQueueSendThreadKey((current) => (current === activeThreadKey ? null : current));
      setDockedDraftHeroThreadKey((current) => (current === activeThreadKey ? null : current));
      if (
        error instanceof SendTimeoutError &&
        readDraftFingerprint() === submittedDraftFingerprint
      ) {
        unconfirmedSendRef.current = {
          commandId: commandIdForSend,
          messageId: messageIdForSend,
          draftFingerprint: submittedDraftFingerprint,
        };
        showSendRetry(
          "Message still in the composer",
          error.message,
          submittedDraftFingerprint,
          retryThisSend,
        );
      } else {
        console.error("[chat-send] send failed unexpectedly", error);
        setThreadError(
          threadIdForSend,
          error instanceof Error ? error.message : "Could not send message.",
        );
      }
    } finally {
      // A newer send may own the dispatch by the time a late one settles.
      if (!shownByChat) resetLocalDispatch(messageIdForSend);
      releaseSend(send);
      if (messageSendRef.current === send) settleFollowUpSend(delivered);
    }
  };

  const onRespondToApproval = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => {
    if (!activeThreadId || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return;
    if (
      pendingApprovals.find((approval) => approval.requestId === requestId)?.responseCapability !==
        "live" ||
      respondingRequestIdsRef.current.includes(requestId)
    )
      return;
    respondingRequestIdsRef.current = [...respondingRequestIdsRef.current, requestId];
    setRespondingRequestIds(respondingRequestIdsRef.current);
    try {
      const result = await respondToThreadApproval({
        environmentId,
        input: { threadId: activeThreadId, requestId, decision },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        if (notifyClosedAnswer(result)) {
          setThreadError(activeThreadId, null);
        } else {
          const error = squashAtomCommandFailure(result);
          setThreadError(
            activeThreadId,
            error instanceof Error ? error.message : "Your answer was not sent. Try again.",
          );
        }
      } else if (result._tag === "Success") setThreadError(activeThreadId, null);
      return result;
    } finally {
      respondingRequestIdsRef.current = respondingRequestIdsRef.current.filter(
        (id) => id !== requestId,
      );
      setRespondingRequestIds(respondingRequestIdsRef.current);
    }
  };
  const onRespondToApprovalStable = useStableCallback(onRespondToApproval);

  const onRespondToUserInput = async (
    requestId: RuntimeRequestId,
    answers: Record<string, unknown>,
  ) => {
    if (!activeThreadId || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return;
    const pendingInput = pendingUserInputs.find((input) => input.requestId === requestId);
    if (!pendingInput || pendingInput.responseCapability === "not_resumable") return;
    const responseKey = questionDraftKey(environmentId, activeThreadId, requestId);
    if (
      userInputResponsesInFlight.current.has(responseKey) ||
      userInputResponsesInFlight.current.has(dismissalInFlightKey(responseKey))
    )
      return;
    const attachmentsByQuestionId = new Map<
      string,
      import("@t3tools/contracts").UserInputAttachments[string]
    >();
    const providerAnswers = { ...answers };
    const submittedPrompt =
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ?? "";
    for (const question of pendingInput.questions) {
      const target = questionAttachmentDraftId(
        environmentId,
        activeThreadId,
        requestId,
        question.id,
      );
      if ((useQuestionAttachmentPreparation.getState().counts[target] ?? 0) > 0) return;
      const draft = useComposerDraftStore.getState().getComposerDraft(target);
      providerAnswers[question.id] = projectPendingUserInputAnswer(
        answers[question.id],
        draft?.threadContexts ?? [],
        question.options,
      );
      const attachments = draft ? [...draft.images, ...draft.files] : [];
      if (attachments.length === 0) continue;
      const uploaded = getUploadedAttachments({ environmentId, images: attachments });
      if (!uploaded) {
        setThreadError(
          activeThreadId,
          "Wait for attachments to finish uploading, or remove failed uploads.",
        );
        return;
      }
      attachmentsByQuestionId.set(
        question.id,
        uploaded.map((attachment, index) => ({
          ...attachment,
          draftAttachmentId: attachments[index]!.id,
        })) as import("@t3tools/contracts").UserInputAttachments[string],
      );
    }
    userInputResponsesInFlight.current.add(responseKey);

    setRespondingUserInputRequestIds((existing) =>
      existing.includes(requestId) ? existing : [...existing, requestId],
    );
    const result = await respondToThreadUserInput({
      environmentId,
      input: {
        threadId: activeThreadId,
        requestId,
        answers: providerAnswers,
        requireUnarchived: archivedAt === null,
        resendAfterSocketLoss: true,
        ...(attachmentsByQuestionId.size > 0
          ? { attachmentsByQuestionId: Object.fromEntries(attachmentsByQuestionId) }
          : {}),
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      if (notifyClosedAnswer(result)) {
        setThreadError(activeThreadId, null);
      } else {
        const error = squashAtomCommandFailure(result);
        setThreadError(
          activeThreadId,
          error instanceof Error ? error.message : "Your answer was not sent. Try again.",
        );
      }
    }
    if (result._tag === "Success") {
      setThreadError(activeThreadId, null);
      const store = useComposerDraftStore.getState();
      const current = store.getComposerDraft(composerDraftTarget);
      if (promptHoldsSentAnswer(submittedPrompt, answers))
        store.setPrompt(
          composerDraftTarget,
          promptAfterPendingUserInputSubmit(
            current?.prompt ?? "",
            submittedPrompt,
            current?.threadContexts,
          ),
        );
      appAtomRegistry.update(answerReceiptsAtom, (current) => new Set([...current, requestId]));
      const drafts = usePendingUserInputDraftStore.getState();
      putBackUnsentAnswers({
        target: composerDraftTarget,
        questions: pendingInput.questions,
        drafts: drafts.answersByRequestKey[responseKey] ?? {},
        answers,
      });
      drafts.clearRequest(responseKey);
    }
    userInputResponsesInFlight.current.delete(responseKey);
    setRespondingUserInputRequestIds((existing) => existing.filter((id) => id !== requestId));
    return result;
  };

  // Closes an async question without messaging the agent. The server records
  // the dismissal so every client releases the composer.
  const onDismissUserInput = async (requestId: RuntimeRequestId) => {
    if (!activeThreadId) return;
    const responseKey = questionDraftKey(environmentId, activeThreadId, requestId);
    // Under a key of its own: nothing typed is sent, so `carryClosedQuestionDrafts` puts it, and what
    // was attached, into the chat's draft once the question is gone.
    const dismissalKey = dismissalInFlightKey(responseKey);
    if (
      userInputResponsesInFlight.current.has(responseKey) ||
      userInputResponsesInFlight.current.has(dismissalKey)
    )
      return;
    userInputResponsesInFlight.current.add(dismissalKey);

    setRespondingUserInputRequestIds((existing) =>
      existing.includes(requestId) ? existing : [...existing, requestId],
    );
    const result = await dismissThreadUserInput({
      environmentId,
      input: { threadId: activeThreadId, requestId },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setThreadError(
        activeThreadId,
        error instanceof Error ? error.message : "Could not dismiss the question.",
      );
    }
    if (result._tag === "Success") setThreadError(activeThreadId, null);
    userInputResponsesInFlight.current.delete(dismissalKey);
    setRespondingUserInputRequestIds((existing) => existing.filter((id) => id !== requestId));
    return result;
  };
  const onDismissUserInputStable = useStableCallback(onDismissUserInput);

  const setActivePendingUserInputQuestionIndex = (nextQuestionIndex: number) => {
    if (!activePendingUserInput) {
      return;
    }
    setPendingUserInputQuestionIndexByRequestId((existing) => ({
      ...existing,
      [activePendingRequestKey]: nextQuestionIndex,
    }));
  };

  const onSelectActivePendingUserInputOption = (questionId: string, optionValue: string) => {
    if (!activePendingUserInput) {
      return;
    }
    // A single choice replaces the custom answer. Anything typed there is the
    // user's text, so it goes back to the thread draft instead of vanishing.
    // A multiple-choice question keeps it as part of the answer.
    const keepsTypedAnswer =
      activePendingUserInput.questions.find((entry) => entry.id === questionId)?.multiSelect ===
      true;
    const displacedAnswer = keepsTypedAnswer
      ? undefined
      : pendingUserInputAnswersByRequestId[activePendingRequestKey]?.[questionId]?.customAnswer;
    const currentPrompt =
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ?? "";
    const nextPrompt =
      displacedAnswer && holdsText(currentPrompt, displacedAnswer)
        ? currentPrompt
        : carryDisplacedCustomAnswerIntoPrompt(currentPrompt, displacedAnswer);
    if (nextPrompt !== currentPrompt) setComposerDraftPrompt(composerDraftTarget, nextPrompt);
    if (displacedAnswer?.trim()) {
      if (activeThreadId) {
        const store = useComposerDraftStore.getState();
        const questionTarget = questionAttachmentDraftId(
          environmentId,
          activeThreadId,
          activePendingUserInput.requestId,
          questionId,
        );
        store.addThreadContexts(
          composerDraftTarget,
          store.getComposerDraft(questionTarget)?.threadContexts ?? [],
          { appendReference: false },
        );
      }
    }
    setPendingUserInputAnswersByRequestId((existing) => {
      const question =
        (activePendingProgress?.activeQuestion?.id === questionId
          ? activePendingProgress.activeQuestion
          : undefined) ?? activePendingUserInput.questions.find((entry) => entry.id === questionId);
      if (!question) {
        return existing;
      }

      return {
        ...existing,
        [activePendingRequestKey]: {
          ...existing[activePendingRequestKey],
          [questionId]: togglePendingUserInputOptionSelection(
            question,
            existing[activePendingRequestKey]?.[questionId],
            optionValue,
          ),
        },
      };
    });
    if (keepsTypedAnswer) {
      return;
    }
    promptRef.current = "";
    composerRef.current?.resetCursorState({ cursor: 0 });
  };
  const onSelectActivePendingUserInputOptionStable = useStableCallback(
    onSelectActivePendingUserInputOption,
  );

  const onChangeActivePendingUserInputCustomAnswer = useMemo(
    () =>
      makePendingCustomAnswerSetter({
        activePendingUserInput,
        activePendingRequestKey,
        promptRef,
        composerDraftTarget,
      }),
    [activePendingUserInput, activePendingRequestKey, composerDraftTarget],
  );

  const onAdvanceActivePendingUserInput = () => {
    if (
      !activePendingUserInput ||
      activePendingUserInput.responseCapability === "not_resumable" ||
      !activePendingProgress
    ) {
      return;
    }
    if (activePendingProgress.isLastQuestion) {
      const answers = pendingUserInputAnswersForSend(
        activePendingUserInput.questions,
        activePendingDraftAnswers,
        activePendingProgress.questionIndex,
        promptRef.current,
      );
      if (answers) void onRespondToUserInput(activePendingUserInput.requestId, answers);
      return;
    }
    setActivePendingUserInputQuestionIndex(activePendingProgress.questionIndex + 1);
  };
  const onAdvanceActivePendingUserInputStable = useStableCallback(onAdvanceActivePendingUserInput);

  const onPreviousActivePendingUserInputQuestion = () => {
    if (!activePendingProgress) {
      return;
    }
    setActivePendingUserInputQuestionIndex(Math.max(activePendingProgress.questionIndex - 1, 0));
  };
  const onPreviousActivePendingUserInputQuestionStable = useStableCallback(
    onPreviousActivePendingUserInputQuestion,
  );

  async function onSubmitPlanFollowUp({
    text,
    context,
    interactionMode: nextInteractionMode,
    draftFingerprint,
    ids: { commandId, messageId: messageIdForSend },
  }: {
    text: string;
    context?: ReturnType<typeof buildMessageContext>;
    interactionMode: "default" | "plan";
    draftFingerprint: string;
    ids: Pick<UnconfirmedSend, "commandId" | "messageId">;
  }) {
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      !activeThread ||
      !isServerThread ||
      isSendBusy ||
      isConnecting ||
      isSendInFlight()
    ) {
      return false;
    }

    if (!text.trim()) {
      return false;
    }

    const sendCtx = composerRef.current?.getSendContext();
    if (!sendCtx?.providerAvailable || !sendCtx.interactionModeEnabled) {
      return false;
    }
    const {
      selectedProvider: ctxSelectedProvider,
      selectedModel: ctxSelectedModel,
      selectedProviderModels: ctxSelectedProviderModels,
      selectedPromptEffort: ctxSelectedPromptEffort,
    } = sendCtx;

    const threadIdForSend = activeThread.id;
    const messageCreatedAt = new Date().toISOString();
    const outgoingMessageText = formatOutgoingPrompt({
      provider: ctxSelectedProvider,
      model: ctxSelectedModel,
      models: ctxSelectedProviderModels,
      effort: ctxSelectedPromptEffort,
      text,
    });

    const { send, settle } = claimSend();
    try {
      unconfirmedSendRef.current = null;
      toastManager.close(unconfirmedSendToastId(routeThreadKey));
      beginLocalDispatch({ messageId: messageIdForSend, preparingWorktree: false });
      setThreadError(threadIdForSend, null);

      // Position this sent row once LegendList has measured the anchored tail.
      isAtEndRef.current = true;
      timelineScrollModeRef.current = "anchoring-new-turn";
      liveFollowUserScrollGenerationRef.current = anchorUserScrollGenerationRef.current;
      setTimelineLiveFollowEnabled(true);
      pendingTimelineAnchorRef.current = messageIdForSend;
      activeTimelineAnchorIndexRef.current = null;
      showScrollDebouncer.current.cancel();
      setShowScrollToBottom(false);
      setTimelineAnchor({
        threadKey: scopedThreadKey(scopeThreadRef(activeThread.environmentId, threadIdForSend)),
        messageId: messageIdForSend,
      });

      setOptimisticUserMessages((existing) => [
        ...existing,
        {
          id: messageIdForSend,
          role: "user",
          text: outgoingMessageText,
          ...(context ? { context } : {}),
          runId: null,
          createdAt: messageCreatedAt,
          updatedAt: messageCreatedAt,
          streaming: false,
        },
      ]);

      const settingsRequest = persistThreadSettingsForNextTurn({
        threadId: threadIdForSend,
        createdAt: messageCreatedAt,
        ...(localCheckoutBranchMismatch
          ? { branch: localCheckoutBranchMismatch.currentBranch }
          : {}),
        runtimeMode,
        interactionMode: nextInteractionMode,
        persistModes: true,
      });
      const settingsResult = await settle(settingsRequest);
      let failure: AtomCommandResult<unknown, unknown> | null =
        settingsResult._tag === "Failure" ? settingsResult : null;

      if (failure === null) {
        // Keep the mode toggle and plan-follow-up banner in sync immediately
        // while the same-thread implementation turn is starting.
        setComposerDraftInteractionMode(
          scopeThreadRef(activeThread.environmentId, threadIdForSend),
          nextInteractionMode,
        );

        send.generation = connectedGeneration(readSendConnection()) ?? send.generation;
        const startRequest = startThreadTurn({
          environmentId,
          input: {
            commandId,
            threadId: threadIdForSend,
            message: {
              messageId: messageIdForSend,
              role: "user",
              text: outgoingMessageText,
              ...(context ? { context } : {}),
              attachments: [],
            },
            titleSeed: activeThread.title,
            runtimeMode,
            interactionMode: nextInteractionMode,
            ...(nextInteractionMode === "default" && activeProposedPlan
              ? {
                  sourceProposedPlan: {
                    threadId: activeThread.id,
                    planId: activeProposedPlan.id,
                  },
                }
              : {}),
            createdAt: messageCreatedAt,
          },
        });
        const startResult = await settle(startRequest);
        failure = startResult._tag === "Failure" ? startResult : null;
      }

      if (failure === null) return true;

      setOptimisticUserMessages((existing) =>
        existing.filter((message) => message.id !== messageIdForSend),
      );
      if (isUnconfirmedSendFailure(failure)) {
        unconfirmedSendRef.current = { commandId, messageId: messageIdForSend, draftFingerprint };
      } else {
        const error = squashAtomCommandFailure(failure);
        setThreadError(
          threadIdForSend,
          error instanceof Error ? error.message : "Could not send plan follow-up.",
        );
      }
      return false;
    } catch (error) {
      console.error("[chat-send] plan follow-up failed unexpectedly", error);
      setOptimisticUserMessages((existing) =>
        existing.filter((message) => message.id !== messageIdForSend),
      );
      return false;
    } finally {
      resetLocalDispatch(messageIdForSend);
      releaseSend(send);
    }
  }

  const onImplementPlanInNewThread = async () => {
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      !activeThread ||
      !activeProject ||
      !activeProposedPlan ||
      !isServerThread ||
      isSendBusy ||
      isConnecting ||
      activeEnvironmentUnavailable ||
      isSendInFlight()
    ) {
      return;
    }

    const sendCtx = composerRef.current?.getSendContext();
    if (!sendCtx?.providerAvailable || !sendCtx.interactionModeEnabled) {
      return;
    }
    const {
      selectedProvider: ctxSelectedProvider,
      selectedModel: ctxSelectedModel,
      selectedProviderModels: ctxSelectedProviderModels,
      selectedPromptEffort: ctxSelectedPromptEffort,
      selectedModelSelection: ctxSelectedModelSelection,
    } = sendCtx;

    const createdAt = new Date().toISOString();
    const planMarkdown = activeProposedPlan.planMarkdown;
    const implementationPrompt = buildPlanImplementationPrompt(planMarkdown);
    const outgoingImplementationPrompt = formatOutgoingPrompt({
      provider: ctxSelectedProvider,
      model: ctxSelectedModel,
      models: ctxSelectedProviderModels,
      effort: ctxSelectedPromptEffort,
      text: implementationPrompt,
    });
    const nextThreadTitle = truncate(buildPlanImplementationThreadTitle(planMarkdown));
    const nextThreadModelSelection: ModelSelection = ctxSelectedModelSelection;

    const sentFrom = router.state.location.pathname;
    // Pressed again after a lost answer it is the same chat, not a second agent on the same plan.
    const words = [
      "plan in a new chat",
      environmentId,
      activeProposedPlan.id,
      nextThreadModelSelection,
      defaultRuntimeMode,
    ];
    await sendOnce(words, async (id) => {
      const nextThreadId = ThreadId.make(id);
      const { commandId, messageId } = sentMessageIds(id);
      const { send, settle } = claimSend();
      try {
        beginLocalDispatch({ messageId, preparingWorktree: false });
        const createRequest = createThread({
          environmentId,
          input: {
            commandId: CommandId.make(`plan-chat:${id}`),
            threadId: nextThreadId,
            projectId: activeProject.id,
            title: nextThreadTitle,
            modelSelection: nextThreadModelSelection,
            runtimeMode: defaultRuntimeMode,
            interactionMode: "default",
            branch: activeThreadBranch,
            worktreePath: activeThread.worktreePath,
            createdAt,
          },
        });
        const createResult = await settle(createRequest);
        let failure: AtomCommandResult<unknown, unknown> | null =
          createResult._tag === "Failure" ? createResult : null;
        let implementationStarted = false;

        if (failure === null) {
          send.generation = connectedGeneration(readSendConnection()) ?? send.generation;
          const startRequest = startThreadTurn({
            environmentId,
            input: {
              commandId,
              threadId: nextThreadId,
              message: {
                messageId,
                role: "user",
                text: outgoingImplementationPrompt,
                attachments: [],
              },
              modelSelection: ctxSelectedModelSelection,
              titleSeed: nextThreadTitle,
              runtimeMode: defaultRuntimeMode,
              interactionMode: "default",
              sourceProposedPlan: {
                threadId: activeThread.id,
                planId: activeProposedPlan.id,
              },
              createdAt,
            },
          });
          const startResult = await settle(startRequest);
          failure = startResult._tag === "Failure" ? startResult : null;
          implementationStarted = startResult._tag === "Success";
        }

        if (failure === null) {
          const startedResult = await settlePromise(() =>
            waitForStartedServerThread(scopeThreadRef(activeThread.environmentId, nextThreadId)),
          );
          failure = startedResult._tag === "Failure" ? startedResult : null;
        }

        if (failure === null) {
          arriveAtChat(
            router,
            sentFrom,
            scopeThreadRef(activeThread.environmentId, nextThreadId),
            "Plan started",
          );
        }

        if (failure !== null) {
          if (!implementationStarted && !isUnanswered(failure)) {
            void deleteThread({
              environmentId,
              input: { threadId: nextThreadId },
            }).then((cleanupResult) => {
              if (cleanupResult._tag === "Failure" && !isAtomCommandInterrupted(cleanupResult)) {
                console.warn(
                  "Failed to clean up implementation thread after start failure.",
                  squashAtomCommandFailure(cleanupResult),
                );
              }
            });
          }
          if (!isAtomCommandInterrupted(failure)) {
            const error = squashAtomCommandFailure(failure);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Could not start implementation chat",
                description:
                  error instanceof Error
                    ? error.message
                    : "An error occurred while creating the new chat.",
              }),
            );
          }
        }
        return failure ?? AsyncResult.success(undefined);
      } finally {
        resetLocalDispatch(messageId);
        releaseSend(send);
      }
    });
  };
  const onImplementPlanInNewThreadStable = useStableCallback(onImplementPlanInNewThread);

  const currentThreadModelSelection =
    pendingAccountMove?.modelSelection ?? activeThread?.modelSelection;
  const [previousComposerModelSelection, setPreviousComposerModelSelection] = useState(
    currentThreadModelSelection,
  );
  // Shell refreshes may recreate the same model selection while a reply streams.
  const composerThreadModelSelection =
    previousComposerModelSelection === currentThreadModelSelection ||
    (previousComposerModelSelection !== undefined &&
      currentThreadModelSelection !== undefined &&
      modelSelectionsEqual(previousComposerModelSelection, currentThreadModelSelection))
      ? previousComposerModelSelection
      : currentThreadModelSelection;
  if (composerThreadModelSelection !== previousComposerModelSelection) {
    setPreviousComposerModelSelection(composerThreadModelSelection);
  }
  const hasStartedSession = activeRuntime !== null;
  const currentProviderInstanceId = activeRuntime?.providerInstanceId ?? null;
  const getModelDisabledReason = useMemo(
    () =>
      makeModelDisabledReason(
        composerThreadModelSelection
          ? {
              providers: providerStatuses,
              hasStartedSession,
              supportsProviderSwitchingViaHandoff,
              currentModelSelection: composerThreadModelSelection,
              currentProviderInstanceId,
            }
          : null,
      ),
    [
      composerThreadModelSelection,
      currentProviderInstanceId,
      hasStartedSession,
      providerStatuses,
      supportsProviderSwitchingViaHandoff,
    ],
  );

  const latestExecutedRunId = loadedServerThread
    ? (latestExecutedRun(serverProjection.runs)?.id ?? null)
    : (activeLatestRun?.runId ?? null);

  const onProviderModelSelect = (
    instanceId: ProviderInstanceId,
    model: string,
    options?: {
      focusComposer?: boolean;
      options?: ReadonlyArray<ProviderOptionSelection>;
      modelPick?: ModelPickerChoice;
      /** False keeps the pick to this chat: it does not become the model new chats start on. */
      remember?: boolean;
      /** The pick named the account (Runs in, the Usage card), so a new chat stays on it. */
      accountPick?: boolean;
    },
  ) => {
    if (!activeThread) return;
    // Look up the configured instance so model normalization and custom
    // model lookup stay scoped to that exact instance. Unknown instance ids
    // are rejected by returning early; the server remains authoritative too.
    const entry = providerStatuses.find((snapshot) => snapshot.instanceId === instanceId);
    const resolvedDriverKind = entry?.driver ?? null;
    if (
      !supportsProviderSwitchingViaHandoff &&
      lockedProvider !== null &&
      resolvedDriverKind !== null &&
      resolvedDriverKind !== lockedProvider
    ) {
      if (options?.focusComposer !== false) scheduleComposerFocus();
      return;
    }
    if (
      !supportsProviderSwitchingViaHandoff &&
      lockedProvider !== null &&
      activeRuntime?.providerInstanceId
    ) {
      const currentEntry = providerStatuses.find(
        (snapshot) => snapshot.instanceId === activeRuntime.providerInstanceId,
      );
      if (
        currentEntry?.continuation?.groupKey &&
        entry?.continuation?.groupKey &&
        currentEntry.continuation.groupKey !== entry.continuation.groupKey
      ) {
        if (options?.focusComposer !== false) scheduleComposerFocus();
        return;
      }
    }
    const resolvedModel = resolveAppModelSelectionForInstance(
      instanceId,
      settings,
      providerStatuses,
      model,
      {
        currentThreadModel:
          isServerThread &&
          activeThread.modelSelection.instanceId === instanceId &&
          activeThread.modelSelection.model === model,
      },
    );
    if (!resolvedModel) {
      if (options?.focusComposer !== false) scheduleComposerFocus();
      return;
    }
    // The same model on another account keeps the chat's effort and speed. Otherwise
    // restore this model's own remembered options; without any, start it from its
    // default rather than carrying the previous model's over.
    const draftState = isServerThread
      ? undefined
      : useComposerDraftStore
          .getState()
          .getComposerDraft(scopeThreadRef(activeThread.environmentId, activeThread.id));
    const currentSelection =
      (draftState?.activeProvider
        ? draftState.modelSelectionByProvider[draftState.activeProvider]
        : undefined) ?? activeThread.modelSelection;
    const currentDriver =
      providerStatuses.find((snapshot) => snapshot.instanceId === currentSelection?.instanceId)
        ?.driver ?? null;
    const rememberedOptions =
      options?.options ??
      optionsKeptOnAccountSwitch({
        current: currentSelection,
        currentDriver,
        nextInstanceId: instanceId,
        nextDriver: resolvedDriverKind,
        nextModel: resolvedModel,
      }) ??
      rememberedOptionsForModel(
        entry?.models.find((candidate) => candidate.slug === resolvedModel)?.capabilities
          ?.optionDescriptors,
        useComposerDraftStore.getState().stickyOptionsByModelByProvider[instanceId]?.[
          resolvedModel
        ],
      );
    // Save the displayed defaults with the pick, including implicit Fast off.
    // Sends now use the server selection instead of filling these in locally.
    const modelOptions =
      entry && resolvedDriverKind
        ? getComposerProviderState({
            provider: resolvedDriverKind,
            model: resolvedModel,
            models: entry.models,
            modelOptions: rememberedOptions,
            planModeEnabled: settings.planModeEnabled,
          }).modelOptionsForDispatch
        : rememberedOptions;
    const nextModelSelection = createModelSelection(instanceId, resolvedModel, modelOptions);
    const modelChangeBlockReason = getStartedThreadModelChangeBlockReason({
      providers: providerStatuses,
      hasStartedSession: activeRuntime !== null,
      supportsProviderSwitchingViaHandoff,
      currentModelSelection: activeThread.modelSelection,
      currentProviderInstanceId: activeRuntime?.providerInstanceId ?? null,
      nextModelSelection,
    });
    if (modelChangeBlockReason) {
      toastManager.add({
        type: "warning",
        title: modelChangeBlockReason.title,
        description: modelChangeBlockReason.description,
      });
      if (options?.focusComposer !== false) scheduleComposerFocus();
      return;
    }
    const remember =
      options?.remember !== false &&
      (!isServerThread || isPersonalPickerThread(serverThread.source));
    const leavesPlanMode =
      entry?.showInteractionModeToggle === false && activeThread.interactionMode !== "default";
    const rememberedBefore = rememberedModels();
    if (remember) setStickyComposerModelSelection(nextModelSelection);
    if (isServerThread) {
      const threadKey = routeThreadKey;
      const pickReceipt = noteModelPick(threadKey, {
        from: pendingAccountMove?.modelSelection ?? activeThread.modelSelection,
        to: nextModelSelection,
        latestRunId: latestExecutedRunId,
        leftPlanMode: leavesPlanMode,
        rememberedBefore,
      });
      void pickThreadModel({
        environmentId,
        input: {
          threadId: activeThread.id,
          modelSelection: nextModelSelection,
          ...(remember && options?.modelPick && { modelPick: options.modelPick }),
        },
      }).then((result) => {
        if (AsyncResult.isFailure(result)) revertModelPick(threadKey, pickReceipt);
        toastCommandFailure(result, "Could not change the model");
      });
      if (leavesPlanMode) {
        void pickThreadInteractionMode({
          environmentId,
          input: { threadId: activeThread.id, interactionMode: "default" },
        }).then((result) => toastCommandFailure(result, "Could not turn off plan mode"));
      }
    } else {
      if (
        draftComputerModelSwitch?.kind === "pending" ||
        (draftComputerModelSwitch?.kind === "fallback" &&
          draftComputerModelFallbackMessage(
            draftComputerModelSwitch,
            environmentId,
            nextModelSelection,
          ) === null)
      ) {
        setDraftComputerModelSwitch(null);
      }
      const draftRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
      const draftBefore = useComposerDraftStore.getState().getComposerDraft(draftRef);
      setComposerDraftModelSelection(draftRef, nextModelSelection, {
        explicit: true,
        ...(options?.modelPick && { modelPick: options.modelPick }),
        replaceOptions: true,
        accountPinned: accountPinAfterPick({
          pinned: draftBefore?.modelAccountPinned === true,
          previousInstanceId: draftBefore?.activeProvider,
          nextInstanceId: instanceId,
          accountPick: options?.accountPick === true,
        }),
      });
    }
    if (options?.focusComposer !== false) scheduleComposerFocus();
  };
  const onProviderModelSelectStable = useStableCallback(onProviderModelSelect);
  const notedModelSwitch = useModelSwitches((state) => state.byThreadKey[routeThreadKey]);
  const modelSwitchSending = isSending || optimisticUserMessages.length > 0;
  useEffect(() => {
    if (
      notedModelSwitch !== undefined &&
      loadedServerThread &&
      (notedModelSwitch.latestRunId !== latestExecutedRunId || modelSwitchSending)
    ) {
      forgetModelSwitch(routeThreadKey);
    }
  }, [
    latestExecutedRunId,
    loadedServerThread,
    modelSwitchSending,
    notedModelSwitch,
    routeThreadKey,
  ]);
  const undoableModelSwitch =
    isServerThread && canOperateThread
      ? isUndoableModelSwitch(notedModelSwitch, {
          currentSelection: composerThreadModelSelection,
          latestExecutedRunId,
          isSending: modelSwitchSending,
        })
      : null;
  const onUndoModelSwitch = () => {
    if (!isServerThread || undoableModelSwitch === null) return;
    const { from, leftPlanMode } = undoableModelSwitch;
    const threadId = serverThread.id;
    const threadKey = routeThreadKey;
    forgetModelSwitch(threadKey);
    void pickThreadModel({
      environmentId,
      input: {
        threadId,
        modelSelection: from,
        // Restore the remembered choice on other devices too.
        ...(isPersonalPickerThread(serverThread.source) && {
          modelPick: { model: from.model, modelPickedAt: Date.now() },
        }),
      },
    }).then((result) => {
      if (AsyncResult.isFailure(result)) {
        putBackModelSwitch(threadKey, undoableModelSwitch);
        toastCommandFailure(result, "Could not change the model back");
        return;
      }
      restoreRememberedModels(undoableModelSwitch);
      if (leftPlanMode)
        void pickThreadInteractionMode({
          environmentId,
          input: { threadId, interactionMode: "plan" },
        }).then((mode) => toastCommandFailure(mode, "Could not turn plan mode back on"));
    });
    scheduleComposerFocus();
  };
  const onSelectAutoModel = useStableCallback(() => {
    if (!activeThread || !autoModelOffered) return;
    const fallback = composerSelectedModelSelection ?? activeThread.modelSelection;
    if (!isLocalDraftThread) {
      if (activeProjectRef === null) return;
      void handleNewThread(activeProjectRef).then((opened) => {
        if (opened) setComposerDraftAutoModel(opened.draftId, fallback);
      });
      return;
    }
    setComposerDraftAutoModel(composerDraftTarget, fallback);
    scheduleComposerFocus();
  });
  const onAutoOfferSeen = useStableCallback(() => {
    if (!activeThread || !canOperateThread) return;
    void updateThreadMetadata({
      environmentId,
      input: { threadId: activeThread.id, autoModelOutgrownSeen: true },
    });
  });
  const onEnvModeChange = (mode: DraftThreadEnvMode) => {
    if (multipleModelSelections !== null) return;
    if (canOverrideServerThreadEnvMode) {
      setPendingServerThreadEnvMode(mode);
      scheduleComposerFocus();
      return;
    }
    if (isLocalDraftThread) {
      setDraftThreadContext(composerDraftTarget, {
        envMode: mode,
        startFromOrigin: resolveNewDraftStartFromOrigin({
          envMode: mode,
          newWorktreesStartFromOrigin: activeProjectSettings.settings.newWorktreesStartFromOrigin,
        }),
        ...(mode === "worktree" && draftThread?.worktreePath ? { worktreePath: null } : {}),
      });
    }
    scheduleComposerFocus();
  };
  const onEnvModeChangeStable = useStableCallback(onEnvModeChange);

  // "Work locally" on the setup card: cancel the bootstrap and remember the
  // draft. The cancelled dispatch deletes the half-made thread and puts the
  // message back in the composer; the effect below then flips the draft to
  // local mode and resends. The draft is a server thread for the whole
  // setup (the bootstrap created it), so this keys off the route, not
  // `isLocalDraftThread`.
  const onWorktreeSetupWorkLocally = () => {
    if (!worktreeSetup || worktreeSetup.phase !== "running" || !draftId) {
      return;
    }
    const target = {
      environmentId: setupTarget.environmentId,
      input: { threadId: worktreeSetup.threadId },
    };
    void (async () => {
      const result = await cancelWorktreeSetup(target);
      if (result._tag !== "Success" || !result.value.cancelled) return;
      setWorkLocallyResendDraftId(draftId);
    })();
  };
  const onWorktreeSetupWorkLocallyStable = useStableCallback(onWorktreeSetupWorkLocally);
  const onComposerSendStable = useStableCallback(onSend);
  const { waiting: sendWaitsForLoad, hold: holdSendUntilLoaded } = useSendWhenLoaded({
    threadKey: routeThreadKey,
    ready: sendReadyAfterLoad,
    readDraftFingerprint: useStableCallback(readDraftFingerprint),
    send: useStableCallback((mode: ComposerDispatchMode, intent: ComposerSubmissionIntent) => {
      void onSend(undefined, mode, intent);
    }),
    onNotSent: useStableCallback((reason: "changed" | "late") => {
      toastManager.add({
        type: "info",
        title: "Message still in the composer",
        description:
          reason === "changed"
            ? "It changed while the chat was loading. Send it when it's ready."
            : "The chat did not load in time. Send it again.",
      });
    }),
  });
  const {
    waiting: sendWaitsForEarlier,
    hold: holdFollowUpSend,
    settle: settleFollowUpSend,
  } = useFollowUpSend({
    threadKey: routeThreadKey,
    busy: isSendBusy,
    readDraftFingerprint,
    send: (mode, intent) => void onSend(undefined, mode, intent),
    onNotSent: (reason) => {
      toastManager.add({
        type: "info",
        title: "Message still in the composer",
        description: {
          changed: "It changed while the one before it was on its way. Send it when it's ready.",
          left: "The one before it was still on its way when you left the chat.",
        }[reason],
      });
    },
  });
  useEffect(() => {
    retryUnconfirmedSendRef.current = (mode, intent) =>
      void onComposerSendStable(undefined, mode, intent);
  }, [onComposerSendStable]);
  const onComposerResumeStable = useStableCallback(onResume);
  const onComposerCompactContextStable = useStableCallback(onCompactContext);
  const onExpandTimelineImage = (preview: ExpandedImagePreview) => {
    setExpandedImage(preview);
  };
  const onExpandTimelineImageStable = useStableCallback(onExpandTimelineImage);
  const activeThreadEnvironmentId = activeThread?.environmentId;
  const rawComposerPullRequests = (activeThreadShell ?? activeThread)?.pullRequests;
  const composerPullRequestsKey =
    rawComposerPullRequests && rawComposerPullRequests.length > 0
      ? JSON.stringify(rawComposerPullRequests)
      : null;
  const composerPullRequests = useMemo(
    () =>
      composerPullRequestsKey === null
        ? undefined
        : (JSON.parse(composerPullRequestsKey) as typeof rawComposerPullRequests),
    [composerPullRequestsKey],
  );
  const unsentQueuedEdits = useMemo(
    () =>
      Object.values(recoveredEditEntries).filter(
        (entry) => entry.threadKey === routeThreadKey && entry.runId !== editingQueuedRun?.runId,
      ),
    [editingQueuedRun?.runId, recoveredEditEntries, routeThreadKey],
  );
  // The chat changes with every piece of streamed text. Only an unsent edit needs it; without
  // one, handing it over redrew the whole composer each time.
  const unsentQueuedEditsProjection = unsentQueuedEdits.length === 0 ? null : serverProjection;
  const queuedRunsControl = useMemo(
    () =>
      isServerThread && activeThreadId !== null && activeThreadEnvironmentId !== undefined ? (
        <>
          <UnsentQueuedEdits
            entries={unsentQueuedEdits}
            cwd={gitCwd ?? undefined}
            projection={unsentQueuedEditsProjection}
            busy={editingQueuedRun !== null || restoringRecoveredEdit !== null}
            onResume={(entry) =>
              beginEditingQueuedRunStable({
                runId: entry.runId,
                messageId: entry.messageId,
                text: entry.originalText,
                attachments: entry.existingAttachments,
              })
            }
            onRestore={(entry) => void restoreRecoveredQueuedEditStable(entry)}
            onDiscard={discardRecoveredQueuedEditStable}
          />
          <QueuedRunsControl
            ref={queuedRunsControlRef}
            steerShortcutLabel={shortcutLabelForCommand(keybindings, "thread.steerQueuedMessage", {
              context: { terminalFocus: false },
            })}
            editShortcutLabel={shortcutLabelForCommand(keybindings, "thread.editQueuedMessage", {
              context: { composerFocus: true },
            })}
            environmentId={activeThreadEnvironmentId}
            threadId={activeThreadId}
            cwd={gitCwd ?? undefined}
            optimisticMessages={optimisticUserMessages}
            editingRunId={editingQueuedRun?.runId ?? null}
            editingFromText={isSavingQueuedEdit ? null : (editingQueuedRun?.originalText ?? null)}
            onEditQueuedRun={beginEditingQueuedRunStable}
            onCancelEdit={cancelEditingQueuedRunStable}
            onImageExpand={onExpandTimelineImageStable}
          />
        </>
      ) : null,
    [
      activeThreadEnvironmentId,
      activeThreadId,
      gitCwd,
      unsentQueuedEdits,
      unsentQueuedEditsProjection,
      restoringRecoveredEdit,
      restoreRecoveredQueuedEditStable,
      discardRecoveredQueuedEditStable,
      editingQueuedRun,
      isSavingQueuedEdit,
      beginEditingQueuedRunStable,
      cancelEditingQueuedRunStable,
      onExpandTimelineImageStable,
      isServerThread,
      keybindings,
      optimisticUserMessages,
    ],
  );
  // The board renders nothing (and subscribes to nothing) unless this chat leads a team.
  // It is the agents' tool, so it has no chip above the composer: a chip there shared
  // the row with question cards and squeezed them. It opens from the chat's menu and
  // from board notes in the chat.
  const teamBoardPill = useMemo(
    () =>
      isServerThread && activeThreadRef !== null ? (
        <>
          <TeamBoardDialog threadRef={activeThreadRef} />
          {/* A board note in a subagent's chat opens its lead's board. */}
          {parentSubagentThreadRef === null ? null : (
            <TeamBoardDialog threadRef={parentSubagentThreadRef} />
          )}
        </>
      ) : null,
    [activeThreadRef, isServerThread, parentSubagentThreadRef],
  );
  // Side chats need operate scope on a started thread, and only some harnesses have one.
  const sideChatKind =
    canOperateThread && isServerThread && activeThread
      ? sideChatKindForDriver(lockedProvider ?? selectedProvider)
      : null;
  const startSideChat = useStableCallback((prompt: string) => {
    if (!activeThread || sideChatKind === null) return;
    void sideChat.open({
      environmentId: activeThread.environmentId,
      threadRef: scopeThreadRef(activeThread.environmentId, activeThread.id),
      kind: sideChatKind,
      prompt,
    });
  });
  const askAboutAssistantTextStable = useStableCallback((text: string) => sideChat.askAbout(text));
  // Resend once the cancelled dispatch has settled and the composer is free.
  // Every state that makes `onSend` bail and wait is part of the readiness
  // check, so the flag survives a reconnect, a reverting checkpoint, or a
  // feedback upload in between. What remains inside `onSend` are the checks
  // that need the user to change something, and those should not auto retry.
  const workLocallyResendReady =
    workLocallyResendDraftId !== null &&
    workLocallyResendDraftId === draftId &&
    isLocalDraftThread &&
    !isSendBusy &&
    !isConnecting &&
    !isRevertingCheckpoint &&
    !threadDetailLoading &&
    clientSettingsHydrated &&
    !needsLoadBalancing &&
    !activeEnvironmentUnavailable &&
    !activePendingProgress &&
    !feedbackUploading;
  useEffect(() => {
    if (
      !workLocallyResendReady ||
      sendInFlightRef.current ||
      feedbackUploadsInFlightRef.current.has(routeThreadKey)
    ) {
      return;
    }
    if (sendEnvMode !== "local") {
      // The draft is back; switch it to the project checkout and let the next
      // render resend.
      setDraftThreadContext(composerDraftTarget, { envMode: "local", startFromOrigin: false });
      return;
    }
    setWorkLocallyResendDraftId(null);
    void onComposerSendStable();
  }, [
    composerDraftTarget,
    routeThreadKey,
    sendEnvMode,
    setDraftThreadContext,
    workLocallyResendReady,
    onComposerSendStable,
  ]);

  const onStartFromOriginChange = (nextStartFromOrigin: boolean) => {
    if (canOverrideServerThreadEnvMode && activeThread) {
      setPendingServerThreadStartFromOriginByThreadId((current) =>
        current[activeThread.id] === nextStartFromOrigin
          ? current
          : { ...current, [activeThread.id]: nextStartFromOrigin },
      );
      return;
    }
    if (isLocalDraftThread) {
      setDraftThreadContext(composerDraftTarget, {
        startFromOrigin: nextStartFromOrigin,
      });
    }
  };
  const onStartFromOriginChangeStable = useStableCallback(onStartFromOriginChange);

  const onOpenTurnDiff = (runId: RunId | null, filePath?: string) => {
    if (!isServerThread || !activeThreadRef) return;
    if (runId === null)
      useDiffPanelStore.getState().selectGitScope(activeThreadRef, "unstaged", filePath);
    else useDiffPanelStore.getState().selectTurn(activeThreadRef, runId, filePath);
    useRightPanelStore.getState().open(activeThreadRef, "diff");
    onDiffPanelOpen?.();
  };
  const onOpenTurnDiffStable = useStableCallback(onOpenTurnDiff);
  const onTimelineRollbackCheckpoint = (input: {
    readonly checkpointId: string;
    readonly scopeId: string;
  }) => {
    if (!paintOnlyDisplayedTimeline) void onRollbackCheckpoint(input);
  };
  const onTimelineRollbackCheckpointStable = useStableCallback(onTimelineRollbackCheckpoint);
  // The revert handler is read from a ref at call-time so the callback
  // reference is fully stable and never busts TimelineRowCtx identity.
  const onRevertToTurnCountRef = useRef(onRevertToTurnCountStable);
  onRevertToTurnCountRef.current = onRevertToTurnCountStable;
  const onRevertTimelineTurn = (targetTurnCount: number, messageId: MessageId) => {
    void onRevertToTurnCountRef.current(targetTurnCount, messageId);
  };
  const onRevertTimelineTurnStable = useStableCallback(onRevertTimelineTurn);

  const pendingSidebarFileDrops = useSidebarPendingFileDropStore((state) => state.pending);
  const consumePendingFileDrop = useSidebarPendingFileDropStore(
    (state) => state.consumePendingFileDrop,
  );
  useEffect(() => {
    if (pendingSidebarFileDrops.length === 0) return;
    if (
      typeof composerDraftTarget === "string" ||
      !pendingSidebarFileDrops.some((drop) =>
        isSameSidebarThreadRef(composerDraftTarget, drop.threadRef),
      )
    ) {
      return;
    }
    if (!activeThread) return;
    if (!composerRef.current) {
      const raf = window.requestAnimationFrame(() => {
        if (!composerRef.current || typeof composerDraftTarget === "string") return;
        const files = consumePendingFileDrop(composerDraftTarget);
        if (files !== null) composerRef.current?.addDroppedFiles(files);
      });
      return () => window.cancelAnimationFrame(raf);
    }
    const files = consumePendingFileDrop(composerDraftTarget);
    if (files !== null) composerRef.current.addDroppedFiles(files);
  }, [
    activeThread,
    composerDraftTarget,
    composerRef,
    consumePendingFileDrop,
    pendingSidebarFileDrops,
  ]);

  const activeModelSlug = activeThread?.modelSelection.model;
  const threadDetailsUsage = useMemo(
    () => ({
      providerInstanceId: activeProviderInstanceId,
      model: activeModelSlug,
      providers: providerStatuses,
      sources: usageLimitSources,
      contextWindow: activeContextWindow,
    }),
    [
      activeContextWindow,
      activeModelSlug,
      activeProviderInstanceId,
      providerStatuses,
      usageLimitSources,
    ],
  );

  // Empty state: no active thread
  if (!activeThread) {
    return <NoActiveThreadState />;
  }

  const rightPanelContent = activeThreadRef ? (
    renderedRightPanelSurface?.kind === "preview" ? (
      <PreviewPanel
        mode="embedded"
        threadRef={activeThreadRef}
        tabId={renderedRightPanelSurface.resourceId}
        configuredUrls={configuredPreviewUrls}
        visible={rightPanelOpen}
        onSendAnnotation={(annotation, image) => {
          // Mid-turn, an annotation follows the user's steer or queue choice like a typed message.
          const dispatchMode = resolveComposerDispatchMode({
            running: phase === "running" || sendQueuesBehindSetup,
            alternateModifier: false,
            activeTurnDefault: settings.followUpBehavior,
            canSteer: canSteerActiveTurn,
          });
          void onSend(undefined, dispatchMode, "foreground", { annotation, image });
        }}
      />
    ) : renderedRightPanelSurface?.kind === "terminal" ? (
      <PersistentThreadTerminalPanel
        visible={rightPanelOpen}
        threadRef={activeThreadRef}
        surface={renderedRightPanelSurface}
        launchContext={activeTerminalLaunchContext ?? null}
        focusRequestId={panelTerminalFocusRequestId}
        keybindings={keybindings}
        onAddTerminalContext={addTerminalContextToDraftStable}
        onSplitTerminal={splitPanelTerminalStable}
        onSplitTerminalVertical={splitPanelTerminalVerticalStable}
        onNewTerminal={addTerminalSurfaceStable}
        onActiveTerminalChange={activatePanelTerminalStable}
        onCloseTerminal={closePanelTerminal}
        splitShortcutLabel={splitTerminalShortcutLabel ?? undefined}
        splitVerticalShortcutLabel={splitTerminalVerticalShortcutLabel ?? undefined}
        newShortcutLabel={newTerminalShortcutLabel ?? undefined}
        closeShortcutLabel={closeTerminalShortcutLabel ?? undefined}
      />
    ) : renderedRightPanelSurface?.kind === "diff" ? (
      <DiffPanel
        key={activeThreadKey}
        mode="embedded"
        composerDraftTarget={composerDraftTarget}
        workspaceMutationId={workspaceMutationId}
        visible={rightPanelOpen && activeRightPanelSurface?.id === renderedRightPanelSurface.id}
        showGitActions={threadPanelPresentation === "popover"}
        onComposerFocusRequest={scheduleComposerFocusStable}
      />
    ) : renderedRightPanelSurface?.kind === "pull-request" && !pullRequestsCapabilityKnown ? (
      <PullRequestDetailGhost />
    ) : renderedRightPanelSurface?.kind === "pull-request" && !supportsPullRequests ? (
      <PullRequestsUnavailableState
        title="Pull requests unavailable"
        error="Update SSHCode on this computer to browse pull requests."
      />
    ) : renderedRightPanelSurface?.kind === "pull-request" ? (
      // No onClose: the surface tab's own X owns closing here, and a second X in the header
      // would be the same action twice. The thread context also drops the checkout button, so it
      // is only right for the thread's own pull request, whose branch is already under the
      // reader's feet. A link the agent wrote can open any other one here, and that one has to be
      // checkable out like it is anywhere else.
      <PullRequestDetailPanel
        getShortcutContext={getShortcutContextStable}
        shortcutsEnabled={
          rightPanelOpen && activeRightPanelSurface?.id === renderedRightPanelSurface.id
        }
        key={`${renderedRightPanelSurface.host ?? ""}:${renderedRightPanelSurface.repository}#${renderedRightPanelSurface.number}`}
        environmentId={activeThread.environmentId}
        onSelectPullRequest={(reference) => {
          if (activeThreadRef)
            useRightPanelStore.getState().openPullRequest(activeThreadRef, {
              projectId: reference.projectId,
              repository: reference.repository,
              number: reference.number,
              ...(reference.host ? { host: reference.host } : {}),
            });
        }}
        threadRef={activeThreadRef}
        reference={{
          projectId: renderedRightPanelSurface.projectId as ProjectId,
          ...(renderedRightPanelSurface.host ? { host: renderedRightPanelSurface.host } : {}),
          repository: renderedRightPanelSurface.repository,
          number: renderedRightPanelSurface.number,
        }}
        context={pullRequestPanelContext(
          {
            projectId: activeThread.projectId,
            pullRequests: visiblePullRequests,
            linkedPullRequest: linkedThreadPullRequest,
            branchPullRequest:
              activeThreadShell?.branchPullRequest ?? activeThread.branchPullRequest,
          },
          renderedRightPanelSurface,
        )}
        composerDraftTarget={composerDraftTarget}
        onBack={
          activeThreadRef !== null && pullRequestsSurfaceAvailable && visiblePullRequestCount > 1
            ? addPullRequestsSurfaceStable
            : undefined
        }
      />
    ) : renderedRightPanelSurface?.kind === "pull-requests" && activeThreadRef ? (
      <ThreadPullRequestsPanel threadRef={activeThreadRef} />
    ) : renderedRightPanelSurface?.kind === "device" ? (
      <DevicePanel
        mode="embedded"
        threadRef={activeThreadRef}
        key={renderedRightPanelSurface.id}
        surface={renderedRightPanelSurface}
        visible={rightPanelOpen}
        onDismissSetup={() => {
          closeRightPanelSurface(renderedRightPanelSurface);
          useRightPanelStore.getState().show(activeThreadRef);
        }}
      />
    ) : (renderedRightPanelSurface?.kind === "files" ||
        renderedRightPanelSurface?.kind === "file") &&
      ((activeProject && activeWorkspaceRoot) ||
        (renderedRightPanelSurface.kind === "file" && renderedRightPanelSurface.attachment)) ? (
      <FilePreviewPanel
        diffForFile={(path) => {
          if (!isServerThread || !activeWorkspaceRoot) return undefined;
          const target = workspaceFileDiff(
            path,
            activeWorkspaceRoot,
            gitStatusQuery.data?.workingTree,
            turnDiffSummaries,
          );
          return target
            ? () => onOpenTurnDiff(target.kind === "turn" ? target.runId : null, target.path)
            : undefined;
        }}
        key={`${activeThread.environmentId}:${
          renderedRightPanelSurface.kind === "file" && renderedRightPanelSurface.attachment
            ? `attachment:${renderedRightPanelSurface.attachment.id}`
            : activeWorkspaceRoot
        }`}
        environmentId={activeThread.environmentId}
        cwd={activeWorkspaceRoot ?? ""}
        projectName={
          activeProject ? privateLabel("Project", activeProject.id, activeProject.title) : ""
        }
        threadRef={activeThreadRef}
        composerDraftTarget={composerDraftTarget}
        keybindings={keybindings}
        availableEditors={availableEditors}
        relativePath={
          renderedRightPanelSurface.kind === "file" ? renderedRightPanelSurface.relativePath : null
        }
        {...(renderedRightPanelSurface.kind === "file" && renderedRightPanelSurface.attachment
          ? { attachment: renderedRightPanelSurface.attachment }
          : {})}
        revealLine={
          renderedRightPanelSurface.kind === "file"
            ? (renderedRightPanelSurface.revealLine ?? null)
            : null
        }
        revealHeading={
          renderedRightPanelSurface.kind === "file"
            ? renderedRightPanelSurface.revealHeading
            : undefined
        }
        revealRequestId={
          renderedRightPanelSurface.kind === "file" ? renderedRightPanelSurface.revealRequestId : 0
        }
        onOpenFile={openFileSurfaceStable}
        onPendingChange={handleFilePendingChangeStable}
        selectedFilePending={
          renderedRightPanelSurface.kind === "file" &&
          pendingFileSurfaceIds.has(renderedRightPanelSurface.id)
        }
        workspaceMutationId={workspaceMutationId}
        fileChange={openFileChange(
          renderedRightPanelSurface.kind === "file" ? renderedRightPanelSurface.relativePath : null,
          gitStatusQuery.data?.workingTree.files,
          {
            cwd: activeWorkspaceRoot ?? undefined,
            rootPath: gitStatusQuery.data?.workingTree.rootPath,
          },
        )}
      />
    ) : null
  ) : null;
  const threadDetailsPanelProps: ThreadDetailsPanelProps = {
    // A bot chat keeps its info panel closed until asked, like a contact card.
    defaultInlineOpen: !isDraftHeroState && chatBot === undefined,
    sessionDetails,
    chatTitle: splitPane?.splitShown ? activeThread.title : undefined,
    usage: threadDetailsUsage,
    anchor: threadPanelPopoverAnchorRef,
    handle: threadPanelPopoverHandle,
    onPresentationChange: setThreadPanelPresentation,
    forceNewWorktree: multipleModelSelections !== null && isGitRepo,
    environmentId: activeThread.environmentId,
    threadId: activeThread.id,
    ...(draftId ? { draftId } : {}),
    activeProjectName: activeProject?.title,
    activeProjectScripts: activeProject ? activeProjectScripts : undefined,
    preferredScriptId: activeProject
      ? (lastInvokedScriptByProjectId[activeProject.id] ?? null)
      : null,
    keybindings,
    availableEditors,
    showOpenInPicker,
    gitCwd,
    isGitRepo,
    envLocked,
    availableEnvironments: logicalProjectEnvironments,
    autoEnvironmentLabel,
    onAutoEnvironment:
      draftId &&
      !envLocked &&
      canAutoBalanceEnvironments &&
      loadBalancingSettings.loadBalancingEnabled
        ? onAutoEnvironmentStable
        : undefined,
    onEnvironmentChange: onEnvironmentChangeStable,
    onEnvModeChange: onEnvModeChangeStable,
    envMode,
    ...(canOverrideServerThreadEnvMode
      ? {
          activeThreadBranchOverride: activeThreadBranch,
          onActiveThreadBranchOverrideChange: setPendingServerThreadBranch,
        }
      : {}),
    startFromOrigin,
    onStartFromOriginChange: onStartFromOriginChangeStable,
    ...(canCheckoutPullRequestIntoThread
      ? { onCheckoutPullRequestRequest: openPullRequestDialogStable }
      : {}),
    onComposerFocusRequest: scheduleComposerFocusStable,
    ...(isServerThread && isGitRepo ? { onOpenChanges: openChangesFromThreadPanelStable } : {}),
    ...(isServerThread ? { onOpenLinks: openLinksStable } : {}),
    onRunProjectScript: runProjectScriptStable,
    onAddProjectScript: saveProjectScriptStable,
    onUpdateProjectScript: updateProjectScriptStable,
    onDeleteProjectScript: deleteProjectScriptStable,
  };
  const panelToggleControlProps = {
    terminalAvailable: activeProject !== null,
    terminalOpen: drawerVisible,
    terminalShortcutLabel: shortcutLabelForCommand(keybindings, "terminal.toggle"),
    threadPanelOpen,
    threadPanelPresentation,
    threadPanelPopoverHandle,
    threadPanelTriggerRef: threadPanelPopoverAnchorRef,
    threadPanelShortcutLabel: shortcutLabelForCommand(keybindings, "threadPanel.toggle"),
    rightPanelAvailable: activeProject !== null,
    rightPanelOpen,
    rightPanelShortcutLabel: shortcutLabelForCommand(keybindings, "rightPanel.toggle"),
    onToggleTerminal: toggleTerminalVisibilityStable,
    onToggleThreadPanel: toggleThreadPanelStable,
    onToggleRightPanel: toggleRightPanelStable,
  } satisfies PanelLayoutControlsProps;
  const panelToggleControls = (
    <PanelLayoutControls
      {...panelToggleControlProps}
      splitViewControl={splitPane?.splitMenuControl}
      sideChatControl={
        <SideChatControl
          sideChat={sideChat}
          kind={sideChatKind}
          cwd={gitCwd ?? undefined}
          onStart={startSideChat}
        />
      }
      showThreadPanelControl={!inlineRightPanelOwnsTitleBar && chatBot === undefined}
    />
  );
  const threadPanelHeaderControl = (
    <div
      // Inset from the chat header's edge, not the window's: --workspace-controls-right also
      // clears the native window buttons, which sit over the right panel, not this header.
      className="absolute top-[var(--workspace-controls-top)] right-[calc(env(safe-area-inset-right)+0.75rem)] z-50 flex h-[var(--workspace-topbar-height)] items-center [-webkit-app-region:no-drag]"
      data-workspace-titlebar-controls
    >
      <PanelLayoutControls
        {...panelToggleControlProps}
        showTerminalControl={false}
        showRightPanelControl={false}
      />
    </div>
  );
  const panelLayoutControls = (
    <div
      ref={workspaceControlsWidthRef}
      className={cn(
        // Keep one viewport anchor inside the header's no-drag region. The
        // header can shrink behind the right panel without moving the controls.
        "pointer-events-none fixed top-[var(--workspace-controls-top)] right-[var(--workspace-controls-right)] z-50 mr-px flex h-[var(--workspace-topbar-height)] items-center gap-1 [-webkit-app-region:no-drag]",
      )}
      data-workspace-titlebar-controls
    >
      {!shouldUsePlanSidebarSheet ? (
        <span
          aria-hidden={!rightPanelOpen}
          className={cn(
            "flex shrink-0",
            panelAnimationsActive &&
              (rightPanelOpen
                ? "motion-safe:transition-opacity motion-safe:duration-(--panel-animation-duration) motion-safe:ease-motion"
                : "motion-safe:transition-opacity motion-safe:duration-(--panel-exit-duration) motion-safe:ease-in"),
            // Closed, the control leaves the flex flow so the cluster is only as wide as the two
            // toggles the header reserves room for; anchored to the cluster's left edge, it fades
            // out where it stood rather than over the terminal toggle.
            rightPanelOpen
              ? "pointer-events-auto opacity-100"
              : "pointer-events-none absolute right-full mr-1 opacity-0",
          )}
          inert={!rightPanelOpen}
        >
          <RightPanelMaximizeControl
            maximized={rightPanelMaximized}
            onToggle={toggleRightPanelMaximizedStable}
          />
        </span>
      ) : null}
      <div className="pointer-events-auto flex h-full items-center">{panelToggleControls}</div>
    </div>
  );
  const workspaceFileDropHandlers = makeWorkspaceFileDropHandlers({
    setDragActive: setIsWorkspaceFileDragActive,
    addFiles: (files) => composerRef.current?.addDroppedFiles(files),
    addFolders: (folders) => composerRef.current?.addDroppedFolders(folders),
  });

  const content = (
    <div
      ref={setWorkspaceLayoutElement}
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background"
    >
      <Dialog
        open={deviceSetupOpen}
        onOpenChange={(open) => {
          if (!open) setDeviceSetupThread(null);
        }}
      >
        <WizardPopup>
          {deviceSetupOpen && activeThreadRef ? (
            <DeviceSetup
              environmentId={activeThreadRef.environmentId}
              state={deviceState}
              onComplete={() => {
                useRightPanelStore.getState().open(activeThreadRef, "device");
                setDeviceSetupThread(null);
              }}
            />
          ) : null}
        </WizardPopup>
      </Dialog>
      {paneFocused && rightPanelControlsAtRoot && !props.comparisonColumn
        ? panelLayoutControls
        : null}
      <ChatColumn maximized={rightPanelMaximized} panelRef={rightPanelFocusRef}>
        {/* Top bar */}
        <header
          data-chat-header
          className={cn(
            "relative isolate bg-background [[data-panel-animations=true]_&]:motion-safe:transition-[padding-left] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-motion",
            isElectron
              ? cn(
                  "drag-region flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center px-3 sm:px-5",
                  reserveTitleBarControlInset &&
                    !inlineRightPanelOwnsTitleBar &&
                    "wco:pr-(--workspace-native-controls-inset)",
                )
              : "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center pl-(--workspace-gutter-start) pr-(--workspace-gutter-end)",
            COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
            props.comparisonColumn && "hidden",
          )}
        >
          <ChatHeaderAura environmentId={activeThread.environmentId} threadId={activeThread.id} />
          {isElectron && rightPanelControlsAtRoot ? (
            <span
              aria-hidden
              className={cn(
                "pointer-events-none fixed top-[var(--workspace-controls-top)] right-[var(--workspace-controls-right)] h-[var(--workspace-topbar-height)] [-webkit-app-region:no-drag]",
                // Room for the side chat's control beside the panel toggles.
                sideChatKind !== null || sideChat.session !== null ? "w-36" : "w-28",
              )}
            />
          ) : null}
          {paneFocused && !rightPanelControlsAtRoot && !rightPanelControlsInPanel
            ? panelLayoutControls
            : null}
          {inlineRightPanelOwnsTitleBar ? threadPanelHeaderControl : null}
          {parkedBot ? (
            <BotParkedHeader
              bot={parkedBot}
              reserveClassName={
                inSplitPane && splitPane?.controls != null
                  ? "pr-2"
                  : inlineRightPanelOwnsTitleBar
                    ? "pr-10"
                    : sideChatKind !== null || sideChat.session !== null
                      ? "pr-32"
                      : "pr-24"
              }
            />
          ) : homeBot ? (
            <BotChatHeader
              environmentId={activeThread.environmentId}
              bot={homeBot}
              info={{
                open: threadPanelOpen,
                presentation: threadPanelPresentation,
                popoverHandle: threadPanelPopoverHandle,
                onToggle: toggleThreadPanelStable,
              }}
              reserveClassName={
                inSplitPane && splitPane?.controls != null
                  ? "pr-2"
                  : inlineRightPanelOwnsTitleBar
                    ? "pr-10"
                    : sideChatKind !== null || sideChat.session !== null
                      ? "pr-32"
                      : "pr-24"
              }
            />
          ) : (
            <ChatHeader
              checkingConnection={activeEnvironment?.connection.checking === true}
              activeThreadEnvironmentId={activeThread.environmentId}
              activeThreadId={activeThread.id}
              isServerThread={isServerThread}
              movedAway={movedTo !== undefined}
              activeThreadTitle={activeThread.title}
              activeProject={activeProjectIsScratch ? null : (activeProject ?? null)}
              activeFolderPath={
                // A subagent's folder is its lead's choice; the parent crumb already places it.
                activeProjectIsScratch &&
                activeWorkspaceRoot !== undefined &&
                parentThreadLink === null
                  ? pickedScratchFolder(
                      activeThread.worktreePath,
                      environmentById.get(activeThread.environmentId)?.serverConfig
                        ?.scratchWorkspaceRoot,
                      environmentById.get(activeThread.environmentId)?.serverConfig?.worktreesRoots,
                    )
                  : null
              }
              parentThreadLink={parentThreadLink}
              onOpenThread={onOpenRelatedThreadStable}
              rightPanelOpen={inlineRightPanelOwnsTitleBar}
              membersPanelUnavailable={rightPanelOpen || threadPanelOpen}
              sideChatControlShown={sideChatKind !== null || sideChat.session !== null}
              inSplitPane={inSplitPane && splitPane?.controls != null}
              onNewThreadInProject={handleNewThreadInActiveProjectStable}
              onOpenMedia={
                !mediaSearch && (hasThreadMedia || serverThreadHistory.historyCursor)
                  ? openMediaGalleryStable
                  : undefined
              }
              {...(activeDraftLogicalProjectKey && !activeProjectIsScratch
                ? { onOpenProjectSettings: handleOpenDraftProjectSettingsStable }
                : {})}
            />
          )}
          {splitPane?.controls}
        </header>

        <TerminalHandoffBanner handoff={terminalHandoff} />
        {/* Main content area with optional plan sidebar */}
        <div className="relative flex min-h-0 min-w-0 flex-1">
          {/* Chat column */}
          <ThreadFindCanvas
            findOptions={{
              skills: timelineSkills,
              progressive: serverConfig?.threadFindProgressive === true,
              thread: activeThreadRef,
              enabled:
                isServerThread && serverConfig?.threadFind === true && !paintOnlyDisplayedTimeline,
              content: serverProjection ?? undefined,
            }}
            controlsRef={threadFindControlsRef}
            onOpenChange={setIsThreadFindActive}
            detailsCardTopInset={isThreadFindActive ? THREAD_FIND_BAR_RESERVED_HEIGHT : 0}
            composerOverlayElement={isDraftHeroState ? null : composerOverlayElement}
            draftHero={isDraftHeroState}
            data-chat-backdrop-visible={showChatBackdrop || undefined}
            data-chat-workspace-drop-target="true"
            onDragEnter={workspaceFileDropHandlers.onDragEnter}
            onDragOver={workspaceFileDropHandlers.onDragOver}
            onDragLeave={workspaceFileDropHandlers.onDragLeave}
            onDrop={workspaceFileDropHandlers.onDrop}
          >
            {chatDitherMode !== null ? (
              <ChatDitherBackdrop
                mode={chatDitherMode}
                // A turn waiting on an answer still runs; asking for you comes first.
                activity={
                  activePendingApproval !== null ||
                  activePendingUserInput !== null ||
                  activeThreadShell?.hasPendingUserInput === true
                    ? "needsYou"
                    : isWorking
                      ? "working"
                      : "idle"
                }
              />
            ) : null}
            {!isDraftHeroState && settings.chatBackdropEnabled ? (
              <NewChatBackdrop docked mood={chatBackdropMood(mascotState)} />
            ) : null}
            <ThreadFind onClose={focusComposerStable} />
            {activeThreadShell !== null && activeThreadKey !== null ? (
              <ChatStatusAnnouncement
                chatKey={activeThreadKey}
                thread={activeThreadShell}
                chatTitle={
                  splitPane?.splitShown
                    ? privateLabel("Chat", activeThread.id, activeThread.title)
                    : undefined
                }
              />
            ) : null}
            {isWorkspaceFileDragActive ? (
              <div
                className="pointer-events-none absolute inset-2 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/60 bg-primary/[0.035]"
                data-chat-workspace-drop-overlay="true"
              >
                <div
                  role="status"
                  className="flex items-center gap-2 rounded-full border border-primary/25 bg-background/95 px-4 py-2.5 text-sm font-medium text-foreground shadow-lg"
                >
                  <PaperclipIcon className="size-4 text-primary" aria-hidden="true" />
                  Drop files to attach
                </div>
              </div>
            ) : null}
            {/* Banners overlay the timeline. Only a chat too short to scroll makes room for them. */}
            <div
              ref={setBannerLaneElement}
              className={cn(
                "chat-banner-lane pointer-events-none absolute top-0 flex flex-col",
                // A new chat's mascot stands where a banner opens; the words go on top.
                isDraftHeroState ? "z-30" : "z-20",
              )}
            >
              {gitStatusQuery.data?.workingFolderSyncsToICloud && activeThreadKey ? (
                <ICloudFolderNotice key={activeThreadKey} chatKey={activeThreadKey} />
              ) : null}
              <ProviderStatusBanner
                status={visibleProviderStatus}
                showRecentFailure={showProviderRecentFailure}
                model={activeThread?.modelSelection.model}
                onDismiss={() => setDismissedProviderStatusBannerKey(providerStatusBannerKey)}
                onOpenProviderSetup={openProviderSetupStable}
                setUpInWelcome={
                  visibleProviderStatus !== null &&
                  agentToSetUpInWelcome(providerStatuses, visibleProviderStatus.instanceId) !==
                    undefined
                }
              />
              <ThreadErrorBanner
                error={threadErrorBanner}
                errorClass={
                  localServerError === null && visibleThreadError === serverRuntime?.lastError
                    ? (serverRuntime?.lastErrorClass ?? null)
                    : null
                }
                onDismiss={() => {
                  setThreadError(activeThread.id, null);
                  dismissThreadErrorBannerForSession(threadErrorBannerKey);
                  setThreadErrorBannerDismissTick((tick) => tick + 1);
                }}
              />
            </div>
            {/* Messages Wrapper */}
            <div
              className={cn(
                "relative flex min-h-0 flex-1 flex-col",
                // An open chat's embers paint the background beneath.
                !showChatBackdrop && isDraftHeroState && "bg-background",
              )}
              // Both backdrops scroll behind the composer. Only embers need a fade.
              data-chat-embers={hideComposerOverlay ? undefined : chatDitherMode === "embers"}
              data-empty-chat={displayedTimeline.entries.length === 0 ? "true" : undefined}
              style={{ containerType: "inline-size" }}
            >
              {chatBot === undefined ? (
                <SwarmStampede
                  key={`swarm:${routeThreadKey}`}
                  environmentId={environmentId}
                  startedHere={startedHere}
                  subagents={threadStatus === "live" ? serverProjection?.subagents : undefined}
                />
              ) : null}
              {!isDraftHeroState &&
              displayedTimeline.entries.length > 0 &&
              chatBot === undefined ? (
                <DesktopMascot key={routeThreadKey} state={mascotState} moment={mascotMoment} />
              ) : null}
              {/* Messages — LegendList handles virtualization and scrolling internally */}
              {composerMeasured ? (
                <LiveMessagesTimeline
                  openingImages={
                    paintOnlyDisplayedTimeline ? undefined : serverProjection?.openingImages
                  }
                  liveThread={
                    isServerThread && displayedTimeline.entries === serverTimeline.entries
                      ? routeThreadDetailRef
                      : null
                  }
                  timeline={serverTimeline}
                  rememberTimeline={rememberTimeline}
                  teamBoardThreadRef={parentSubagentThreadRef ?? activeThreadRef}
                  mascotState={
                    // A bot has its own face; the harness mascot stays out of its chat.
                    chatBot === undefined && harnessMascotForDriver(mascot.driver, mascot.agentId)
                      ? mascotState
                      : "idle"
                  }
                  citationRequest={paintOnlyDisplayedTimeline ? null : citationRequest}
                  citationHistoryLoading={threadDetailLoading}
                  {...(!paintOnlyDisplayedTimeline
                    ? {
                        onCiteAssistantText: citeAssistantTextStable,
                        ...(sideChatKind !== null
                          ? { onAskAboutAssistantText: askAboutAssistantTextStable }
                          : {}),
                        ...(activeProject ? { onRunShellCommand: runShellCommandStable } : {}),
                        steerWait,
                        onSendSteerNow: sendSteerNowStable,
                        autoModelNote: startedOnAutoNote,
                      }
                    : {})}
                  isWorking={
                    !paintOnlyDisplayedTimeline &&
                    isWorking &&
                    !staleTurn &&
                    // Alone on an empty page it would jump once the messages above it load.
                    (!threadDetailLoading || displayedTimeline.entries.length > 0)
                  }
                  isSending={!paintOnlyDisplayedTimeline && isSending}
                  sendingAttachments={sendingAttachments}
                  runlessWorkActive={runlessWorkStartedAt !== null}
                  activeTurnInProgress={
                    !paintOnlyDisplayedTimeline && (isWorking || !latestRunSettled)
                  }
                  isCompacting={!paintOnlyDisplayedTimeline && isCompacting}
                  awaitingUser={
                    !paintOnlyDisplayedTimeline &&
                    (activePendingApproval !== null ||
                      activePendingUserInput !== null ||
                      // A secret request has no runtime request; the shell carries it.
                      activeThreadShell?.hasPendingUserInput === true)
                  }
                  activeTurnStartedAt={paintOnlyDisplayedTimeline ? null : activeWorkStartedAt}
                  generationByRunId={generationByRunId}
                  liveProgress={activeLiveProgress}
                  worktreeSetup={paintOnlyDisplayedTimeline ? null : worktreeSetup}
                  onCancelWorktreeSetup={onCancelWorktreeSetupStable}
                  {...(paintOnlyDisplayedTimeline
                    ? {}
                    : {
                        retryableWorkspacePreparationRunIds,
                        onRetryWorkspacePreparation: onRetryWorkspacePreparationStable,
                        continueOnModel: continueOnModelTarget,
                      })}
                  {...(draftId
                    ? { onWorktreeSetupWorkLocally: onWorktreeSetupWorkLocallyStable }
                    : {})}
                  {...(onOpenWorktreeSetupTerminal ? { onOpenWorktreeSetupTerminal } : {})}
                  isPreparingWorktree={!paintOnlyDisplayedTimeline && isPreparingWorktree}
                  footer={
                    paintOnlyDisplayedTimeline ? null : pendingHandoff === null ? (
                      threadStatusLine
                    ) : (
                      <>
                        <div className="chat-content-lane">
                          <HandoffRow
                            endpoints={pendingHandoff}
                            providers={providerStatuses}
                            pending
                            briefEnvironmentId={environmentId}
                          />
                        </div>
                        {threadStatusLine}
                      </>
                    )
                  }
                  listRef={legendListRef}
                  onListMount={onTimelineListMount}
                  mediaJump={mediaJump?.threadKey === displayedTimelineKey ? mediaJump : null}
                  onMediaJumpHandled={onMediaJumpHandledStable}
                  promptNavigationRef={timelinePromptNavigationRef}
                  timelineEntries={displayedTimeline.entries}
                  providerStatuses={
                    environmentById.get(
                      displayedThreadRef?.environmentId ?? activeThread.environmentId,
                    )?.serverConfig?.providers ?? EMPTY_PROVIDERS
                  }
                  runs={
                    paintOnlyDisplayedTimeline ? EMPTY_RUNS : (serverProjection?.runs ?? EMPTY_RUNS)
                  }
                  latestRun={paintOnlyDisplayedTimeline ? null : activeActivityRun}
                  runningRunId={paintOnlyDisplayedTimeline ? null : activeRunningTurnId}
                  turnDiffSummaries={
                    paintOnlyDisplayedTimeline ? EMPTY_HELD_TURN_DIFF_SUMMARIES : turnDiffSummaries
                  }
                  activeThreadEnvironmentId={
                    displayedThreadRef?.environmentId ?? activeThread.environmentId
                  }
                  routeThreadKey={displayedTimelineKey}
                  displayThreadKey={displayedTimelineKey}
                  paintOnly={paintOnlyDisplayedTimeline}
                  suppressArrivals={
                    isServerThread && (serverProjection === null || threadStatus !== "live")
                  }
                  onOpenTurnDiff={
                    paintOnlyDisplayedTimeline ? noopHeldTurnDiff : onOpenTurnDiffStable
                  }
                  onOpenThread={onOpenRelatedThreadStable}
                  parentThreadLink={paintOnlyDisplayedTimeline ? null : parentThreadLink}
                  onForkFromRun={paintOnlyDisplayedTimeline ? noopHeldFork : onForkFromRunStable}
                  pinnedMessageIds={pinnedMessageIds}
                  {...(paintOnlyDisplayedTimeline || !isServerThread
                    ? {}
                    : { onToggleMessagePin: onToggleMessagePinStable })}
                  onRollbackCheckpoint={onTimelineRollbackCheckpointStable}
                  supportsConversationRollback={
                    // Hiding a running turn's clock must not unlock Edit from here.
                    !paintOnlyDisplayedTimeline && !staleTurn && supportsConversationRollback
                  }
                  onRevertToTurnCount={
                    paintOnlyDisplayedTimeline ? noopHeldRevert : onRevertTimelineTurnStable
                  }
                  {...(!paintOnlyDisplayedTimeline
                    ? {
                        onUseArtifactTemplate: useArtifactTemplateStable,
                        onSendAppMessage: sendAppMessageStable,
                        // A bot chat while Bots are off takes no card replies: cards show locked.
                        ...(parkedBot ? {} : { onSendCardReply: sendCardReplyStable }),
                        ...(composerReplaced || !isServerThread || !canOperateThread
                          ? {}
                          : { onChangeAnswer: changeAnswerStable }),
                      }
                    : {})}
                  isRevertingCheckpoint={isRevertingCheckpoint}
                  onImageExpand={onExpandTimelineImageStable}
                  onFileOpen={
                    paintOnlyDisplayedTimeline ? noopHeldAttachment : openFileAttachmentStable
                  }
                  onFileDownload={
                    paintOnlyDisplayedTimeline ? noopHeldAttachment : downloadFileAttachmentStable
                  }
                  markdownCwd={
                    paintOnlyDisplayedTimeline
                      ? (heldPaintContext?.markdownCwd ?? undefined)
                      : (gitCwd ?? undefined)
                  }
                  resolvedTheme={resolvedTheme}
                  timestampFormat={timestampFormat}
                  workspaceRoot={
                    paintOnlyDisplayedTimeline
                      ? (heldPaintContext?.workspaceRoot ?? undefined)
                      : activeWorkspaceRoot
                  }
                  skills={timelineSkills}
                  anchorMessageId={paintOnlyDisplayedTimeline ? null : timelineAnchorMessageId}
                  onAnchorReady={onTimelineAnchorReadyStable}
                  onAnchorSizeChanged={onTimelineAnchorSizeChangedStable}
                  contentInsetEndAdjustment={composerTimelineInset}
                  liveFollowEnabled={!paintOnlyDisplayedTimeline && timelineLiveFollowEnabled}
                  onIsAtEndChange={onIsAtEndChangeStable}
                  onContentOverflowChange={timelineOverflow.setState}
                  onToolOutputCollapsedAtEnd={onToolOutputCollapsedAtEndStable}
                  onManualNavigation={cancelTimelineLiveFollowForUserNavigationStable}
                  cancelPositionRestoreRef={cancelPositionRestoreRef}
                  hideEmptyPlaceholder={
                    isDraftHeroState || threadDetailLoading || staleTurn || chatBot !== undefined
                  }
                  botChat={chatBot !== undefined}
                  botWakeNotes={botWakeNotes}
                  topFadeEnabled={!hasTimelineTopBanner}
                  topRoom={bannerRoom}
                  {...(paintOnlyDisplayedTimeline || threadHistoryControls === undefined
                    ? {}
                    : { historyControls: threadHistoryControls })}
                />
              ) : null}

              {chatBot && displayedTimeline.entries.length === 0 && !threadDetailLoading ? (
                <BotEmptyState
                  bot={chatBot}
                  disabled={!canOperateThread}
                  onSend={parkedBot ? null : sendBotStarterStable}
                />
              ) : null}
              {/* scroll to end pill — shown when user has scrolled away from the live edge */}
              {showScrollToBottom && !isThreadFindActive && (
                <div
                  className="chat-scroll-to-bottom pointer-events-none absolute z-30 flex justify-center py-1.5 transition-[opacity,translate,scale] duration-150 ease-drawer starting:opacity-0 starting:translate-y-1.5 starting:scale-95 motion-reduce:transition-none motion-reduce:starting:opacity-100 motion-reduce:starting:translate-y-0 motion-reduce:starting:scale-100"
                  style={{ bottom: scrollToEndClearance + 4 }}
                >
                  <Button
                    ref={scrollToEndButtonRef}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={(event) => {
                      composerRef.current?.restoreAfterTimelineReachedEnd();
                      // This button disappears. Keep the keyboard in this pane, at the
                      // draft's existing selection. Pointer users keep their own focus.
                      if (document.activeElement === event.currentTarget) {
                        composerOverlayElement
                          ?.querySelector<HTMLElement>('[data-testid="composer-editor"]')
                          ?.focus({ preventScroll: true });
                      }
                      scrollToEnd(
                        !serverThreadHistory.windows &&
                          !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
                      );
                    }}
                    // Solid: at the glass opacity the transcript's text read through the pill.
                    className="pointer-events-auto [--glass-opacity:100%]"
                    size="xs"
                    variant="glass"
                  >
                    <ChevronDownIcon className="size-3.5" />
                    {uiMode === "discord" ? "Jump to present" : "Jump to latest"}
                    {newTimelineMessageCount > 0 ? (
                      <span className="tabular-nums">
                        · {newTimelineMessageCount} new{" "}
                        {newTimelineMessageCount === 1 ? "message" : "messages"}
                      </span>
                    ) : null}
                  </Button>
                </div>
              )}
            </div>

            {/* Input bar — centered for an empty draft, docked after sending. */}
            <div
              ref={setComposerOverlayElement}
              inert={isRevertingCheckpoint}
              data-chat-composer-overlay="true"
              className={cn(
                isDraftHeroState
                  ? cn(
                      showNewChatDashboard && newChatStyles.overlay,
                      "pointer-events-none absolute inset-0 z-20 flex items-center",
                    )
                  : "pointer-events-none absolute inset-x-0 bottom-0 z-20 pt-1.5 sm:pt-2",
                hideComposerOverlay && "hidden",
              )}
            >
              <div
                ref={draftHeroTransition.transitionGroupRef}
                className="chat-composer-lane w-full"
              >
                <div
                  data-chat-composer-stack="true"
                  className="group/composer-stack pointer-events-auto relative z-10 mx-auto w-full max-w-(--chat-content-max-width)"
                >
                  {isDraftHeroState ? (
                    <div data-draft-hero-top className="absolute inset-x-0 bottom-full">
                      <div
                        className="pb-4 group-has-data-[composer-shoulder-tab]/composer-stack:pb-0"
                        style={
                          forceExpandedMobileComposer
                            ? { viewTransitionName: MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME }
                            : undefined
                        }
                      >
                        <DraftHeroHeadline
                          draftId={draftId}
                          activeProjectRef={activeProjectRef}
                          activeProjectTitle={activeProject?.title ?? null}
                        />
                      </div>
                    </div>
                  ) : null}
                  <div
                    ref={draftHeroTransition.composerAnchorRef}
                    className="relative z-10"
                    style={
                      forceExpandedMobileComposer
                        ? { viewTransitionName: MOBILE_COMPOSER_VIEW_TRANSITION_NAME }
                        : undefined
                    }
                  >
                    <ComposerSurface.Shell
                      contextStrip={showComposerContextStrip || showComposerModelStrip}
                    >
                      <ComposerSurface.Host
                        inert={isSavingQueuedEdit}
                        aria-busy={isSavingQueuedEdit}
                      >
                        <div className="relative z-10">
                          {multipleModelSelections !== null ? (
                            <p className="px-4 py-2 text-xs text-muted-foreground">
                              {isGitRepo
                                ? "Each chat gets its own worktree."
                                : activeProjectIsScratch
                                  ? "Each chat gets its own scratch folder."
                                  : "These chats share a folder and can see each other’s changes."}
                            </p>
                          ) : null}
                          {parkedBot && !movedTo ? <BotsOffBar bot={parkedBot} /> : null}
                          {showProviderSubagentBar && activeThreadKey !== null ? (
                            <ProviderSubagentBar
                              threadKey={activeThreadKey}
                              provider={selectedProviderEntry ?? null}
                              showInstanceBadge={
                                selectedProviderEntry !== undefined &&
                                shouldShowInstanceBadge(
                                  selectedProviderEntry,
                                  providerInstanceEntries,
                                )
                              }
                              model={activeThread?.modelSelection.model}
                              modelLabel={providerSubagentModelLabel}
                              effortLabel={providerSubagentEffortLabel}
                              status={providerSubagentStatus}
                              onOpenParent={
                                parentThreadLink
                                  ? () => onOpenRelatedThreadStable(parentThreadLink.threadId)
                                  : null
                              }
                              onSendThroughParent={
                                parentThreadLink && canOperateThread
                                  ? sendThroughParentStable
                                  : null
                              }
                              sentThroughParent={relayedSubagentMessages}
                            />
                          ) : null}
                          {!composerMounted ? null : (
                            <ChatComposer
                              activeComposerRef={paneFocused ? globalComposerRef : null}
                              canOperateThread={canOperateThread}
                              reportedModelSelection={reportedModelSelection}
                              autoModelOffered={autoModelOffered}
                              autoModelSelected={autoModelSelected}
                              autoModelOpensChat={!isLocalDraftThread}
                              usedInstanceIds={usedInstanceIds}
                              onSelectAutoModel={onSelectAutoModel}
                              autoStart={startedOnAuto}
                              autoTag={autoTag}
                              onAutoOfferSeen={onAutoOfferSeen}
                              multipleModelSelections={multipleModelSelections}
                              supportsMultipleModels={
                                serverConfig?.environment.capabilities.modelComparisons === true
                              }
                              onMultipleModelSelectionsChange={setMultipleModelSelectionsStable}
                              composerRef={composerRef}
                              composerDraftTarget={composerDraftTarget}
                              environmentId={environmentId}
                              attachmentUploadsCapabilityKnown={attachmentUploadsCapabilityKnown}
                              supportsAttachmentUploads={supportsAttachmentUploads}
                              supportsQuestionAttachments={supportsQuestionAttachments}
                              maxFileAttachmentBytes={maxFileAttachmentBytes}
                              routeKind={routeKind}
                              routeThreadRef={routeThreadRef}
                              draftId={draftId}
                              activeThreadId={activeThreadId}
                              activeThreadEnvironmentId={activeThreadEnvironmentId}
                              threadStarted={threadHasStarted(activeThread)}
                              threadShellStarted={threadShellHasStarted(activeThreadShell)}
                              hasThreadShell={activeThreadShell !== null}
                              threadTitle={activeThread?.title || activeThreadShell?.title}
                              {...(homeBot
                                ? { idlePlaceholder: botComposerPlaceholder(homeBot.name) }
                                : {})}
                              threadSubagentsEnabled={activeThreadShell?.subagentsEnabled}
                              runtimeProviderInstanceId={activeThread?.runtime?.providerInstanceId}
                              runtimeActiveRunId={activeThread?.runtime?.activeRunId ?? null}
                              hasEarlierPrompts={hasEarlierPrompts}
                              hasTimelineEntries={timelineEntries.length > 0}
                              readPromptHistoryMessages={readPromptHistoryMessages}
                              isServerThread={isServerThread}
                              accountTipThread={accountTipThread}
                              isLocalDraftThread={isLocalDraftThread}
                              forceExpandedOnMobile={
                                forceExpandedMobileComposer && isDraftHeroState
                              }
                              projectSelectionRequired={
                                isLocalDraftThread && activeProject === null
                              }
                              phase={phase}
                              followUpRunning={phase === "running" || sendQueuesBehindSetup}
                              isCompacting={isCompacting}
                              canInterrupt={composerStopsTurn}
                              waitingForConnection={scheduledRetry?.networkDeadline !== undefined}
                              canSteer={canSteerActiveTurn}
                              isConnecting={isConnecting}
                              isSendBusy={
                                (isSendBusy && !sendQueuesBehindSetup) ||
                                (setupQueueSendThreadKey !== null &&
                                  setupQueueSendThreadKey === activeThreadKey) ||
                                isSavingQueuedEdit ||
                                sendWaitsForLoad ||
                                sendWaitsForEarlier ||
                                isResuming
                              }
                              canResume={resumableRunId !== null || hasHeldQueuedRuns}
                              isRevertingCheckpoint={isRevertingCheckpoint}
                              sendDisabledReason={
                                terminalHandoff.blockReason ??
                                (!canOperateThread && !sendPermissionPending
                                  ? scopesPending
                                    ? NO_SCOPE_ANSWER_MESSAGE
                                    : CANNOT_CHANGE_CHATS_MESSAGE
                                  : isEnvironmentChanging
                                    ? "Preparing computer"
                                    : isRevertingCheckpoint
                                      ? "Rewinding conversation"
                                      : feedbackUploading
                                        ? "Sending feedback"
                                        : worktreeSetupBlocksSend
                                          ? "Preparing worktree"
                                          : branchSwitchBlocksSend
                                            ? "Git is still switching the branch"
                                            : projectCloneSendBlockReason)
                              }
                              isPreparingWorktree={isPreparingWorktree && !sendQueuesBehindSetup}
                              queuedRunsControl={queuedRunsControl}
                              teamBoardPill={teamBoardPill}
                              pendingAccountMoveNotice={
                                isServerThread && pendingAccountMove ? (
                                  <PendingAccountMoveNotice
                                    move={pendingAccountMove}
                                    canSwitch={canOperateThread}
                                    onUndo={undoableModelSwitch ? onUndoModelSwitch : undefined}
                                    onSwitch={() =>
                                      void pickThreadModel({
                                        environmentId,
                                        input: {
                                          threadId: activeThread.id,
                                          modelSelection: pendingAccountMove.modelSelection,
                                          switchNow: pendingAccountMove.requestId,
                                        },
                                      }).then((result) =>
                                        toastCommandFailure(result, "Could not switch accounts"),
                                      )
                                    }
                                  />
                                ) : undoableModelSwitch && composerThreadModelSelection ? (
                                  <ModelSwitchNotice
                                    from={undoableModelSwitch.from}
                                    to={composerThreadModelSelection}
                                    providers={providerStatuses}
                                    onUndo={onUndoModelSwitch}
                                    onDismiss={() => forgetModelSwitch(routeThreadKey)}
                                  />
                                ) : undefined
                              }
                              bannerItems={
                                composerBannerItems.length === 0
                                  ? EMPTY_COMPOSER_BANNER_ITEMS
                                  : composerBannerItems
                              }
                              // With attachments or contexts aboard the pick just inserts the
                              // text, so it sends as a prompt like the typed path would.
                              onOpenWrapped={onOpenWrapped}
                              onUsageLimitsCommand={
                                usageLimitsOffered &&
                                usageLimitsKey !== null &&
                                !composerHasNonPromptContent
                                  ? openUsageLimitsStable
                                  : undefined
                              }
                              onForkLatest={onForkLatest}
                              environmentUnavailable={activeEnvironmentUnavailableState}
                              pendingRequestsHydrated={
                                pendingRequestsSnapshot !== null && threadStatus === "live"
                              }
                              activePendingApproval={activePendingApproval}
                              pendingApprovals={pendingApprovals}
                              pendingUserInputs={pendingUserInputs}
                              activePendingProgress={activePendingProgress}
                              activePendingResolvedAnswers={activePendingResolvedAnswers}
                              activePendingIsResponding={activePendingIsResponding}
                              activePendingDraftAnswers={activePendingDraftAnswers}
                              activePendingQuestionIndex={activePendingQuestionIndex}
                              respondingRequestIds={respondingRequestIds}
                              showPlanFollowUpPrompt={showPlanFollowUpPrompt}
                              activeProposedPlan={activeProposedPlan}
                              threadSyncPhase={
                                activeEnvironmentUnavailable || (threadDetailLoading && startedHere)
                                  ? null
                                  : threadSyncPhase
                              }
                              threadSyncFailed={threadLoadFailed}
                              runtimeMode={runtimeMode}
                              defaultRuntimeMode={defaultRuntimeMode}
                              interactionMode={interactionMode}
                              lockedProvider={modelPickerLockedProvider}
                              providerStatuses={providerStatuses as ServerProvider[]}
                              providerCatalogKnown={serverConfig !== null}
                              activeProjectDefaultModelSelection={
                                activeProjectDefaultModelSelection
                              }
                              activeThreadModelSelection={composerThreadModelSelection}
                              activeProjectId={activeProject?.id ?? null}
                              activeContextWindow={activeContextWindow}
                              activeTasksProgress={activeComposerTasksProgress}
                              activeTaskSteps={activeComposerTaskSteps}
                              compactThreadUnavailable={compactThreadUnavailable}
                              compactDisabled={compactDisabled}
                              compactDisabledReason={compactDisabledReason}
                              resolvedTheme={resolvedTheme}
                              settings={settings}
                              keybindings={keybindings}
                              terminalOpen={Boolean(terminalUiState.terminalOpen)}
                              gitCwd={gitCwd}
                              pullRequestProjectId={
                                supportsPullRequests ? (activeProject?.id ?? null) : null
                              }
                              pullRequestRepository={
                                supportsPullRequests ? activeProjectRepository : null
                              }
                              threadPullRequests={
                                composerPullRequests?.length ? composerPullRequests : undefined
                              }
                              restingControlsHost={restingComposerControlsHost}
                              restingControlsHaveLeadingContext={
                                mountComposerContextStrip &&
                                (isGitRepo || showComposerEnvironmentIndicator)
                              }
                              onRestingControlsVisibilityChange={setRestingComposerControlsVisible}
                              getTimelineScrollableNode={getTimelineScrollableNodeStable}
                              isTimelineAtLogicalEnd={isTimelineAtLogicalEndStable}
                              timelineOverflows={timelineOverflows}
                              onComposerOverlayHeightChange={publishComposerOverlayHeightStable}
                              onRestingChange={onComposerRestingChangeStable}
                              promptRef={promptRef}
                              composerImagesRef={composerImagesRef}
                              composerFilesRef={composerFilesRef}
                              composerTerminalContextsRef={composerTerminalContextsRef}
                              onPageScrollKeyDown={onComposerPageScrollKeyDownStable}
                              onPageScrollKeyUp={onComposerPageScrollKeyUpStable}
                              onPageScrollRelease={onComposerPageScrollReleaseStable}
                              onCompactContext={onComposerCompactContextStable}
                              onSend={onComposerSendStable}
                              onScheduleMessage={onScheduleMessageStable}
                              onRepeatMessage={onRepeatMessageStable}
                              onManageScheduledMessages={onManageScheduledMessagesStable}
                              canScheduleMessage={canScheduleMessage}
                              scheduleUnavailableReason={scheduledMessageUnavailableReason(
                                serverConfig,
                              )}
                              onResume={onComposerResumeStable}
                              onInterrupt={onInterruptStable}
                              onStopReply={onStopReplyStable}
                              stopHelperSummary={stopHelperSummary}
                              onImplementPlanInNewThread={onImplementPlanInNewThreadStable}
                              onRespondToApproval={onRespondToApprovalStable}
                              onSelectActivePendingUserInputOption={
                                onSelectActivePendingUserInputOptionStable
                              }
                              onAdvanceActivePendingUserInput={
                                onAdvanceActivePendingUserInputStable
                              }
                              onDismissActivePendingUserInput={onDismissUserInputStable}
                              onPreviousActivePendingUserInputQuestion={
                                onPreviousActivePendingUserInputQuestionStable
                              }
                              onChangeActivePendingUserInputCustomAnswer={
                                onChangeActivePendingUserInputCustomAnswer
                              }
                              onProviderModelSelect={onProviderModelSelectStable}
                              onOpenProviderSetup={openProviderSetupStable}
                              getModelDisabledReason={getModelDisabledReason}
                              toggleInteractionMode={toggleInteractionModeStable}
                              handleRuntimeModeChange={handleRuntimeModeChangeStable}
                              handleInteractionModeChange={handleInteractionModeChangeStable}
                              focusComposer={focusComposerStable}
                              scheduleComposerFocus={scheduleComposerFocusStable}
                              setThreadError={setThreadError}
                              onExpandImage={onExpandTimelineImageStable}
                              onFileOpen={openFileAttachmentStable}
                              editingQueuedAttachments={composerQueuedEdit?.attachments ?? null}
                              editingQueuedContextRecords={
                                composerQueuedEdit?.contextRecords ?? EMPTY_COMPOSER_CONTEXT_RECORDS
                              }
                              onRemoveEditingQueuedAttachment={removeEditingQueuedAttachmentStable}
                            />
                          )}
                        </div>
                      </ComposerSurface.Host>
                      <div className="min-h-0">
                        <div
                          data-terminal-open={terminalUiState.terminalOpen ? "true" : undefined}
                          className="relative z-0"
                        >
                          {mountComposerModelStrip ? (
                            <ComposerSurface.ContextStrip
                              data-composer-model-strip="true"
                              aria-hidden={showComposerModelStrip ? undefined : true}
                              inert={showComposerModelStrip ? undefined : true}
                              className={cn(
                                "group-data-model-strip-transition/composer-surface:before:backdrop-blur-(--glass-blur) group-data-model-strip-transition/composer-surface:before:bg-(--chat-composer-glass-surface)/(--glass-opacity)",
                                !showComposerModelStrip &&
                                  "pointer-events-none invisible absolute inset-x-0 top-full",
                              )}
                            >
                              <div
                                ref={setRestingComposerControlsHost}
                                className="min-w-0 flex-1"
                              />
                            </ComposerSurface.ContextStrip>
                          ) : null}
                          {mountComposerContextStrip && (
                            <div className="pointer-events-auto">
                              <BranchToolbar
                                forceNewWorktree={multipleModelSelections !== null && isGitRepo}
                                ref={branchToolbarRef}
                                environmentId={activeThread.environmentId}
                                threadId={activeThread.id}
                                showGitControls={isGitRepo}
                                {...(routeKind === "draft" && draftId ? { draftId } : {})}
                                onEnvModeChange={onEnvModeChangeStable}
                                startFromOrigin={startFromOrigin}
                                onStartFromOriginChange={onStartFromOriginChangeStable}
                                envMode={envMode}
                                {...(canOverrideServerThreadEnvMode
                                  ? {
                                      activeThreadBranchOverride: activeThreadBranch,
                                      onActiveThreadBranchOverrideChange:
                                        setPendingServerThreadBranch,
                                    }
                                  : {})}
                                envLocked={envLocked}
                                onComposerFocusRequest={scheduleComposerFocusStable}
                                {...(canCheckoutPullRequestIntoThread
                                  ? { onCheckoutPullRequestRequest: openPullRequestDialogStable }
                                  : {})}
                                {...(hasMultipleEnvironments
                                  ? { onEnvironmentChange: onEnvironmentChangeStable }
                                  : {})}
                                autoEnvironmentLabel={autoEnvironmentLabel}
                                onAutoEnvironment={
                                  draftId &&
                                  !envLocked &&
                                  canAutoBalanceEnvironments &&
                                  loadBalancingSettings.loadBalancingEnabled
                                    ? onAutoEnvironmentStable
                                    : undefined
                                }
                                availableEnvironments={logicalProjectEnvironments}
                                composerControlsHostRef={setRestingComposerControlsHost}
                                contextStripVisible={showComposerContextStrip}
                              />
                              {draftComputerModelMessage ? (
                                <p
                                  role="status"
                                  className="px-3 pb-1 text-xs text-muted-foreground"
                                >
                                  {draftComputerModelMessage}
                                </p>
                              ) : null}
                            </div>
                          )}
                        </div>
                      </div>
                    </ComposerSurface.Shell>
                    <DiscordTypingIndicator
                      working={
                        !paintOnlyDisplayedTimeline &&
                        isWorking &&
                        activePendingApproval === null &&
                        activePendingUserInput === null &&
                        activeThreadShell?.hasPendingUserInput !== true
                      }
                      providerName={
                        providerInstanceEntries.find(
                          (provider) => provider.instanceId === threadProvider,
                        )?.displayName ?? "Agent"
                      }
                      startedAt={activeWorkStartedAt}
                    />
                    <div
                      data-chat-composer-bottom-space
                      aria-hidden
                      className="h-[calc(env(safe-area-inset-bottom)+1rem)] sm:h-[calc(env(safe-area-inset-bottom)+1.25rem)]"
                    />
                  </div>
                  {showNewChatDashboard ? (
                    <NewChatDashboard
                      environmentId={environmentId}
                      config={serverConfig}
                      driver={selectedProvider ?? null}
                      instanceId={activeProviderInstanceId}
                      selection={dashboardModelSelection}
                      balanceAccounts={settings.balanceAccounts}
                      acceptsAccount={accountAcceptsModel(
                        settings,
                        fallbackDraftProject?.id ?? null,
                      )}
                      onPickAccount={(instanceId) => {
                        if (harnessThemeModel) {
                          onProviderModelSelectStable(
                            ProviderInstanceId.make(instanceId),
                            harnessThemeModel,
                            { accountPick: true },
                          );
                        }
                      }}
                    />
                  ) : null}
                </div>
              </div>
            </div>

            {canOperatePreview && activeThreadRef && activeEnvironmentServerBrowser ? (
              <PreviewSessionSync threadRef={activeThreadRef} />
            ) : null}
            {activeThreadRef &&
            activePreviewMiniPlayer &&
            previewMiniPlayerVisible &&
            (activePreviewMiniPlayer.source.kind === "device" || canOperatePreview) ? (
              <ThreadPreviewMiniPlayer
                key={`${activeThreadKey}:${previewMiniPlayerSourceKey(activePreviewMiniPlayer.source)}`}
                threadRef={activeThreadRef}
                miniPlayer={activePreviewMiniPlayer}
              />
            ) : null}

            <AlertDialog open={branchRestoreConfirmOpen} onOpenChange={setBranchRestoreConfirmOpen}>
              <AlertDialogPopup>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    Switch to{" "}
                    <code className="font-medium">
                      {localCheckoutBranchMismatch?.threadBranch ?? ""}
                    </code>
                    ?
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    You have uncommitted changes. They'll carry over to the other branch, or block
                    the switch if they conflict.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
                  <Button
                    variant="default"
                    disabled={!canWriteSourceControl}
                    onClick={() => {
                      setBranchRestoreConfirmOpen(false);
                      void handleSwitchCheckoutToThread();
                    }}
                  >
                    Switch branch
                  </Button>
                </AlertDialogFooter>
              </AlertDialogPopup>
            </AlertDialog>

            {questPanelRole() !== null || parkedBot ? null : activeBot ? (
              <BotInfoPanel
                environmentId={activeThread.environmentId}
                bot={activeBot}
                anchor={threadDetailsPanelProps.anchor}
                handle={threadDetailsPanelProps.handle}
                onPresentationChange={threadDetailsPanelProps.onPresentationChange}
                defaultInlineOpen={false}
              />
            ) : (
              <ThreadDetailsPanel {...threadDetailsPanelProps} />
            )}

            {pullRequestDialogState ? (
              <PullRequestThreadDialog
                key={pullRequestDialogState.key}
                open
                environmentId={activeThread.environmentId}
                threadId={activeThread.id}
                cwd={activeProject?.workspaceRoot ?? null}
                initialReference={pullRequestDialogState.initialReference}
                onOpenChange={(open) => {
                  if (!open) {
                    closePullRequestDialog();
                  }
                }}
                onPrepared={handlePreparedPullRequestThreadStable}
              />
            ) : null}
          </ThreadFindCanvas>
          {/* end chat column */}
        </div>
        {/* end horizontal flex container */}

        {mountedTerminalThreadRefs.map(({ key: mountedThreadKey, threadRef: mountedThreadRef }) => (
          <PersistentThreadTerminalDrawer
            key={mountedThreadKey}
            threadRef={mountedThreadRef}
            threadId={mountedThreadRef.threadId}
            active={mountedThreadKey === activeThreadKey}
            launchContext={
              mountedThreadKey === activeThreadKey ? (activeTerminalLaunchContext ?? null) : null
            }
            focusRequestId={mountedThreadKey === activeThreadKey ? terminalFocusRequestId : 0}
            splitShortcutLabel={splitTerminalShortcutLabel ?? undefined}
            splitVerticalShortcutLabel={splitTerminalVerticalShortcutLabel ?? undefined}
            newShortcutLabel={newTerminalShortcutLabel ?? undefined}
            closeShortcutLabel={closeTerminalShortcutLabel ?? undefined}
            keybindings={keybindings}
            onAddTerminalContext={addTerminalContextToDraft}
          />
        ))}
      </ChatColumn>

      {uiMode === "discord" &&
      discordMembersOpen &&
      !rightPanelOpen &&
      !threadPanelOpen &&
      discordMemberListFits &&
      activeThreadRef &&
      !rightPanelMaximized ? (
        <DiscordMemberList
          threadRef={activeThreadRef}
          onOpenThread={(ref) => {
            void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
          }}
        />
      ) : null}
      <SplitChatDock>
        {rightPanelPresent && !shouldUsePlanSidebarSheet && activeThreadRef ? (
          <RightPanelTabs
            ref={rightPanelFocusRef}
            mode="inline"
            open={rightPanelOpen}
            sideChatControlShown={sideChatKind !== null || sideChat.session !== null}
            keybindings={keybindings}
            getShortcutContext={getShortcutContextStable}
            maximized={rightPanelMaximized}
            inlineSize={previewPanelInlineSize}
            surfaces={renderedRightPanelSurfaces}
            environmentId={activeThreadRef.environmentId}
            activeSurfaceId={renderedRightPanelSurface?.id ?? null}
            pendingSurfaceIds={pendingFileSurfaceIds}
            previewSessions={activePreviewState.sessions}
            desktopByTabId={activePreviewState.desktopByTabId}
            previewRuntimeTabId={resolvePreviewRuntimeTabId}
            terminalLabelsById={activeTerminalLabelsById}
            onActivate={activateRightPanelSurfaceStable}
            onCloseSurface={closeRightPanelSurfaceStable}
            onRenameDevice={(surfaceId, title) => {
              if (activeThreadRef)
                useRightPanelStore.getState().renameDevice(activeThreadRef, surfaceId, title);
            }}
            onCloseOtherSurfaces={closeOtherRightPanelSurfacesStable}
            onCloseSurfacesToRight={closeRightPanelSurfacesToRightStable}
            onCloseAllSurfaces={closeAllRightPanelSurfacesStable}
            onMoveSurface={moveRightPanelSurfaceStable}
            onCopyFilePath={copyRightPanelFilePathStable}
            onCopyFile={copyRightPanelFileStable}
            onAddBrowser={() => createBrowserSurface()}
            onAddBrowserInProfile={createBrowserSurfaceStable}
            onAddTerminal={addTerminalSurfaceStable}
            onAddDiff={addDiffSurfaceStable}
            onAddFiles={addFilesSurfaceStable}
            onAddPullRequest={addPullRequestSurfaceStable}
            onAddPullRequests={addPullRequestsSurfaceStable}
            onAddDevice={addDeviceSurfaceStable}
            browserAvailable={canOperatePreview && browserAvailable}
            terminalAvailable={activeProject !== null && canOperateTerminal}
            diffAvailable={isServerThread && isGitRepo}
            filesAvailable={activeProject !== null}
            pullRequestAvailable={pullRequestSurfaceAvailable}
            pullRequestsAvailable={pullRequestsSurfaceAvailable}
            deviceAvailable={activeThreadRef !== null}
          >
            {rightPanelContent}
          </RightPanelTabs>
        ) : null}
        {rightPanelPresent && shouldUsePlanSidebarSheet && activeThreadRef ? (
          <RightPanelSheet
            animationDurationMs={
              panelAnimationsActive
                ? rightPanelOpen
                  ? panelAnimationDurationMs
                  : panelExitDurationMs
                : 0
            }
            open={rightPanelOpen}
            onClose={closePreviewPanelStable}
          >
            <RightPanelTabs
              mode="sheet"
              open={rightPanelOpen}
              keybindings={keybindings}
              getShortcutContext={getShortcutContextStable}
              inlineSize={previewPanelInlineSize}
              // Same effective inset as the closed-state titlebar controls
              // (pr-3 in the tab bar plus this pixel equals the absolute
              // right inset plus mr-px), so the cluster does not creep when
              // the sheet opens.
              layoutControls={
                rightPanelOpen ? (
                  <div className="mr-px flex items-center">{panelToggleControls}</div>
                ) : null
              }
              surfaces={renderedRightPanelSurfaces}
              environmentId={activeThreadRef.environmentId}
              activeSurfaceId={renderedRightPanelSurface?.id ?? null}
              pendingSurfaceIds={pendingFileSurfaceIds}
              previewSessions={activePreviewState.sessions}
              desktopByTabId={activePreviewState.desktopByTabId}
              previewRuntimeTabId={resolvePreviewRuntimeTabId}
              terminalLabelsById={activeTerminalLabelsById}
              onActivate={activateRightPanelSurfaceStable}
              onCloseSurface={closeRightPanelSurfaceStable}
              onRenameDevice={(surfaceId, title) => {
                if (activeThreadRef)
                  useRightPanelStore.getState().renameDevice(activeThreadRef, surfaceId, title);
              }}
              onCloseOtherSurfaces={closeOtherRightPanelSurfacesStable}
              onCloseSurfacesToRight={closeRightPanelSurfacesToRightStable}
              onCloseAllSurfaces={closeAllRightPanelSurfacesStable}
              onMoveSurface={moveRightPanelSurfaceStable}
              onCopyFilePath={copyRightPanelFilePathStable}
              onCopyFile={copyRightPanelFileStable}
              onAddBrowser={() => createBrowserSurface()}
              onAddBrowserInProfile={createBrowserSurfaceStable}
              onAddTerminal={addTerminalSurfaceStable}
              onAddDiff={addDiffSurfaceStable}
              onAddFiles={addFilesSurfaceStable}
              onAddPullRequest={addPullRequestSurfaceStable}
              onAddPullRequests={addPullRequestsSurfaceStable}
              onAddDevice={addDeviceSurfaceStable}
              browserAvailable={canOperatePreview && browserAvailable}
              terminalAvailable={activeProject !== null && canOperateTerminal}
              diffAvailable={isServerThread && isGitRepo}
              filesAvailable={activeProject !== null}
              pullRequestAvailable={pullRequestSurfaceAvailable}
              pullRequestsAvailable={pullRequestsSurfaceAvailable}
              deviceAvailable={activeThreadRef !== null}
            >
              {rightPanelContent}
            </RightPanelTabs>
          </RightPanelSheet>
        ) : null}
      </SplitChatDock>

      <AlertDialog
        open={pendingRevert !== null && pendingRevert.routeThreadKey === routeThreadKey}
        onOpenChange={(open) => {
          if (!open) setPendingRevert(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Edit from here?</AlertDialogTitle>
            <AlertDialogDescription>
              Rewind chat to before this message. Your prompt and attachments return to the
              composer.
              {pendingRevert &&
                (pendingRevert.canRestoreFiles
                  ? ` ${REWIND_FILE_NOTICE}`
                  : " Files are left as they are.")}
              {pendingRevert?.startsNewSession === true
                ? ` ${REWIND_STARTS_NEW_SESSION_NOTICE}`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            {pendingRevert?.canRestoreFiles === false ? (
              <Button
                onClick={() => {
                  if (!pendingRevert || pendingRevert.routeThreadKey !== routeThreadKey) return;
                  setPendingRevert(null);
                  void onRevertToTurnCount(
                    pendingRevert.turnCount,
                    pendingRevert.messageId,
                    false,
                    pendingRevert.throughRunOrdinal,
                  );
                }}
              >
                Edit from here
              </Button>
            ) : (
              <>
                <Button
                  variant="destructive"
                  onClick={() => {
                    if (!pendingRevert || pendingRevert.routeThreadKey !== routeThreadKey) return;
                    setPendingRevert(null);
                    void onRevertToTurnCount(
                      pendingRevert.turnCount,
                      pendingRevert.messageId,
                      true,
                      pendingRevert.throughRunOrdinal,
                    );
                  }}
                >
                  Revert files too
                </Button>
                <Button
                  onClick={() => {
                    if (!pendingRevert || pendingRevert.routeThreadKey !== routeThreadKey) return;
                    setPendingRevert(null);
                    void onRevertToTurnCount(
                      pendingRevert.turnCount,
                      pendingRevert.messageId,
                      false,
                      pendingRevert.throughRunOrdinal,
                    );
                  }}
                >
                  Revert and keep changes
                </Button>
              </>
            )}
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <MountedTerminalThreadsReconciler
        activeThreadKey={activeThreadKey}
        activeThreadTerminalOpen={activeTerminalDrawerPresence.present}
        onMountedThreadKeysChange={setMountedTerminalThreadKeys}
      />
      <LinkPullRequestDialogHost />
      {mediaGalleryOpen && activeThreadRef ? (
        <ThreadMediaGallery
          items={threadMedia}
          environmentId={activeThreadRef.environmentId}
          threadId={activeThreadRef.threadId}
          historyCursor={mediaSeed?.cursor ?? null}
          initialItems={mediaSeed?.items ?? []}
          initialPartial={mediaSeed?.partial ?? false}
          onClose={() => setMediaGalleryOpen(false)}
          onShowInChat={showMediaInChat}
        />
      ) : null}
      {linksOpenFor === routeThreadKey && routeThreadDetailRef && serverProjection ? (
        <ThreadLinksDialog
          projection={{
            visibleTurnItems: serverVisibleTurnItems,
            messages: serverProjection.messages,
          }}
          threadRef={routeThreadDetailRef}
          cwd={gitCwd ?? undefined}
          history={serverThreadHistory}
          onLoadEarlier={loadEarlierForLinksStable}
          onShowInChat={showLinkInChatStable}
          onClose={closeLinksStable}
        />
      ) : null}
      {changingAnswer && changingAnswerTarget ? (
        <ChangeAnswerDialog
          key={changingAnswer.requestId}
          requestId={changingAnswer.requestId}
          questions={changingAnswerTarget.questions}
          answers={changingAnswerTarget.answers}
          environmentId={environmentId}
          onSend={sendCardReplyStable}
          onClose={() => setChangingAnswer(null)}
        />
      ) : null}
      {repeatInWindow && (
        <RepeatedMessageDialog message={repeatInWindow} onClose={() => setRepeatInWindow(null)} />
      )}
      {expandedImage && (
        <ExpandedImageDialog
          key={expandedImageKey(expandedImage)}
          preview={expandedImage}
          onClose={closeExpandedImageStable}
        />
      )}
    </div>
  );
  return (
    <FileMetadataThreadProvider
      threadRef={activeThreadRef}
      cwd={activeWorkspaceRoot}
      checkpoints={serverProjection?.checkpoints}
    >
      <HarnessThemeClaim driver={themeDriver} />
      <ImageMarkupComposerProvider target={composerDraftTarget}>
        <HarnessMascotDriver value={mascot.driver}>
          <HarnessMascotAgentId value={mascot.agentId}>
            <HarnessMascotTurnDuration value={harnessMascotCompletedTurnDuration(activeLatestRun)}>
              <ChatVisit
                threadRef={routeThreadRef}
                loadMissing={!waitForShell}
                connectionPhase={activeEnvironmentConnectionPhase}
                ready={isServerThread}
              >
                <ComposerHandleContext value={composerRef}>{content}</ComposerHandleContext>
              </ChatVisit>
            </HarnessMascotTurnDuration>
          </HarnessMascotAgentId>
        </HarnessMascotDriver>
      </ImageMarkupComposerProvider>
    </FileMetadataThreadProvider>
  );
}

/** Keeps the thread's preview tabs synced while no browser panel is mounted. */
function PreviewSessionSync(props: { readonly threadRef: ScopedThreadRef }) {
  usePreviewSession(props.threadRef);
  return null;
}

const OpenTerminalThreadsFilter = memo(function OpenTerminalThreadsFilter(props: {
  readonly openTerminalThreadKeys: readonly string[];
  readonly activeThreadKey: string | null;
  readonly activeThreadTerminalOpen: boolean;
  readonly onMountedThreadKeysChange: React.Dispatch<React.SetStateAction<string[]>>;
}) {
  const serverThreadRefs = useThreadRefs();
  const serverThreadKeys = useMemo(() => serverThreadRefs.map(scopedThreadKey), [serverThreadRefs]);
  const draftThreadsByThreadKey = useComposerDraftStore((store) => store.draftThreadsByThreadKey);
  const draftThreadKeys = useMemo(
    () =>
      Object.values(draftThreadsByThreadKey).map((draftThread) =>
        scopedThreadKey(scopeThreadRef(draftThread.environmentId, draftThread.threadId)),
      ),
    [draftThreadsByThreadKey],
  );
  const existingOpenTerminalThreadKeys = useMemo(() => {
    const existingThreadKeys = new Set<string>([...serverThreadKeys, ...draftThreadKeys]);
    return props.openTerminalThreadKeys.filter((nextThreadKey) =>
      existingThreadKeys.has(nextThreadKey),
    );
  }, [draftThreadKeys, props.openTerminalThreadKeys, serverThreadKeys]);
  useEffect(() => {
    props.onMountedThreadKeysChange((currentThreadIds) => {
      const nextThreadIds = reconcileMountedTerminalThreadIds({
        currentThreadIds,
        openThreadIds: existingOpenTerminalThreadKeys,
        activeThreadId: props.activeThreadKey,
        activeThreadTerminalOpen: props.activeThreadTerminalOpen,
        maxHiddenThreadCount: MAX_HIDDEN_MOUNTED_TERMINAL_THREADS,
      });
      return currentThreadIds.length === nextThreadIds.length &&
        currentThreadIds.every((nextThreadId, index) => nextThreadId === nextThreadIds[index])
        ? currentThreadIds
        : nextThreadIds;
    });
  }, [
    existingOpenTerminalThreadKeys,
    props.activeThreadKey,
    props.activeThreadTerminalOpen,
    props.onMountedThreadKeysChange,
  ]);
  return null;
});

/** Reconciles mounted terminal drawers without subscribing ChatView to global thread/draft lists. */
const MountedTerminalThreadsReconciler = memo(function MountedTerminalThreadsReconciler(props: {
  readonly activeThreadKey: string | null;
  readonly activeThreadTerminalOpen: boolean;
  readonly onMountedThreadKeysChange: React.Dispatch<React.SetStateAction<string[]>>;
}) {
  const openTerminalThreadKeys = useTerminalUiStateStore(
    useShallow((state) =>
      Object.entries(state.terminalUiStateByThreadKey).flatMap(
        ([nextThreadKey, nextTerminalUiState]) =>
          nextTerminalUiState.terminalOpen ? [nextThreadKey] : [],
      ),
    ),
  );
  const hasOpenTerminals = openTerminalThreadKeys.length > 0;
  useEffect(() => {
    if (hasOpenTerminals) return;
    props.onMountedThreadKeysChange((currentThreadIds) => {
      const nextThreadIds = reconcileMountedTerminalThreadIds({
        currentThreadIds,
        openThreadIds: EMPTY_STRING_ARRAY,
        activeThreadId: props.activeThreadKey,
        activeThreadTerminalOpen: props.activeThreadTerminalOpen,
        maxHiddenThreadCount: MAX_HIDDEN_MOUNTED_TERMINAL_THREADS,
      });
      return currentThreadIds.length === nextThreadIds.length &&
        currentThreadIds.every((nextThreadId, index) => nextThreadId === nextThreadIds[index])
        ? currentThreadIds
        : nextThreadIds;
    });
  }, [
    hasOpenTerminals,
    props.activeThreadKey,
    props.activeThreadTerminalOpen,
    props.onMountedThreadKeysChange,
  ]);
  if (!hasOpenTerminals) return null;
  return (
    <OpenTerminalThreadsFilter
      openTerminalThreadKeys={openTerminalThreadKeys}
      activeThreadKey={props.activeThreadKey}
      activeThreadTerminalOpen={props.activeThreadTerminalOpen}
      onMountedThreadKeysChange={props.onMountedThreadKeysChange}
    />
  );
});

// On Activity reveal the chat remembers its rows again, after the timeline's
// layout effect. Keep the latest committed words for that replay.
function makeTimelineRecorder(initial: HeldThreadTimeline<readonly TimelineEntry[]>) {
  let current = initial;
  return (entries = current.entries) => {
    if (entries !== current.entries) current = { ...current, entries };
    if (!timelineHasEphemeralPreviewUrls(entries)) rememberReadyThreadTimeline(current);
  };
}

const LiveMessagesTimeline = memo(function LiveMessagesTimeline({
  liveThread,
  openingImages,
  timeline,
  rememberTimeline,
  ...props
}: ComponentProps<typeof MessagesTimeline> & {
  liveThread: ScopedThreadRef | null;
  openingImages: React.ContextType<typeof OpeningImageSizes>;
  timeline: ReturnType<typeof projectThreadTimelineEntries>;
  rememberTimeline: ReturnType<typeof makeTimelineRecorder> | null;
}) {
  const rows = useThreadVisibleTurnItems(liveThread);
  const entries =
    liveThread && rows !== timeline.input.visibleTurnItems
      ? projectThreadTimelineEntries(props.routeThreadKey, {
          ...timeline.input,
          visibleTurnItems: rows,
        }).entries
      : props.timelineEntries;
  useLayoutEffect(() => {
    if (entries !== props.timelineEntries) rememberTimeline?.(entries);
  }, [entries, props.timelineEntries, rememberTimeline]);
  return (
    <OpeningImageSizes value={openingImages}>
      <MessagesTimeline {...props} timelineEntries={entries} />
    </OpeningImageSizes>
  );
});

const projectThreadTimelineEntries = createThreadProjectionCache(
  deriveTimelineEntriesFromVisibleTurnItemsWithState,
);
const projectThreadUserItems = createThreadProjectionCache(projectVisibleUserItems);
