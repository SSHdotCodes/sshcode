import { audioInputLabel } from "@t3tools/shared/audioInput";
import { DraftConflict } from "../../components/DraftConflict";
import { environmentFetch } from "../../lib/environmentFetch";
import { canWaitForComposerConnection } from "./composerConnection";
import { AutoModelSuggestion } from "../../autoModel/AutoModelSuggestion";
import { composerImageDedupKey, readComposerImageBytes } from "../../lib/composerImageFingerprint";
import type { AttachmentStep, ComposerAttachmentInsertion } from "../composerAttachmentInsertion";
import { autoModelAfterManualPick, autoModelOutcome } from "../../autoModel/autoModel.logic";
import { updateAutoModelDraft } from "../../autoModel/draftState";
import type { AutoModelFeedback } from "@t3tools/contracts";
import { DEBUG_COMMAND } from "@t3tools/shared/debugCommand";
import { useSplitChatPane } from "./SplitChatPaneContext";
import { useKeptChatPaneHidden } from "./KeptChatPane";
import { acpSpeedChoices, findAcpApprovalModes } from "@t3tools/shared/acpComposer";
import { getProviderModelCapabilities } from "../../providerModels";
import { formatModelLink } from "@t3tools/shared/modelLinks";
import { useEnvironmentModelPreferences, useSubagentsOffInSettings } from "../../hooks/useSettings";
import { autoModelMenu } from "@t3tools/client-runtime/auto-model";
import { detectComposerModelPlanTrigger } from "@t3tools/client-runtime/composerModelMentions";
import { matchComposerModelItems } from "./composerModelMentions";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import type { CommandId } from "@t3tools/contracts";
import { ScheduleMessageDialog } from "./ScheduleMessageDialog";
import { ComposerPromptHistoryDialog } from "./ComposerPromptHistoryDialog";
import {
  ANSWER_APPROVAL_FIRST,
  APPROVAL_REDIRECT_HINT,
  SAY_INSTEAD_OF_APPROVING,
  composerApprovalState,
} from "@t3tools/client-runtime/state/approval-redirect";
import { comparisonSelectionError } from "@t3tools/client-runtime/state/model-comparison";
import "./discordChat.css";
import { useUiMode } from "~/hooks/useTheme";
import { useQuestComposer } from "../../questBridge";
import { skillCommandLabel } from "~/skillCommandLabel";
import { useComposerTypingGuard } from "./useComposerTypingGuard";
import { DESKTOP_PASTE_AS_TEXT_EVENT } from "../../lib/desktopPasteAsText";
import {
  commonRuntimeModeNotice,
  runtimeModeConfig,
  runtimeModeOptions as runtimeModes,
} from "./runtimeModeConfig";
import { runtimeModeEnforcementLabel } from "@t3tools/shared/runtimeModeEnforcement";
import { isLocalEnvironmentDisabled } from "../../localEnvironment";
import { toastCommandFailure } from "../../state/commandFailureToast";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useRightPanelStore } from "~/rightPanelStore";
import { AttachmentFilePreview } from "../files/AttachmentFilePreview";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import {
  composerPullRequestsFromLinks,
  filterComposerPullRequestMatches,
} from "@t3tools/shared/composerPullRequestMatches";
import {
  importPastedComposerText,
  readPastedComposerContext,
  readPastedPlainText,
} from "../composerInlineTokenPaste";
import { elementContextToPreviewAnnotation } from "../../lib/elementContext";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import {
  questionAttachmentDraftId,
  countQuestionAttachments,
  useQuestionAttachmentPreparation,
  changeQuestionAttachmentPreparation,
} from "../../questionAttachments";
import type {
  KeybindingCommand,
  AssistantCitation,
  ChatAttachment as ContractChatAttachment,
  ChatFileAttachment,
  EnvironmentId,
  ModelSelection,
  ModelPickerChoice,
  ProjectId,
  PullRequestListInput,
  PreviewAnnotationPayload,
  ProviderApprovalDecision,
  ProviderOptionSelection,
  ThreadContextRecord,
  ProviderInteractionMode,
  ResolvedKeybindingsConfig,
  RuntimeMode,
  RuntimeRequestId,
  ScopedThreadRef,
  ServerProvider,
  ThreadAutoModel,
  ThreadId,
  RunId,
  SnapShotSource,
} from "@t3tools/contracts";
import { parseSideChatCommand, sideChatKindForDriver } from "@t3tools/contracts";
import {
  EnvironmentRequestInvalidError,
  AuthOrchestrationOperateScope,
  attachmentsLeftOutMessage,
  ProviderDriverKind,
  ProviderInstanceId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS,
} from "@t3tools/contracts";
import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import {
  isPasteAsTextShortcut,
  nextPastedTextFileName,
  pastedTextDisposition,
  wouldTextPasteExceedLimit,
} from "@t3tools/client-runtime/text-paste";
import {
  isForkComposerCommand,
  isTriggerAtPromptStart,
  serializeComposerFileLink,
} from "@t3tools/shared/composerTrigger";
import type { ForkLatest } from "@t3tools/client-runtime/state/threads";
import { folderDropTarget, resolveDroppedFolderPath } from "./folderDrop";
import {
  createModelSelection,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
  isReasoningSelectDescriptor,
  normalizeModelSlug,
} from "@t3tools/shared/model";
import { USAGE_LIMITS_COMMAND } from "@t3tools/shared/usageLimits";
import {
  memo,
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal, flushSync } from "react-dom";
import {
  clampCollapsedComposerCursor,
  type ComposerTrigger,
  type ComposerSubmissionIntent,
  collapseExpandedComposerCursor,
  composerSubmissionIntentForKey,
  isHeldComposerSendKey,
  isComposerEnterShortcut,
  isPathSuggestionCurrent,
  composerStateAtPromptEnd,
  detectComposerTrigger as detectTokenTrigger,
  expandCollapsedComposerCursor,
  formatAssistantCitationForComposer,
  replaceTextRange,
} from "../../composer-logic";
import { COMPOSER_PLACEHOLDER } from "../../composerPlaceholder";
import { listContinuationForEnter, listIndentForTab } from "../../composer-list-continuation";
import {
  composerProviderCandidates,
  deriveComposerSendState,
  getAntigravitySendBlockReason,
  resolveComposerInteractionMode,
  resolveComposerProviderSelection,
} from "../ChatView.logic";
import {
  dataTransferHasComposerMention,
  makeComposerMentionDragHandlers,
} from "./composerMentionDrag";
import { serializeComposerImages } from "./composerImagePersistence";
import {
  composerFloatingLayerProps,
  useComposerMenuProps,
  isInsideCollapsedComposerControls,
  isInsideRestingComposerControlScope,
} from "./composerEventScope";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
  type DraftId,
  type PersistedComposerFileAttachment,
  type PersistedComposerImageAttachment,
  composerFileMatchesReattachMarker,
  composerFileNeedsReattach,
  composerDraftHasUserContent,
  composerTargetKey,
  hydrateImagesFromPersisted,
  readComposerDraftStore,
  useComposerDraftStore,
  useComposerThreadDraft,
  useEffectiveComposerModelState,
} from "../../composerDraftStore";
import { startUnsentAttachments } from "../../unsentAttachments";
import {
  MAX_STASH_ENTRIES,
  partitionStashAttachments,
  stashEntryImagesSaved,
  usePromptStashStore,
  type PromptStashEntry,
} from "../../promptStashStore";
import { ComposerStashBadge } from "./ComposerStashBadge";
import { ComposerStashMenu } from "./ComposerStashMenu";
import { useComposerMenuState } from "./useComposerMenuState";
import { useAwaitedMenuPick } from "./useAwaitedMenuPick";
import { type HeldSend, holdSend, useSendOncePrepared } from "./useSendOncePrepared";
import { useComposerTriggerState } from "./useComposerTriggerState";
import { useComposerFocusState } from "./useComposerFocusState";
import { useComposerMultilinePrompt } from "./useComposerMultilinePrompt";
import { useCommittedRef } from "../../hooks/useCommittedRef";
import {
  ComposerTasksBadge,
  ComposerTasksContent,
  ComposerTasksDrawer,
  type ComposerTaskStep,
  type ComposerTasksProgress,
} from "./ComposerTasksBadge";
import { ComposerActivityRow } from "./ComposerActivityStatus";
import {
  reconcileAttachmentContextReferences,
  type RetainedAttachmentContextPayloads,
} from "./composerContextUndo";
import { THREAD_SYNC_SHOW_DELAY_MS, type ThreadSyncPhase } from "../../threadSync";
import { ComposerBanner } from "./ComposerBanner";
import { RemoteLinkComposerCards } from "./RemoteLinkCards";
import { ComposerSurface } from "./ComposerSurface";
import {
  ComposerBannerStack,
  type ComposerBannerStackContent,
  type ComposerBannerStackEntry,
} from "./ComposerBannerStack";
import {
  compressedImageOriginalFields,
  compressImageForStash,
  prepareImageForAttachment,
} from "../../lib/imageCompression";
import {
  fileAttachmentTooLargeMessage,
  formatAttachmentSize,
} from "@t3tools/client-runtime/state/attachments";
import {
  attachmentsToReleaseOnUploadCapabilityLoss,
  composerFileMimeType,
  composerOtherFilesForPresentation,
  classifyComposerAttachmentFile,
  embeddedClipboardPictures,
  fileAttachmentCapabilityBlockReason,
  fileAttachmentStagingLimit,
  isPreviewableComposerVideo,
  normalizeComposerImageFileMimeType,
  resolvePastedComposerFiles,
  clipboardPictureNotReady,
  shouldHandleComposerAttachmentPaste,
  shouldPreserveTextWithPastedFiles,
} from "./composerAttachmentFiles";
import {
  readAttachmentUpload,
  releaseAttachmentUpload,
  releaseDraftAttachment,
  releaseDraftAttachments,
  releasePersistedAttachmentUpload,
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
  verifyStashedAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { formatAttachmentUploadProgress } from "../../lib/attachmentUploadState";
import { composerSendUploadBlockReason } from "./composerSendAttachments.logic";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isEditableFocused } from "../../lib/editableFocus";
import { getTerminalFocusOwner } from "../../lib/terminalFocus";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../../keybindings";
import {
  type TerminalContextDraft,
  type TerminalContextSelection,
} from "../../lib/terminalContext";
import { useComposerPathSearch } from "../../lib/composerPathSearchState";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import {
  type ComposerControlBlockSpec,
  type RestingComposerControlsLayout,
  getRestingComposerImagePreviewCounts,
  resolveRestingComposerControlsLayout,
  shouldAnimateComposerRestingTransition,
  shouldUseCompactComposerPrimaryActions,
  shouldUseCompactComposerFooter,
  shouldUseRestingComposerLayout,
} from "../composerFooterLayout";
import { getTraitsSpeedDisplay, speedToggleChoice } from "./TraitsSpeed";
import { queuedEditAttachments } from "./queuedEditContextRecords";
import { measureRestingComposerControls } from "./restingComposerControlsMeasurement";
import {
  type ComposerCitationCommentRequest,
  type ComposerPromptEditorHandle,
  ComposerPromptEditor,
} from "../ComposerPromptEditor";
import {
  type ComposerDraftContextRecords,
  ComposerContextActionsContext,
  composerContextRecordsFromDraft,
  uploadedContextRecordFromDraft,
} from "../composerContextPresentation";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import {
  type ComposerAttachmentIds,
  collectInlineContextIds,
  stripInlineContextReferences,
  type ComposerContextReference,
  type ComposerInlineReference,
  ensureInlineContextReferences,
  formatInlineContextReference,
  insertInlineContextReference,
  inlineContextReferenceReplacement,
  leadingBoundary,
} from "~/lib/composerContextReferences";
import {
  asKnownContextRecord,
  composerContextImportLookupIds,
  isSameComposerContextPayload,
  uploadedAttachmentContextRecord,
  attachmentContextRecord,
  fileContextReference,
  imageContextReference,
  previewAnnotationContextId,
  previewAnnotationContextRecord,
  previewAnnotationContextReference,
  previewAnnotationFromRecord,
  reviewCommentContextId,
  reviewCommentContextReference,
  reviewCommentContextRecord,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
  terminalContextReference,
  terminalContextRecord,
  threadContextRecord,
  threadContextReference,
} from "~/lib/composerContextRecords";
import {
  chatMentionSearchQuery,
  matchComposerThreadItems,
  rankComposerChatMentions,
} from "@t3tools/client-runtime/composerThreadItems";
import { useThreadContextDrop, threadContextDropTargetProps } from "./threadContextDrag";
import { readThreadShell, useThreadShells } from "~/state/entities";
import { requestConfirmDialog } from "~/confirmDialog";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import type {
  ComposerContextClipboardFragment,
  ComposerContextRecord,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { resolveAssetUrl } from "~/assets/assetUrls";
import { assetEnvironment } from "~/state/assets";
import { readPreparedConnection } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { orchestrationEnvironment } from "~/state/orchestration";
import { threadContextAttachment } from "~/lib/threadContextAttachment";
import { useConnectedEnvironmentIds, useEnvironments } from "~/state/environments";
import { usePrivacyLabel, usePrivacyMode } from "~/hooks/usePrivacyMode";
import {
  pullRequestEnvironment,
  usePullRequestList,
  type EnvironmentQueryTarget,
} from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { useDebouncedValue, useThreadSearch } from "~/state/queries";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { PlanTip } from "./PlanTip";
import type { AccountTipThread } from "@t3tools/client-runtime/plan-tip";
import { resolveModelPickerSelectedModel } from "./ModelPickerContent";
import {
  type ComposerCommandItem,
  ComposerCommandMenu,
  composerSuggestionOptionId,
} from "./ComposerCommandMenu";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { CompactComposerControlsMenu } from "./CompactComposerControlsMenu";
import { ComposerImageThumbnail } from "./ComposerImageThumbnail";
import { ComposerPrimaryActions } from "./ComposerPrimaryActions";
import { ComposerAddMenu, SubagentsOffDialog } from "./ComposerAddMenu";
import { ComposerPendingApprovalPanel } from "./ComposerPendingApprovalPanel";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import { ComposerPlanFollowUpBanner } from "./ComposerPlanFollowUpBanner";
import {
  ComposerControl,
  ComposerControlIcon,
  ComposerControlSeparator,
  ComposerSelectControl,
} from "./ComposerControl";
import { useHorizontalScrollEdges } from "../ui/horizontalScroll";
import {
  composerMenuHighlightToKeep,
  resolveComposerMenuActiveItemId,
} from "./composerMenuHighlight";
import { buildPullRequestReferenceContext } from "../pullRequest/pullRequestDetail.logic";
import {
  matchesPullRequestQuery,
  rankPullRequestMatches,
} from "../pullRequest/pullRequestList.logic";
import {
  composerBuiltInSlashRecencyKey,
  composerPathWorkspaceKey,
  composerProviderSlashRecencyKey,
  composerSkillRecencyKey,
  orderByComposerRecentUse,
} from "@t3tools/client-runtime/composer-command-recency";
import {
  readRecentComposerCommands,
  readRecentComposerPaths,
  recordRecentComposerCommand,
  recordRecentComposerPath,
} from "./composerRecencyStorage";
import {
  searchSlashCommandItems,
  slashCommandItemsForPromptPosition,
} from "./composerSlashCommandSearch";
import {
  getComposerPromptInjectionState,
  getComposerProviderState,
  renderProviderTraitsMenuContent,
  providerEffortDisplay,
  renderProviderReasoningColumn,
  renderProviderTraitsPicker,
} from "./composerProviderState";
import { ContextWindowMeter, ContextWindowMeterPlaceholder } from "./ContextWindowMeter";
import {
  providerSupportsManualCompaction,
  resolveContextWindowModelDisplayName,
  shouldReserveContextWindowMeter,
} from "./ContextWindowMeter.logic";
import {
  attachVideoThumbnail,
  buildAttachmentVideoPreview,
  buildExpandedImagePreview,
  type ExpandedImagePreview,
} from "./ExpandedImagePreview";
import {
  SNAP_SHOT_ATTACHMENT_FRAME_CLASS,
  SnapShotAttachmentDetails,
} from "./SnapShotAttachmentDetails";
import {
  getPendingSnapShotAnimations,
  pendingSnapShotAnimationIdsForTarget,
  scheduleSnapShotAnimationDestination,
  setSnapShotAnimationDestination,
  shouldAnimateSnapShotArrival,
  subscribeToPendingSnapShotAnimations,
} from "../../lib/snapShotAnimation";
import { resizeSnapShotSource } from "../../lib/snapShotSource";
import { basenameOfPath } from "../../pierre-icons";
import { cn, isMacPlatform, randomUUID } from "~/lib/utils";
import {
  getComposerPromptLengthValidationMessage,
  getComposerSubmissionValidationMessage,
  submitComposerDraft,
} from "./composerSubmission";
import { ComposerPromptLengthValidation } from "./ComposerPromptLengthValidation";
import { PierreEntryIcon } from "./PierreEntryIcon";
import {
  copiedComposerAttachmentFile,
  rememberCopiedComposerAttachments,
} from "../../lib/copiedComposerAttachments";
import { pendingDraftWork, withPendingDraftWork } from "./pendingDraftWork";
import { persistQueuedEditImages } from "./queuedMessageEdit";
import {
  addPreparingComposerImages,
  earlierImagesJoined,
  countPreparingComposerImages,
  isPreparingComposerImage,
  prepareImageWhileActive,
  removePreparingComposerImages,
  usePreparingComposerImages,
} from "./preparingComposerImages";
import { insertAttachmentReferencesForDraft } from "./composerAttachmentReferences";
import {
  importComposerThreadAttachment,
  remainingComposerAttachmentSlots,
  reserveAttachmentSlots,
} from "./composerThreadImport";
import { isTimelineScrollTarget } from "./timelineScrollTarget";
import {
  createComposerScrollGestureState,
  recordComposerScrollGestureEvent,
  shouldCollapseComposerForScrollKey,
  resetComposerScrollGesture,
  suppressActiveComposerScrollGesture,
} from "./composerScrollGesture";
import { prepareVideoFirstFrame } from "../../lib/videoFirstFrame";
import { observeResize } from "~/lib/observeResize";

function ComposerVideoThumbnail({ file }: { file: File }) {
  const setVideo = useCallback(
    (video: HTMLVideoElement | null) => {
      if (!video) return;
      return attachVideoThumbnail(video, file);
    },
    [file],
  );

  return (
    <video
      ref={setVideo}
      muted
      playsInline
      preload="metadata"
      aria-hidden="true"
      onLoadedMetadata={(event) => prepareVideoFirstFrame(event.currentTarget)}
      className="pointer-events-none absolute inset-0 size-full object-cover"
    />
  );
}

type ComposerCommandMenuPosition = {
  bottom: number;
  left: number;
  maxHeight: number;
  width: number;
};

function SnapShotAttachmentFrame({
  animationId,
  animationSource,
  arrival,
  animateArrival,
  className,
  ...props
}: ComponentProps<"div"> & {
  readonly animationId?: string | undefined;
  readonly animationSource?: SnapShotSource | undefined;
  readonly arrival?: boolean | undefined;
  readonly animateArrival?: boolean | undefined;
}) {
  const frameRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame || (!animationId && !arrival)) return;
    frame.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (!animationId) return;

    return scheduleSnapShotAnimationDestination(animationId, () =>
      setSnapShotAnimationDestination(animationId, frame, animationSource),
    );
  }, [animationId, animationSource, arrival]);

  return (
    <div
      ref={frameRef}
      className={cn(
        animateArrival &&
          !animationId &&
          "origin-center transition-[opacity,scale] duration-300 ease-drawer starting:scale-95 starting:opacity-0 motion-reduce:transition-none motion-reduce:starting:scale-100 motion-reduce:starting:opacity-100",
        className,
      )}
      {...props}
    />
  );
}

function detectComposerTrigger(text: string, cursor: number) {
  return detectTokenTrigger(text, cursor) ?? detectComposerModelPlanTrigger(text, cursor);
}

// Capture before reading the clipboard, preparing pictures or fetching a dropped chat.
let attachmentOrder = 0;
const nextAttachmentOrder = () => attachmentOrder++;

const COMPOSER_PULL_REQUEST_LIST_LIMIT = 99;
const isEnvironmentRequestInvalidError = Schema.is(EnvironmentRequestInvalidError);
const COMPOSER_PULL_REQUEST_RESULT_LIMIT = 12;
const EMPTY_PULL_REQUEST_LIST_TARGETS: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>> =
  [];

const COMPOSER_SCROLL_COLLAPSE_THRESHOLD_PX = 24;
const COMPOSER_SCROLL_GESTURE_RESET_MS = 120;
const COMPOSER_RESTING_TRANSITION_CLEANUP_BUFFER_MS = 50;
const COMPOSER_RESTING_TRANSITION_EASING = "cubic-bezier(0.32, 0.72, 0, 1)";
const COMPOSER_RESTING_CONTROLS_ARRIVAL_DRIFT_PX = 4;

function useComposerRestingTransition(
  isCollapsed: boolean,
  isResting: boolean,
  restingControlsRef: React.RefObject<HTMLDivElement | null>,
  onOverlayHeightChange: (height: number) => void,
  animationsActive: boolean,
  animationDurationMs: number,
) {
  const elementRef = useRef<HTMLDivElement>(null);
  const isCollapsedRef = useCommittedRef(isCollapsed);
  const previousCollapsedRef = useRef(isCollapsed);
  const previousRestingRef = useRef(isResting);
  const previousHeightRef = useRef<number | null>(null);
  const previousModelStripHeightRef = useRef<number | null>(null);
  const previousContentOffsetsRef = useRef<{
    promptFromTop: number | null;
    promptHeight: number | null;
    actionFromBottom: number | null;
    controlsFromBottom: number | null;
    controlsFromLeft: number | null;
    surfaceBottomInset: number | null;
  }>({
    promptFromTop: null,
    promptHeight: null,
    actionFromBottom: null,
    controlsFromBottom: null,
    controlsFromLeft: null,
    surfaceBottomInset: null,
  });
  const animationRef = useRef<Animation | null>(null);
  const animationTargetHeightRef = useRef<number | null>(null);
  const contentAnimationsRef = useRef<Animation[]>([]);
  const stateChangeAnimationsRef = useRef<Animation[]>([]);
  const pinnedOverlayRef = useRef<HTMLElement | null>(null);
  const transitionCleanupTimeoutRef = useRef<number | null>(null);
  const transitionLayoutRequestRef = useRef(0);
  const hasCompletedInitialLayoutRef = useRef(false);

  const clearOverlayPin = useCallback(() => {
    // The overlay belongs to the chat view and outlives this composer, so it
    // is remembered from pin time rather than re-resolved through a ref that
    // React may already have detached during unmount.
    const overlay = pinnedOverlayRef.current;
    pinnedOverlayRef.current = null;
    overlay?.style.removeProperty("height");
    overlay?.style.removeProperty("display");
    overlay?.style.removeProperty("flex-direction");
    overlay?.style.removeProperty("justify-content");
  }, []);

  const clearTransitionStyles = useCallback(() => {
    const element = elementRef.current;
    const footer = element?.querySelector<HTMLElement>('[data-chat-composer-footer="true"]');
    element?.style.removeProperty("overflow");
    element?.style.removeProperty("clip-path");
    element?.style.removeProperty("overflow-clip-margin");
    element
      ?.querySelector<HTMLElement>('[data-chat-composer-surface="true"]')
      ?.style.removeProperty("height");
    footer?.style.removeProperty("position");
    footer?.style.removeProperty("top");
    footer?.style.removeProperty("bottom");
    footer?.style.removeProperty("left");
    footer?.style.removeProperty("right");
    footer?.style.removeProperty("height");
    const shell = element?.closest<HTMLElement>('[data-slot="composer-shell"]');
    shell?.removeAttribute("data-model-strip-transition");
    const modelStrip = shell?.querySelector<HTMLElement>('[data-composer-model-strip="true"]');
    for (const property of [
      "position",
      "top",
      "visibility",
      "height",
      "min-height",
      "padding-top",
      "align-items",
      "z-index",
      "pointer-events",
    ]) {
      modelStrip?.style.removeProperty(property);
    }
    clearOverlayPin();
  }, [clearOverlayPin]);

  const transitionToCurrentGeometry = useCallback(
    (stateChanged: boolean) => {
      const element = elementRef.current;
      const surface = element?.querySelector<HTMLElement>('[data-chat-composer-surface="true"]');
      if (!element || !surface) return;

      const nextIsCollapsed = isCollapsedRef.current;

      const visibleTransitionElement = (selector: string) =>
        Array.from(element.querySelectorAll<HTMLElement>(selector)).find(
          (candidate) => candidate.getClientRects().length > 0,
        ) ?? null;
      const prompt = visibleTransitionElement(
        '[data-composer-prompt-surface="true"], [data-chat-composer-transition-prompt="true"]',
      );
      const action = visibleTransitionElement('[data-chat-composer-transition-actions="true"]');
      const footer = element.querySelector<HTMLElement>('[data-chat-composer-footer="true"]');
      const continuousControls =
        element.dataset.inlineRestingControls === "true" ||
        element.dataset.modelOnlyStrip === "true";
      const controls = nextIsCollapsed
        ? restingControlsRef.current
        : element.querySelector<HTMLElement>('[data-chat-composer-controls="left"]');

      const shell = element.closest<HTMLElement>('[data-slot="composer-shell"]');
      const modelStrip = shell?.querySelector<HTMLElement>('[data-composer-model-strip="true"]');
      const interruptedStripHeight =
        animationRef.current && modelStrip ? modelStrip.getBoundingClientRect().height : null;
      const interruptedAnimation = animationRef.current;
      const interruptedPromptTop = interruptedAnimation
        ? (prompt?.getBoundingClientRect().top ?? null)
        : null;
      const interruptedActionTop = interruptedAnimation
        ? (action?.getBoundingClientRect().top ?? null)
        : null;
      const interruptedControlsLeft = interruptedAnimation
        ? (controls?.getBoundingClientRect().left ?? null)
        : null;
      const interruptedControlsTop = interruptedAnimation
        ? (controls?.getBoundingClientRect().top ?? null)
        : null;
      const interruptedHeight = interruptedAnimation
        ? element.getBoundingClientRect().height
        : null;
      const interruptedTargetHeight = animationTargetHeightRef.current;
      const interruptedCurrentTime =
        typeof interruptedAnimation?.currentTime === "number"
          ? interruptedAnimation.currentTime
          : null;
      const interruptedDuration = interruptedAnimation?.effect?.getComputedTiming().duration;
      if (transitionCleanupTimeoutRef.current !== null) {
        window.clearTimeout(transitionCleanupTimeoutRef.current);
        transitionCleanupTimeoutRef.current = null;
      }
      interruptedAnimation?.cancel();
      animationRef.current = null;
      for (const animation of contentAnimationsRef.current) animation.cancel();
      contentAnimationsRef.current = [];
      // The reveal and fade animations keep their own schedule across the
      // body-resize re-entries that retarget the geometry mid-flight (every
      // transition with a draft triggers one); cancelling them there would
      // pop their subjects to full visibility at the start of the tween.
      if (stateChanged) {
        for (const animation of stateChangeAnimationsRef.current) animation.cancel();
        stateChangeAnimationsRef.current = [];
      }
      clearTransitionStyles();

      const nextRect = element.getBoundingClientRect();
      const nextHeight = nextRect.height;
      const nextModelStripHeight = modelStrip?.getBoundingClientRect().height ?? null;
      // The chat view resize-observes the overlay to place the timeline
      // inset, the scroll-to-end pill, and the mini player. Publishing the
      // destination height here turns that feedback into one update instead
      // of a ChatView re-render on every animation frame.
      const overlay = element.closest<HTMLElement>('[data-chat-composer-overlay="true"]');
      const overlayRect = overlay?.getBoundingClientRect();
      const overlayHeight = overlayRect?.height ?? null;
      if (overlayHeight !== null) {
        onOverlayHeightChange(overlayHeight);
      }
      const nextPromptRect = prompt?.getBoundingClientRect() ?? null;
      const nextPromptTop = nextPromptRect?.top ?? null;
      const nextActionTop = action?.getBoundingClientRect().top ?? null;
      const nextControlsRect = controls?.getBoundingClientRect() ?? null;
      const nextControlsTop = nextControlsRect?.top ?? null;
      const footerBottom = footer ? nextRect.bottom - footer.getBoundingClientRect().bottom : 1;
      const previousHeight = interruptedHeight ?? previousHeightRef.current;
      const targetChanged =
        interruptedTargetHeight === null || Math.abs(interruptedTargetHeight - nextHeight) >= 0.5;
      const shouldAnimate = shouldAnimateComposerRestingTransition({
        hasCompletedInitialLayout: hasCompletedInitialLayoutRef.current,
        stateChanged,
        hasInterruptedAnimation: interruptedHeight !== null,
      });

      if (
        shouldAnimate &&
        animationsActive &&
        previousHeight !== null &&
        Math.abs(previousHeight - nextHeight) >= 0.5
      ) {
        const remainingDuration =
          typeof interruptedDuration === "number" && interruptedCurrentTime !== null
            ? Math.max(1, interruptedDuration - interruptedCurrentTime)
            : animationDurationMs;
        const duration =
          interruptedHeight !== null && !targetChanged ? remainingDuration : animationDurationMs;
        element.style.overflow = "clip";
        if (modelStrip) {
          // The model controls cross the input's lower edge on their way to the strip.
          const controlsClearance = Math.max(
            nextModelStripHeight ?? 0,
            previousModelStripHeightRef.current ?? 0,
          );
          element.style.overflowClipMargin = `${controlsClearance}px`;
          element.style.clipPath = `inset(0 0 -${controlsClearance}px 0)`;
        }
        surface.style.height = "100%";

        // Pinning the overlay at the destination height keeps the resize
        // observer quiet for the tween; bottom alignment keeps the animating
        // surface glued to the overlay's stable bottom edge. The pin lasts
        // only for the tween so later attachment, thread, font, and viewport
        // changes remain natural.
        if (overlay && overlayHeight !== null) {
          overlay.style.height = `${String(overlayHeight)}px`;
          overlay.style.display = "flex";
          overlay.style.flexDirection = "column";
          overlay.style.justifyContent = "flex-end";
          pinnedOverlayRef.current = overlay;
        }

        // Keep the footer attached to the stable bottom edge while the outer
        // height changes. Its resting absolute layout otherwise spans the old
        // height on collapse, while its expanded flow layout falls below the
        // clipped surface on expansion.
        if (footer) {
          footer.style.position = "absolute";
          footer.style.top = "auto";
          footer.style.bottom = `${String(footerBottom)}px`;
          footer.style.height = "3rem";
          if (nextIsCollapsed) {
            footer.style.left = "auto";
            footer.style.right = "1px";
          } else {
            footer.style.left = "1px";
            footer.style.right = "1px";
          }
        }

        let stripAnimation: Animation | null = null;
        if (modelStrip) {
          const stripHeight = modelStrip.getBoundingClientRect().height;
          const stripOverlap = -Number.parseFloat(getComputedStyle(modelStrip).marginTop);
          const fromHeight =
            interruptedStripHeight ??
            (previousCollapsedRef.current
              ? (previousModelStripHeightRef.current ?? stripHeight)
              : stripOverlap);
          const toHeight = nextIsCollapsed ? stripHeight : stripOverlap;
          modelStrip.style.position = "relative";
          modelStrip.style.top = "auto";
          modelStrip.style.visibility = "visible";
          modelStrip.style.minHeight = "0";
          // Padding must not impose a 24px minimum on the 16px overlap endpoint.
          // Keep the controls bottom-aligned while the strip retracts behind the input.
          modelStrip.style.paddingTop = "0";
          modelStrip.style.alignItems = "flex-end";
          modelStrip.style.pointerEvents = "none";
          modelStrip.style.zIndex = "20";
          shell?.setAttribute("data-model-strip-transition", "true");
          stripAnimation = modelStrip.animate(
            [{ height: `${fromHeight}px` }, { height: `${toHeight}px` }],
            { duration, easing: COMPOSER_RESTING_TRANSITION_EASING, fill: "both" },
          );
        }

        const animation = element.animate(
          [{ height: `${previousHeight}px` }, { height: `${nextHeight}px` }],
          {
            duration,
            easing: COMPOSER_RESTING_TRANSITION_EASING,
            fill: "both",
          },
        );
        animationRef.current = animation;
        animationTargetHeightRef.current = nextHeight;

        const animatedRect = element.getBoundingClientRect();
        const previousBottom =
          overlayRect && previousContentOffsetsRef.current.surfaceBottomInset !== null
            ? overlayRect.bottom - previousContentOffsetsRef.current.surfaceBottomInset
            : animatedRect.bottom;
        const bottomShift = previousBottom - animatedRect.bottom;
        const previousPromptTop =
          interruptedPromptTop ??
          (previousContentOffsetsRef.current.promptFromTop === null
            ? null
            : animatedRect.top + bottomShift + previousContentOffsetsRef.current.promptFromTop);
        const previousActionTop =
          interruptedActionTop ??
          (previousContentOffsetsRef.current.actionFromBottom === null
            ? null
            : previousBottom - previousContentOffsetsRef.current.actionFromBottom);
        const contentAnimations: Animation[] = stripAnimation ? [stripAnimation] : [];
        const animateContentPosition = (
          content: HTMLElement | null,
          previousTop: number | null,
          previousLeft: number | null = null,
        ) => {
          if (!content || previousTop === null) return;
          const rect = content.getBoundingClientRect();
          const offset = previousTop - rect.top;
          const offsetX = previousLeft === null ? 0 : previousLeft - rect.left;
          if (Math.abs(offset) < 0.5 && Math.abs(offsetX) < 0.5) return;
          contentAnimations.push(
            content.animate(
              [{ transform: `translate(${offsetX}px, ${offset}px)` }, { transform: "none" }],
              {
                duration,
                easing: COMPOSER_RESTING_TRANSITION_EASING,
              },
            ),
          );
        };
        animateContentPosition(prompt, previousPromptTop);
        animateContentPosition(action, previousActionTop);
        if (continuousControls) {
          const previousControlsTop =
            interruptedControlsTop ??
            (previousContentOffsetsRef.current.controlsFromBottom === null
              ? null
              : previousBottom - previousContentOffsetsRef.current.controlsFromBottom);
          const previousControlsLeft =
            interruptedControlsLeft ??
            (previousContentOffsetsRef.current.controlsFromLeft === null
              ? null
              : animatedRect.left + previousContentOffsetsRef.current.controlsFromLeft);
          animateContentPosition(controls, previousControlsTop, previousControlsLeft);
        }
        contentAnimationsRef.current = contentAnimations;

        if (stateChanged) {
          const stateChangeAnimations: Animation[] = [];

          // A prompt that gains lines on expansion would otherwise slide up
          // from under the footer band as one block. Opening a bottom clip in
          // step with the tween instead unfurls the extra lines beneath the
          // rising first line, so no text crosses the returning controls.
          const previousPromptHeight = previousContentOffsetsRef.current.promptHeight;
          if (
            !nextIsCollapsed &&
            prompt &&
            nextPromptRect &&
            previousPromptHeight !== null &&
            nextPromptRect.height - previousPromptHeight >= 0.5
          ) {
            const hiddenHeight = nextPromptRect.height - previousPromptHeight;
            stateChangeAnimations.push(
              prompt.animate(
                [
                  { clipPath: `inset(0 0 ${String(hiddenHeight)}px 0)` },
                  { clipPath: "inset(0 0 0 0)" },
                ],
                {
                  duration,
                  easing: COMPOSER_RESTING_TRANSITION_EASING,
                },
              ),
            );
          }

          // The footer controls teleport between the composer footer and the
          // context strip below it in a single commit. Fading the arriving
          // cluster in along its direction of travel reads as one continuous
          // move instead of a pop. Collapsing controls land in empty strip
          // space and can appear immediately, but expanding controls return
          // to the bottom row the prompt still occupies while the surface is
          // short, so they stay hidden through the first half of the tween
          // and fade in once the geometry has mostly settled.
          const arrivingControls = nextIsCollapsed
            ? restingControlsRef.current
            : element.querySelector<HTMLElement>('[data-chat-composer-controls="left"]');
          if (arrivingControls && !continuousControls) {
            const drift = nextIsCollapsed
              ? -COMPOSER_RESTING_CONTROLS_ARRIVAL_DRIFT_PX
              : COMPOSER_RESTING_CONTROLS_ARRIVAL_DRIFT_PX;
            stateChangeAnimations.push(
              arrivingControls.animate(
                [
                  { opacity: 0, transform: `translateY(${String(drift)}px)` },
                  { opacity: 1, transform: "none" },
                ],
                {
                  duration: nextIsCollapsed ? duration : duration / 2,
                  delay: nextIsCollapsed ? 0 : duration / 2,
                  fill: "backwards",
                  easing: COMPOSER_RESTING_TRANSITION_EASING,
                },
              ),
            );
          }

          const arrivingImagePreviews = nextIsCollapsed
            ? Array.from(
                element.querySelectorAll<HTMLElement>('[data-chat-composer-resting-images="true"]'),
              )
            : Array.from(
                element.querySelectorAll<HTMLElement>('[data-chat-composer-expanded-image="true"]'),
              );
          for (const imagePreview of arrivingImagePreviews) {
            stateChangeAnimations.push(
              imagePreview.animate([{ opacity: 0 }, { opacity: 1 }], {
                duration: nextIsCollapsed ? duration : duration / 2,
                delay: nextIsCollapsed ? 0 : duration / 2,
                fill: "backwards",
                easing: COMPOSER_RESTING_TRANSITION_EASING,
              }),
            );
          }
          stateChangeAnimationsRef.current = stateChangeAnimations;
        }

        const finishTransition = (cancelAnimations: boolean) => {
          if (animationRef.current !== animation) return;
          if (transitionCleanupTimeoutRef.current !== null) {
            window.clearTimeout(transitionCleanupTimeoutRef.current);
            transitionCleanupTimeoutRef.current = null;
          }
          if (cancelAnimations) {
            animation.cancel();
            for (const contentAnimation of contentAnimationsRef.current) {
              contentAnimation.cancel();
            }
            for (const stateChangeAnimation of stateChangeAnimationsRef.current) {
              stateChangeAnimation.cancel();
            }
          }
          animationRef.current = null;
          animationTargetHeightRef.current = null;
          contentAnimationsRef.current = [];
          stateChangeAnimationsRef.current = [];
          animation.cancel();
          stripAnimation?.cancel();
          clearTransitionStyles();
        };
        void animation.finished.catch(() => undefined).then(() => finishTransition(false));
        // A suspended document timeline can leave `finished` pending while
        // these measurement styles remain active. Wall-clock cleanup makes
        // the natural layout the eventual source of truth in that case.
        transitionCleanupTimeoutRef.current = window.setTimeout(
          () => finishTransition(true),
          duration + COMPOSER_RESTING_TRANSITION_CLEANUP_BUFFER_MS,
        );
      } else {
        animationTargetHeightRef.current = null;
      }

      previousCollapsedRef.current = nextIsCollapsed;
      previousHeightRef.current = nextHeight;
      previousModelStripHeightRef.current = nextModelStripHeight;
      previousContentOffsetsRef.current = {
        promptFromTop: nextPromptTop === null ? null : nextPromptTop - nextRect.top,
        promptHeight: nextPromptRect?.height ?? null,
        actionFromBottom: nextActionTop === null ? null : nextRect.bottom - nextActionTop,
        controlsFromBottom: nextControlsTop === null ? null : nextRect.bottom - nextControlsTop,
        controlsFromLeft: nextControlsRect === null ? null : nextControlsRect.left - nextRect.left,
        surfaceBottomInset: overlayRect ? overlayRect.bottom - nextRect.bottom : null,
      };
    },
    [
      animationDurationMs,
      animationsActive,
      clearTransitionStyles,
      isCollapsedRef,
      onOverlayHeightChange,
      restingControlsRef,
    ],
  );

  useLayoutEffect(() => {
    const requestId = transitionLayoutRequestRef.current + 1;
    transitionLayoutRequestRef.current = requestId;
    const stateChanged = previousCollapsedRef.current !== isCollapsed;
    // A non-Git context strip enters or leaves flow through ChatView state in
    // an earlier layout effect. Let React flush that parent update before the
    // FLIP reads its destination geometry, while still running before paint.
    queueMicrotask(() => {
      if (transitionLayoutRequestRef.current !== requestId) return;
      transitionToCurrentGeometry(stateChanged);
    });
    return () => {
      if (transitionLayoutRequestRef.current === requestId) {
        transitionLayoutRequestRef.current += 1;
      }
    };
  }, [isCollapsed, transitionToCurrentGeometry]);

  // The resting flag can change while the collapsed layout stays the same,
  // for example when an unfocused thread crosses the phone breakpoint. The
  // chat view pairs overlay heights with that flag, so republish the natural
  // height for the new flag. A transition in flight publishes its own.
  useLayoutEffect(() => {
    if (previousRestingRef.current === isResting) return;
    previousRestingRef.current = isResting;
    if (animationRef.current) return;
    const overlay = elementRef.current?.closest<HTMLElement>('[data-chat-composer-overlay="true"]');
    if (overlay) onOverlayHeightChange(overlay.getBoundingClientRect().height);
  }, [isResting, onOverlayHeightChange]);

  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element) return;

    const body = element.querySelector<HTMLElement>('[data-chat-composer-body="true"]');
    return observeResize(body ? [element, body] : element, (entries) => {
      if (animationRef.current) {
        if (body && entries.some((entry) => entry.target === body)) {
          transitionToCurrentGeometry(false);
        }
        return;
      }
      const elementRect = element.getBoundingClientRect();
      const visibleTransitionElement = (selector: string) =>
        Array.from(element.querySelectorAll<HTMLElement>(selector)).find(
          (candidate) => candidate.getClientRects().length > 0,
        ) ?? null;
      const promptRect = visibleTransitionElement(
        '[data-composer-prompt-surface="true"], [data-chat-composer-transition-prompt="true"]',
      )?.getBoundingClientRect();
      const actionTop = visibleTransitionElement(
        '[data-chat-composer-transition-actions="true"]',
      )?.getBoundingClientRect().top;
      const controlsRect = (
        isCollapsedRef.current
          ? restingControlsRef.current
          : visibleTransitionElement('[data-chat-composer-controls="left"]')
      )?.getBoundingClientRect();
      previousHeightRef.current = elementRect.height;
      previousContentOffsetsRef.current = {
        promptFromTop: promptRect === undefined ? null : promptRect.top - elementRect.top,
        promptHeight: promptRect?.height ?? null,
        actionFromBottom: actionTop === undefined ? null : elementRect.bottom - actionTop,
        controlsFromBottom:
          controlsRect === undefined ? null : elementRect.bottom - controlsRect.top,
        controlsFromLeft: controlsRect === undefined ? null : controlsRect.left - elementRect.left,
        surfaceBottomInset:
          (element
            .closest<HTMLElement>('[data-chat-composer-overlay="true"]')
            ?.getBoundingClientRect().bottom ?? elementRect.bottom) - elementRect.bottom,
      };
    });
  }, [restingControlsRef, transitionToCurrentGeometry]);

  useEffect(() => {
    // Host discovery and width measurement settle through layout updates on
    // mount. Treat that bootstrap as initial geometry so an existing thread
    // paints at rest instead of visibly collapsing from the expanded height.
    hasCompletedInitialLayoutRef.current = true;
    return () => {
      if (transitionCleanupTimeoutRef.current !== null) {
        window.clearTimeout(transitionCleanupTimeoutRef.current);
        transitionCleanupTimeoutRef.current = null;
      }
      animationRef.current?.cancel();
      animationRef.current = null;
      animationTargetHeightRef.current = null;
      for (const animation of contentAnimationsRef.current) animation.cancel();
      contentAnimationsRef.current = [];
      for (const animation of stateChangeAnimationsRef.current) animation.cancel();
      stateChangeAnimationsRef.current = [];
      clearTransitionStyles();
    };
  }, [clearTransitionStyles]);

  return elementRef;
}

function composerCommandMenuPositionsEqual(
  a: ComposerCommandMenuPosition,
  b: ComposerCommandMenuPosition,
): boolean {
  return (
    a.bottom === b.bottom && a.left === b.left && a.maxHeight === b.maxHeight && a.width === b.width
  );
}

const EMPTY_CHAT_MENTION_ENVIRONMENTS: ReadonlyArray<EnvironmentId> = [];
const EMPTY_CHAT_MENTION_MATCHES: ReturnType<typeof useThreadSearch>["matches"] = [];

function ComposerCommandMenuLayer(props: { anchor: HTMLElement | null; children: ReactNode }) {
  const [position, setPosition] = useState<ComposerCommandMenuPosition | null>(null);

  useLayoutEffect(() => {
    const anchor = props.anchor;
    if (!anchor) {
      setPosition(null);
      return;
    }

    const updatePosition = () => {
      const form = anchor.closest<HTMLElement>('[data-chat-composer-form="true"]');
      const mainSurface = form?.querySelector<HTMLElement>(
        '[data-chat-composer-main-surface="true"]',
      );
      const rect = (mainSurface ?? form ?? anchor).getBoundingClientRect();
      const rootFontSizePx =
        Number.parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 16;
      const drawerInsetRem = Number.parseFloat(
        window.getComputedStyle(form ?? anchor).getPropertyValue("--chat-composer-drawer-inset"),
      );
      const drawerInset = drawerInsetRem * rootFontSizePx;
      const width = rect.width - drawerInset * 2;
      if (width <= 0) {
        setPosition(null);
        return;
      }
      // One extra pixel prevents fractional layout coordinates from exposing
      // the canvas between the drawer mask and the composer's foreground edge.
      // Mirrors --chat-composer-attachment-overlap: calc(1rem + 1px).
      const composerOverlap = rootFontSizePx + 1;
      const next = {
        bottom: window.innerHeight - rect.top - composerOverlap,
        left: rect.left + drawerInset,
        maxHeight: Math.max(96, rect.top - 24 + composerOverlap),
        width,
      };
      setPosition((current) =>
        current && composerCommandMenuPositionsEqual(current, next) ? current : next,
      );
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);

    // The composer is centered and capped at a max width, so opening a side
    // panel slides it sideways without ever resizing it. Watching the anchor
    // alone would leave the menu behind; the ancestors are what shrink, and
    // they resize on every frame of the panel animation.
    const observed: Element[] = [anchor];
    for (let element = anchor.parentElement; element; element = element.parentElement) {
      observed.push(element);
    }
    const stopObserving = observeResize(observed, updatePosition);

    return () => {
      stopObserving();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [props.anchor]);

  if (!position) return null;

  return createPortal(
    <div
      className="pointer-events-auto fixed z-40 flex flex-col [-webkit-app-region:no-drag]"
      data-composer-drawer-layer="true"
      style={{
        bottom: position.bottom,
        left: position.left,
        maxHeight: position.maxHeight,
        width: position.width,
      }}
    >
      {props.children}
    </div>,
    document.body,
  );
}
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import {
  ComposerWorkflowChip,
  ComposerWorkflowPicker,
  composerWorkflowProblem,
  matchComposerWorkflowItems,
  openComposerWorkflowPicker,
  setComposerWorkflow,
  useComposerWorkflow,
  useStartComposerWorkflow,
} from "../workflows/ComposerWorkflow";
import { useWorkflowsState } from "../workflows/useWorkflows";
import { useWorkflowsBeta } from "../workflows/workflowsBeta";
import { useWrappedOffer } from "../../state/wrapped";
import {
  HeadphonesIcon,
  BotIcon,
  CircleAlertIcon,
  PaperclipIcon,
  PencilRulerIcon,
  PlayIcon,
  ShieldIcon,
  XIcon,
} from "lucide-react";
import { proposedPlanTitle } from "@t3tools/shared/proposedPlanText";
import { agentToSetUpInWelcome } from "../../onboarding/providerReadiness.logic";
import { hasProviderSetup } from "./ProviderStatusBanner";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  NO_PROVIDER_MODEL_SELECTION,
  sortProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { type AppModelOption, getAppModelOptionsForInstance } from "../../modelSelection";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { isVideoAttachment, type SessionPhase } from "../../types";
import {
  buildComposerPromptHistoryEntries,
  type ComposerPromptHistoryMentions,
  type ComposerPromptHistoryMessage,
  insertEarlierPrompt,
  promptWithVisibleLabels,
  type ComposerPromptHistoryEntry,
  stepComposerPromptHistory,
  type ComposerPromptHistoryPosition,
} from "./composerPromptHistory";
import { questionDraftText, type PendingUserInputDraftAnswer } from "../../pendingUserInput";
import type { LatestProposedPlanState } from "@t3tools/client-runtime/state/proposed-plan";
import type { PendingApproval, PendingUserInput } from "../../session-logic";
import {
  resolveComposerDispatchMode,
  type ComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";
import type { ContextWindowSnapshot } from "../../lib/contextWindow";
import {
  dedupeSlashMenuItems,
  getProviderSlashCommandsForSlashMenu,
  getProviderSkillsForSlashMenu,
  hasCompleteProviderWorkspaceSnapshot,
  hasCurrentProviderWorkspaceSnapshot,
  resolveProviderSkillsForCwd,
  resolveProviderSlashCommandsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import { useSharedSkillsCatalog } from "../../state/useSharedSkills";
import { searchProviderSkills } from "../../providerSkillSearch";
import { useDelayedStatus } from "../../hooks/useDelayedStatus";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useSoftwareKeyboardOpen } from "../../hooks/useSoftwareKeyboardOpen";
import { useStableCallback } from "../../hooks/useStableCallback";
import { usePanelAnimationSettings, usePanelPresence } from "../../panelAnimations";
import { useAtomValue } from "@effect/atom-react";
import { formatComposerSecretPlaceholder } from "@t3tools/client-runtime/secret-request";
import { useAtomCommand } from "../../state/use-atom-command";
import { readEnvironmentScope, useEnvironmentScopesPending } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { AddSecretDialog } from "./AddSecretDialog";
import { subagentsToggleNeedsConfirm } from "@t3tools/shared/chatControls";
import type { ReviewCommentContext } from "../../reviewCommentContext";

const WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS = 10_000;

const extendReplacementRangeForTrailingSpace = (
  text: string,
  rangeEnd: number,
  replacement: string,
): number => {
  if (!replacement.endsWith(" ")) {
    return rangeEnd;
  }
  return text[rangeEnd] === " " ? rangeEnd + 1 : rangeEnd;
};

function stringArraysEqual(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function useRestingComposerControlsLayout(
  host: HTMLDivElement | null,
  useControlsAsHost = false,
  blockSpecsById?: Readonly<Record<string, ComposerControlBlockSpec>>,
) {
  const [controls, setControls] = useState<HTMLDivElement | null>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const attachControls = useCallback((element: HTMLDivElement | null) => {
    controlsRef.current = element;
    setControls(element);
  }, []);
  const hostRef = useCommittedRef(host);
  const [layout, setLayout] = useState<RestingComposerControlsLayout>({
    hiddenCount: 0,
    visible: true,
    hiddenBlockIds: [],
    iconOnlyBlockIds: [],
    showOverflow: false,
    step: 0,
  });

  const measure = useCallback(() => {
    const currentHost = useControlsAsHost ? controls : hostRef.current;
    if (currentHost === null || !controls) return;

    const measurement = measureRestingComposerControls(controls);
    if (!measurement) return;
    const style = getComputedStyle(currentHost);
    const hostWidth =
      currentHost.clientWidth -
      (Number.parseFloat(style.paddingInlineStart) || 0) -
      (Number.parseFloat(style.paddingInlineEnd) || 0);
    const blockSpecs =
      blockSpecsById && measurement.blockIds.every((id) => id in blockSpecsById)
        ? measurement.blockIds.map((id) => blockSpecsById[id]!)
        : undefined;

    setLayout((current) => {
      const next = resolveRestingComposerControlsLayout({
        ...measurement,
        ...(blockSpecs ? { blockSpecs } : {}),
        hostWidth,
        previous: current,
      });
      return next.hiddenCount === current.hiddenCount &&
        next.iconOnlyCount === current.iconOnlyCount &&
        next.visible === current.visible &&
        next.showOverflow === current.showOverflow &&
        next.step === current.step &&
        stringArraysEqual(next.hiddenBlockIds, current.hiddenBlockIds) &&
        stringArraysEqual(next.iconOnlyBlockIds, current.iconOnlyBlockIds)
        ? current
        : next;
    });
  }, [controls, hostRef, useControlsAsHost, blockSpecsById]);

  useLayoutEffect(measure, [measure, host]);
  useEffect(() => {
    const currentHost = useControlsAsHost ? controls : host;
    if (!currentHost || !controls) return;
    let stopObserving = () => {};
    const observeControls = () => {
      stopObserving();
      stopObserving = observeResize(
        [
          currentHost,
          controls,
          ...controls.querySelectorAll<HTMLElement>(
            "[data-resting-block], [data-composer-control-label], [data-chat-provider-model-picker-label]",
          ),
        ],
        // Called with the first sizes too, before the paint.
        measure,
      );
    };
    observeControls();
    const mutations = new MutationObserver(observeControls);
    mutations.observe(controls, { childList: true, subtree: true, characterData: true });
    document.fonts.addEventListener("loadingdone", measure);
    return () => {
      stopObserving();
      mutations.disconnect();
      document.fonts.removeEventListener("loadingdone", measure);
    };
  }, [host, controls, useControlsAsHost, measure]);

  return {
    controlsRef,
    attachControls,
    hiddenBlockCount: layout.hiddenCount,
    iconOnlyBlockCount: layout.iconOnlyCount ?? 0,
    hiddenBlockIds: layout.hiddenBlockIds ?? [],
    iconOnlyBlockIds: layout.iconOnlyBlockIds ?? [],
    showOverflow: layout.showOverflow ?? layout.hiddenCount > 0,
    controlsVisible: layout.visible,
  };
}

type RuntimeModeOption = { mode: RuntimeMode } & (typeof runtimeModeConfig)[RuntimeMode];
const runtimeModeOptions = runtimeModes.map((mode) => ({ mode, ...runtimeModeConfig[mode] }));
const supervisedRuntimeModeOption = {
  mode: "approval-required" as const,
  ...runtimeModeConfig["approval-required"],
};
export const ComposerFooterModeControls = memo(function ComposerFooterModeControls(props: {
  showInteractionModeToggle: boolean;
  interactionMode: ProviderInteractionMode;
  runtimeMode: RuntimeMode;
  providerDriver: ProviderDriverKind;
  /** The mode new chats start in. A chat in any other mode shows the mode's name. */
  defaultRuntimeMode?: RuntimeMode | undefined;
  runtimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  size?: "sm" | "xs";
  hidden?: boolean;
  onToggleInteractionMode: () => void;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
}) {
  const size = props.size ?? "sm";
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(props.hidden);
  const runtimeModeOption =
    props.runtimeModeOptions.find((option) => option.mode === props.runtimeMode) ??
    supervisedRuntimeModeOption;
  const RuntimeModeIcon = runtimeModeOption.icon;
  const notice = commonRuntimeModeNotice(props.providerDriver);
  const differsFromDefault =
    props.defaultRuntimeMode !== undefined && runtimeModeOption.mode !== props.defaultRuntimeMode;
  const interactionModeTooltip =
    props.interactionMode === "plan"
      ? "Plan mode — click to return to normal build mode"
      : "Default mode — click to enter plan mode";

  const interactionModeToggle = props.showInteractionModeToggle ? (
    <Tooltip>
      <TooltipTrigger
        render={
          <ComposerControl
            size={size}
            className="shrink-0 whitespace-nowrap"
            aria-pressed={props.interactionMode === "plan"}
            type="button"
            onClick={props.onToggleInteractionMode}
            aria-label={interactionModeTooltip}
          />
        }
      >
        {props.interactionMode === "plan" ? (
          <ComposerControlIcon
            icon={PencilRulerIcon}
            size={size}
            className="text-current opacity-100"
          />
        ) : (
          <ComposerControlIcon
            icon={BotIcon}
            size={size}
            opticalSize={size === "xs" ? "default" : "large"}
          />
        )}
        <span data-composer-control-label className="sr-only sm:not-sr-only">
          {props.interactionMode === "plan" ? "Plan" : "Build"}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="top">{interactionModeTooltip}</TooltipPopup>
    </Tooltip>
  ) : null;

  return (
    <>
      <Tooltip>
        <Select
          open={open}
          onOpenChange={setOpen}
          value={props.runtimeMode}
          onValueChange={(value) => props.onRuntimeModeChange(value!)}
        >
          <TooltipTrigger
            render={
              <ComposerSelectControl
                data-composer-shortcut="composer.mode"
                size={size}
                aria-label={`Runtime mode: ${runtimeModeOption.label}`}
              />
            }
          >
            {/* Default mode shows icon + chevron so it reads as a menu; any non-default
                mode spells its name out alongside the icon and chevron. */}
            <ComposerControlIcon icon={RuntimeModeIcon} size={size} />
            {differsFromDefault ? (
              <span data-composer-control-label aria-hidden>
                {runtimeModeOption.label}
              </span>
            ) : null}
            <SelectValue className="sr-only">{runtimeModeOption.label}</SelectValue>
          </TooltipTrigger>
          <SelectPopup alignItemWithTrigger={false} {...composerFloatingLayerProps}>
            {notice && (
              <div aria-hidden className="px-2 py-1.5 font-medium text-muted-foreground text-xs">
                {notice}
              </div>
            )}
            {props.runtimeModeOptions.map((option) => {
              const OptionIcon = option.icon;
              return (
                <SelectItem
                  key={option.mode}
                  value={option.mode}
                  hideIndicator
                  className="min-w-64"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="grid min-w-0 flex-1 gap-0.5">
                      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                        <OptionIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        {option.label}
                      </span>
                      <span className="text-muted-foreground text-xs leading-4">
                        {option.description}
                      </span>
                      <span
                        className={notice ? "sr-only" : "text-muted-foreground text-xs leading-4"}
                      >
                        {runtimeModeEnforcementLabel(props.providerDriver, option.mode)}
                      </span>
                    </div>
                  </div>
                </SelectItem>
              );
            })}
          </SelectPopup>
        </Select>
        <TooltipPopup side="top">
          <span className="font-medium">{runtimeModeOption.label}</span>
          <span className="text-muted-foreground"> · {runtimeModeOption.description}</span>
        </TooltipPopup>
      </Tooltip>

      {interactionModeToggle}
    </>
  );
});

const ComposerFooterPrimaryActions = memo(function ComposerFooterPrimaryActions(props: {
  compact: boolean;
  canOperateThread: boolean;
  activeContextWindow: ContextWindowSnapshot | null;
  reserveContextWindowMeter: boolean;
  activeThreadModelDisplayName: string | null;
  isPreparingWorktree: boolean;
  pendingAction: {
    questionIndex: number;
    isLastQuestion: boolean;
    canAdvance: boolean;
    isResponding: boolean;
    isComplete: boolean;
  } | null;
  isRunning: boolean;
  canInterrupt: boolean;
  waitingForConnection?: boolean | undefined;
  runId: string | null;
  canSteer: boolean;
  followUpBehavior: "queue" | "steer";
  alternateShortcutLabel: string | null;
  showPlanFollowUpPrompt: boolean;
  promptHasText: boolean;
  isSendBusy: boolean;
  sendDisabledReason: string | null;
  isConnecting: boolean;
  isEnvironmentUnavailable: boolean;
  unavailableReason: string | null;
  hasSendableContent: boolean;
  canResume: boolean;
  preserveComposerFocusOnPointerDown?: boolean;
  isEditingQueuedMessage: boolean;
  onSubmitMessage: React.MouseEventHandler<HTMLButtonElement>;
  onResume: () => void;
  onPreviousPendingQuestion: () => void;
  onInterrupt: () => void | Promise<boolean>;
  onStopReply?: (() => void) | undefined;
  stopHelperSummary?: string | null | undefined;
  onImplementPlanInNewThread: () => void;
  onCompactContext?: (() => void) | undefined;
  compactDisabled: boolean;
  compactDisabledReason: string | null;
}) {
  return (
    <>
      {props.activeContextWindow ? (
        <ContextWindowMeter
          usage={props.activeContextWindow}
          modelDisplayName={props.activeThreadModelDisplayName}
          onCompact={props.onCompactContext}
          compactDisabled={props.compactDisabled}
          compactDisabledReason={props.compactDisabledReason}
        />
      ) : props.reserveContextWindowMeter ? (
        <ContextWindowMeterPlaceholder />
      ) : null}
      <ComposerPrimaryActions
        compact={props.compact}
        canOperateThread={props.canOperateThread}
        pendingAction={props.pendingAction}
        isRunning={props.isRunning}
        canInterrupt={props.canInterrupt}
        waitingForConnection={props.waitingForConnection}
        runId={props.runId}
        canSteer={props.canSteer}
        followUpBehavior={props.followUpBehavior}
        alternateShortcutLabel={props.alternateShortcutLabel}
        showPlanFollowUpPrompt={props.showPlanFollowUpPrompt}
        promptHasText={props.promptHasText}
        isSendBusy={props.isSendBusy}
        sendDisabledReason={props.sendDisabledReason}
        isConnecting={props.isConnecting}
        isEnvironmentUnavailable={props.isEnvironmentUnavailable}
        unavailableReason={props.unavailableReason}
        isPreparingWorktree={props.isPreparingWorktree}
        hasSendableContent={props.hasSendableContent}
        canResume={props.canResume}
        preserveComposerFocusOnPointerDown={props.preserveComposerFocusOnPointerDown ?? false}
        isEditingQueuedMessage={props.isEditingQueuedMessage}
        onSubmitMessage={props.onSubmitMessage}
        onResume={props.onResume}
        onPreviousPendingQuestion={props.onPreviousPendingQuestion}
        onInterrupt={props.onInterrupt}
        onStopReply={props.onStopReply}
        stopHelperSummary={props.stopHelperSummary}
        onImplementPlanInNewThread={props.onImplementPlanInNewThread}
      />
    </>
  );
});

// --------------------------------------------------------------------------
// Handle exposed to ChatView
// --------------------------------------------------------------------------

export interface ChatComposerHandle {
  focus: () => void;
  focusAtEnd: () => void;
  focusAt: (cursor: number) => void;
  /** Expand the desktop composer at the timeline end without taking focus. */
  restoreAfterTimelineReachedEnd: () => void;
  collapseForTimelineScrollKey: (key: string) => void;
  addDroppedFiles: (files: File[]) => void;
  addDroppedFolders: (folders: File[]) => void;
  hasPendingAttachments: () => boolean;
  insertTextAtEnd: (
    text: string,
    options?: { ensureLeadingBoundary?: boolean; clipboardData?: DataTransfer },
  ) => boolean;
  /** Apply large-paste folding for text redirected from a blurred composer. */
  pasteTextAtEnd: (text: string, options?: { bypassAutoAttachment?: boolean }) => boolean;
  citeAssistantText: (
    citation: AssistantCitation,
    sourceAnchor: AssistantCitationSourceAnchor,
  ) => boolean;
  openModelPicker: () => void;
  toggleModelPicker: () => void;
  openControl: (command: KeybindingCommand) => void;
  isModelPickerOpen: () => boolean;
  /** True when a collapsed caret sits before everything in the draft, including when it is empty. */
  isCaretAtStart: () => boolean;
  compactContext: () => void;
  readSnapshot: () => {
    value: string;
    cursor: number;
    expandedCursor: number;
    contextIds: string[];
  };
  /** Reset composer cursor/trigger/highlight after external prompt mutations (e.g. onSend). */
  resetCursorState: (options?: {
    cursor?: number;
    prompt?: string;
    detectTrigger?: boolean;
  }) => void;
  /** Insert a terminal context from the terminal drawer. */
  addTerminalContext: (selection: TerminalContextSelection) => void;
  /** Stop first-prompt suggestions after the first successful send. */
  markAutoModelSent?: () => void;
  /** Get the current prompt/effort/model state for use in send. */
  getSendContext: () => {
    autoModelFeedback?: Pick<
      AutoModelFeedback,
      "suggestedTier" | "confidence" | "suggestedModel" | "shown" | "accepted"
    >;
    answeringPendingUserInput: boolean;
    prompt: string;
    images: ComposerImageAttachment[];
    files: ComposerFileAttachment[];
    terminalContexts: TerminalContextDraft[];
    previewAnnotations: PreviewAnnotationPayload[];
    reviewComments: ReviewCommentContext[];
    threadContexts: ThreadContextRecord[];
    selectedPromptEffort: string | null;
    selectedModelOptionsForDispatch: unknown;
    selectedModelSelection: ModelSelection;
    multipleModelSelections: ReadonlyArray<ModelSelection> | null;
    providerAvailable: boolean;
    selectedProvider: ProviderDriverKind;
    selectedModel: string;
    selectedProviderModels: ReadonlyArray<ServerProvider["models"][number]>;
    interactionMode: ProviderInteractionMode;
    interactionModeEnabled: boolean;
  };
  /** Validate the fully composed text immediately before a provider turn starts. */
  validateProviderInput: (providerInput: string) => boolean;
  setMultipleModelSelections: (selections: ReadonlyArray<ModelSelection>) => void;
}

// --------------------------------------------------------------------------
// Props
// --------------------------------------------------------------------------

export interface ChatComposerProps {
  composerDraftTarget: ScopedThreadRef | DraftId;
  environmentId: EnvironmentId;
  canOperateThread: boolean;
  attachmentUploadsCapabilityKnown: boolean;
  supportsAttachmentUploads: boolean;
  supportsQuestionAttachments: boolean;
  maxFileAttachmentBytes: number | null;
  routeKind: "server" | "draft";
  routeThreadRef: ScopedThreadRef;
  draftId: DraftId | null;
  multipleModelSelections: ReadonlyArray<ModelSelection> | null;
  supportsMultipleModels: boolean;
  onMultipleModelSelectionsChange: React.Dispatch<
    React.SetStateAction<ReadonlyArray<ModelSelection> | null>
  >;

  // Thread context
  activeThreadId: ThreadId | null;
  activeThreadEnvironmentId: EnvironmentId | undefined;
  threadStarted: boolean;
  /** The routed server thread's shell can be present before its detail loads. */
  hasThreadShell: boolean;
  threadShellStarted: boolean;
  threadTitle: string | undefined;
  /** The empty composer's hint when nothing else needs saying, such as "Message Pip". */
  idlePlaceholder?: string | undefined;
  threadSubagentsEnabled: boolean | undefined;
  runtimeProviderInstanceId: ProviderInstanceId | undefined;
  runtimeActiveRunId: RunId | null;
  hasEarlierPrompts: boolean;
  hasTimelineEntries: boolean;
  /** Includes optimistic sends for ArrowUp prompt recall. */
  readPromptHistoryMessages: () => ReadonlyArray<ComposerPromptHistoryMessage>;
  isServerThread: boolean;
  accountTipThread?: AccountTipThread | undefined;
  isLocalDraftThread: boolean;
  forceExpandedOnMobile: boolean;
  projectSelectionRequired: boolean;

  // Session phase
  phase: SessionPhase;
  followUpRunning: boolean;
  /** Stop is offered: a run is preparing, starting, or running. */
  canInterrupt: boolean;
  waitingForConnection?: boolean | undefined;
  canSteer: boolean;
  isConnecting: boolean;
  isSendBusy: boolean;
  canResume: boolean;
  isRevertingCheckpoint?: boolean;
  sendDisabledReason: string | null;
  isPreparingWorktree: boolean;
  isCompacting: boolean;
  pendingAccountMoveNotice?: ReactNode;
  bannerItems: readonly ComposerBannerStackEntry[];
  /** Picking /usage-limits from the menu is the action itself; the draft keeps nothing of it. */
  onUsageLimitsCommand?: (() => void) | undefined;
  /** Opens Wrapped; the menu offers /wrapped to the owner in December and January. */
  onOpenWrapped?: (() => void) | undefined;
  /** Runs /fork against the latest forkable reply; absent when /fork is unavailable. */
  onForkLatest?: ForkLatest | undefined;
  environmentUnavailable: {
    readonly label: string;
    readonly connection: EnvironmentConnectionPresentation;
  } | null;

  // Pending approvals / inputs
  pendingRequestsHydrated: boolean;
  activePendingApproval: PendingApproval | null;
  pendingApprovals: PendingApproval[];
  pendingUserInputs: PendingUserInput[];
  activePendingProgress: {
    questionIndex: number;
    isLastQuestion: boolean;
    canAdvance: boolean;
    customAnswer: string;
    activeQuestion: {
      id: string;
      initialAnswer?: string | undefined;
      multiSelect?: boolean | undefined;
      allowCustomAnswer?: boolean | undefined;
    } | null;
  } | null;
  activePendingResolvedAnswers: Record<string, unknown> | null;
  activePendingIsResponding: boolean;
  activePendingDraftAnswers: Record<string, PendingUserInputDraftAnswer>;
  activePendingQuestionIndex: number;
  respondingRequestIds: RuntimeRequestId[];

  // Plan
  showPlanFollowUpPrompt: boolean;
  activeProposedPlan: LatestProposedPlanState | null;
  activeTasksProgress: ComposerTasksProgress | null;
  activeTaskSteps: readonly ComposerTaskStep[] | null;
  threadSyncPhase: ThreadSyncPhase | null;
  threadSyncFailed: boolean;

  // Mode
  runtimeMode: RuntimeMode;
  defaultRuntimeMode?: RuntimeMode | undefined;
  interactionMode: ProviderInteractionMode;

  // Provider / model
  lockedProvider: ProviderDriverKind | null;
  providerStatuses: ServerProvider[];
  /** False until the environment's server config has arrived at least once. */
  providerCatalogKnown: boolean;
  activeProjectDefaultModelSelection: ModelSelection | null | undefined;
  activeThreadModelSelection: ModelSelection | null | undefined;
  reportedModelSelection?: ModelSelection | null;
  /** Whether Auto can be picked here, and whether an unsent chat is on it; its model is then a fallback. */
  autoModelOffered: boolean;
  autoModelSelected: boolean;
  /** The chat already runs, so picking Auto opens a new one. */
  autoModelOpensChat: boolean;
  /** The accounts this chat has a conversation on, the latest first (`chatAccounts`). */
  usedInstanceIds?: ReadonlyArray<string> | undefined;
  onSelectAutoModel: () => void;
  /** How Auto started this running chat, when it did. */
  autoStart?: ThreadAutoModel | undefined;
  /** Only the first prompt is in: the model still wears Auto's tag. */
  autoTag?: boolean | undefined;
  /** The model menu was opened on Auto's offer of a stronger model. */
  onAutoOfferSeen: () => void;
  /** The active project, so the picker can fold in its provider instance overrides. */
  activeProjectId: ProjectId | null;

  // Context window
  activeContextWindow: ContextWindowSnapshot | null;
  compactThreadUnavailable: boolean;
  compactDisabled: boolean;
  compactDisabledReason: string | null;

  // Misc
  resolvedTheme: "light" | "dark";
  settings: UnifiedSettings;
  keybindings: ResolvedKeybindingsConfig;
  terminalOpen: boolean;
  gitCwd: string | null;
  pullRequestProjectId: ProjectId | null;
  pullRequestRepository: string | null;
  /** The thread's linked pull requests, offered in `#` suggestions from any repository. */
  threadPullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined;
  restingControlsHost: HTMLDivElement | null;
  restingControlsHaveLeadingContext: boolean;
  onRestingControlsVisibilityChange: (visible: boolean) => void;
  getTimelineScrollableNode: () => HTMLElement | null;
  isTimelineAtLogicalEnd: () => boolean;
  /** Whether the timeline has more content than fits above the composer. */
  timelineOverflows: boolean;
  onComposerOverlayHeightChange: (height: number) => void;
  /**
   * Whether the desktop resting layout is active. Reported from a layout
   * effect, so it is current before the chat view measures the overlay.
   */
  onRestingChange: (resting: boolean) => void;

  // Refs the parent needs kept in sync
  promptRef: React.RefObject<string>;
  composerImagesRef: React.RefObject<ComposerImageAttachment[]>;
  composerFilesRef: React.RefObject<ComposerFileAttachment[]>;
  composerTerminalContextsRef: React.RefObject<TerminalContextDraft[]>;
  composerRef: React.RefObject<ChatComposerHandle | null>;
  activeComposerRef?: React.RefObject<ChatComposerHandle | null> | null;
  onPageScrollKeyDown: (key: "PageUp" | "PageDown") => void;
  onPageScrollKeyUp: (key: string) => void;
  onPageScrollRelease: () => void;

  // Queued runs strip rendered above the composer (v2 queue/steer).
  queuedRunsControl?: ReactNode;
  /** The lead's team board pill; it shares the row after the banners, live progress included. */
  teamBoardPill?: ReactNode;
  // Queued-message edit mode: attachments already stored on the message being
  // edited. Rendered in the attachment strip with a remove control; removal is
  // client state in ChatView until the edit is saved.
  editingQueuedAttachments: ReadonlyArray<{
    readonly attachment: ContractChatAttachment;
    readonly url: string | null;
  }> | null;
  /** What the queued message's own chips stand for; the edit draft holds only what was added. */
  editingQueuedContextRecords: ComposerDraftContextRecords;
  onRemoveEditingQueuedAttachment: (attachmentId: string) => void;

  // Callbacks
  onCompactContext: () => void;
  onSend: (
    e?: { preventDefault: () => void },
    dispatchMode?: ComposerDispatchMode,
    submissionIntent?: ComposerSubmissionIntent,
  ) => void;
  onScheduleMessage: (runAt: string, commandId: CommandId) => Promise<void>;
  onRepeatMessage: (timeOfDay: string) => void;
  onManageScheduledMessages: () => void;
  canScheduleMessage: boolean;
  scheduleUnavailableReason: string | null;
  onResume: () => void;
  onInterrupt: () => void | Promise<boolean>;
  onStopReply?: (() => void) | undefined;
  stopHelperSummary?: string | null | undefined;
  onImplementPlanInNewThread: () => void;
  onRespondToApproval: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  onSelectActivePendingUserInputOption: (questionId: string, optionValue: string) => void;
  onAdvanceActivePendingUserInput: () => void;
  onDismissActivePendingUserInput: (requestId: RuntimeRequestId) => void;
  onPreviousActivePendingUserInputQuestion: () => void;
  onChangeActivePendingUserInputCustomAnswer: (
    questionId: string,
    value: string,
    nextCursor: number,
    expandedCursor: number,
    cursorAdjacentToMention: boolean,
  ) => void;

  onProviderModelSelect: (
    instanceId: ProviderInstanceId,
    model: string,
    options?: {
      focusComposer?: boolean;
      modelPick?: ModelPickerChoice;
      /** The model's options, replacing the ones it remembers. */
      options?: ReadonlyArray<ProviderOptionSelection>;
      /** False keeps the pick to this chat instead of making it the model new chats start on. */
      remember?: boolean;
      /** The pick named the account (Runs in, a tip), so a new chat stays on it. */
      accountPick?: boolean;
    },
  ) => void;
  onOpenProviderSetup: (instanceId: ProviderInstanceId) => void;
  getModelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
  toggleInteractionMode: () => void;
  handleRuntimeModeChange: (mode: RuntimeMode) => void;
  handleInteractionModeChange: (mode: ProviderInteractionMode) => void;

  focusComposer: () => void;
  scheduleComposerFocus: () => void;
  setThreadError: (threadId: ThreadId | null, error: string | null) => void;
  onExpandImage: (preview: ExpandedImagePreview) => void;
  onFileOpen: (attachment: ChatFileAttachment) => void;
}

async function runAsyncFinally<T>(work: () => Promise<T>, onFinally: () => void): Promise<T> {
  try {
    return await work();
  } finally {
    onFinally();
  }
}

async function fetchAttachmentBlob(
  fetcher: (url: string, init: RequestInit) => Promise<Response>,
  url: string,
): Promise<Blob | null> {
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) return null;
    return await response.blob();
  } catch {
    return null;
  }
}

// --------------------------------------------------------------------------
// Component
// --------------------------------------------------------------------------

/** Says that something dropped or pasted did not go in: a question, an approval or a reconnect. */
function showComposerBusyToast() {
  toastManager.add({
    type: "error",
    title: "Could not add to chat",
    description: "The composer is busy; try again once it is ready.",
  });
}

/** A starter chat can exist before the server knows which agents are ready. */
function firstMessageSetupReason(provider: ServerProvider | undefined) {
  if (provider === undefined || (provider.status !== "error" && provider.status !== "warning"))
    return null;
  if (provider.driver !== "codex" && provider.driver !== "claudeAgent") return null;
  const name = provider.driver === "codex" ? "Codex" : "Claude Code";
  if (
    !provider.installed &&
    (provider.status === "error" || provider.auth.status === "unauthenticated")
  )
    return `Choose another model or set up ${name} in Settings › Providers.`;
  if (provider.auth.status === "unauthenticated")
    return `Sign in to ${name} or choose another model.`;
  return null;
}

export const ChatComposer = memo(function ChatComposer(props: ChatComposerProps) {
  const splitPane = useSplitChatPane();
  const [uiMode] = useUiMode();
  const discord = uiMode === "discord";
  const {
    composerDraftTarget,
    environmentId,
    canOperateThread,
    attachmentUploadsCapabilityKnown,
    supportsAttachmentUploads,
    supportsQuestionAttachments,
    maxFileAttachmentBytes,
    routeKind,
    routeThreadRef,
    draftId,
    multipleModelSelections,
    supportsMultipleModels,
    onMultipleModelSelectionsChange: setMultipleModelSelections,
    activeThreadId,
    activeThreadEnvironmentId,
    threadStarted,
    hasThreadShell,
    threadShellStarted,
    threadTitle,
    idlePlaceholder,
    threadSubagentsEnabled,
    runtimeProviderInstanceId,
    runtimeActiveRunId,
    hasEarlierPrompts,
    hasTimelineEntries,
    readPromptHistoryMessages,
    isServerThread: _isServerThread,
    isLocalDraftThread: _isLocalDraftThread,
    forceExpandedOnMobile,
    projectSelectionRequired,
    phase,
    followUpRunning,
    canInterrupt,
    waitingForConnection,
    canSteer,
    isConnecting,
    isSendBusy,
    canResume,
    isRevertingCheckpoint = false,
    sendDisabledReason: externalSendDisabledReason,
    isPreparingWorktree,
    isCompacting,
    environmentUnavailable,
    pendingRequestsHydrated,
    activePendingApproval: incomingPendingApproval,
    pendingApprovals,
    pendingUserInputs: incomingPendingUserInputs,
    activePendingProgress: incomingPendingProgress,
    activePendingResolvedAnswers,
    activePendingIsResponding: incomingPendingIsResponding,
    activePendingDraftAnswers,
    activePendingQuestionIndex,
    respondingRequestIds,
    showPlanFollowUpPrompt,
    activeProposedPlan,
    runtimeMode,
    defaultRuntimeMode,
    interactionMode: requestedInteractionMode,
    lockedProvider,
    providerStatuses,
    providerCatalogKnown,
    activeProjectDefaultModelSelection,
    activeThreadModelSelection,
    reportedModelSelection,
    autoModelOffered,
    autoModelOpensChat,
    usedInstanceIds,
    autoModelSelected,
    onSelectAutoModel,
    autoStart,
    autoTag,
    onAutoOfferSeen,
    activeProjectId,
    activeContextWindow,
    compactThreadUnavailable,
    compactDisabled,
    compactDisabledReason,
    resolvedTheme,
    settings,
    keybindings,
    terminalOpen,
    gitCwd,
    pullRequestProjectId,
    pullRequestRepository,
    threadPullRequests,
    restingControlsHost,
    restingControlsHaveLeadingContext,
    onRestingControlsVisibilityChange,
    getTimelineScrollableNode,
    isTimelineAtLogicalEnd,
    timelineOverflows,
    onComposerOverlayHeightChange,
    onRestingChange,
    promptRef,
    composerRef,
    composerImagesRef,
    composerFilesRef,
    composerTerminalContextsRef,
    onPageScrollKeyDown,
    onPageScrollKeyUp,
    onPageScrollRelease,
    onCompactContext,
    onSend,
    onScheduleMessage,
    onRepeatMessage,
    onManageScheduledMessages,
    canScheduleMessage,
    scheduleUnavailableReason,
    onResume,
    onInterrupt,
    onStopReply,
    stopHelperSummary,
    onImplementPlanInNewThread,
    onRespondToApproval,
    onSelectActivePendingUserInputOption,
    onAdvanceActivePendingUserInput,
    onDismissActivePendingUserInput,
    onPreviousActivePendingUserInputQuestion,
    onChangeActivePendingUserInputCustomAnswer,
    onProviderModelSelect: onProviderModelSelectProp,
    onOpenProviderSetup,
    getModelDisabledReason,
    toggleInteractionMode,
    handleRuntimeModeChange,
    handleInteractionModeChange,
    focusComposer,
    scheduleComposerFocus,
    setThreadError,
    onExpandImage: onExpandImageProp,
    onFileOpen,
    editingQueuedAttachments,
    editingQueuedContextRecords,
    onRemoveEditingQueuedAttachment,
  } = props;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const composerDraftTargetKey = composerTargetKey(composerDraftTarget);
  const onProviderModelSelect: ChatComposerProps["onProviderModelSelect"] = (...args) => {
    if (!threadStarted && !threadShellStarted) {
      updateAutoModelDraft(composerDraftTarget, autoModelAfterManualPick);
    }
    onProviderModelSelectProp(...args);
  };
  const {
    heldRequestIds,
    onDraftChange: onTypingGuardDraftChange,
    onFocus: onTypingGuardFocus,
    onBlur: onTypingGuardBlur,
    onSend: onTypingGuardSend,
  } = useComposerTypingGuard(composerDraftTargetKey, [
    ...pendingApprovals.map((request) => request.requestId),
  ]);
  // Hold composer takeover while the user finishes their thread draft.
  const activePendingApproval =
    incomingPendingApproval && !heldRequestIds.has(incomingPendingApproval.requestId)
      ? incomingPendingApproval
      : null;
  const pendingUserInputs = incomingPendingUserInputs;
  const activePendingProgress = incomingPendingProgress;
  const activePendingIsResponding = incomingPendingIsResponding;
  const isLiteralPendingAnswer =
    activePendingProgress?.activeQuestion?.initialAnswer !== undefined &&
    activePendingDraftAnswers[activePendingProgress.activeQuestion.id]?.keepComposerEditor !== true;
  // Opening a chat resyncs it, often for a few hundred ms while its messages
  // already show. Show the sync row, and hide the tasks row for it, only when
  // the sync lasts past THREAD_SYNC_SHOW_DELAY_MS. Logic that depends on the
  // real phase keeps reading `props.threadSyncPhase`.
  const shownSyncPhase = useDelayedStatus(
    composerDraftTargetKey,
    props.threadSyncPhase,
    THREAD_SYNC_SHOW_DELAY_MS,
  );
  const activeTasksProgress = shownSyncPhase === null ? props.activeTasksProgress : null;
  const activeTaskSteps = shownSyncPhase === null ? props.activeTaskSteps : null;
  const isEditingQueuedMessage = editingQueuedAttachments !== null;
  // ------------------------------------------------------------------
  // Store subscriptions (prompt / images / terminal contexts)
  // ------------------------------------------------------------------
  const composerDraft = useComposerThreadDraft(composerDraftTarget);
  // Live target key, for async flows that must notice a thread switch that
  // happened while they awaited.
  const composerDraftTargetKeyRef = useCommittedRef(composerDraftTargetKey);
  const questionAttachmentTarget =
    pendingUserInputs[0] && activePendingProgress?.activeQuestion
      ? questionAttachmentDraftId(
          environmentId,
          activeThreadId!,
          pendingUserInputs[0].requestId,
          activePendingProgress.activeQuestion.id,
        )
      : null;
  const attachmentDraftTarget = questionAttachmentTarget ?? composerDraftTarget;
  const onExpandImage = useCallback(
    (preview: ExpandedImagePreview) => {
      onExpandImageProp({
        ...preview,
        images: preview.images.map((item) => ({ ...item, draftTarget: attachmentDraftTarget })),
      });
    },
    [attachmentDraftTarget, onExpandImageProp],
  );
  const attachmentDraft = useComposerThreadDraft(attachmentDraftTarget);
  const attachmentTargetKey = composerTargetKey(attachmentDraftTarget);
  // An import that finishes after a draft change must compare against the draft open *now*, not
  // the one captured in the closure that started it.
  const preparingImages = usePreparingComposerImages(attachmentTargetKey);
  const attachmentTargetKeyRef = useCommittedRef(attachmentTargetKey);
  const questionPreparations = useQuestionAttachmentPreparation((state) => state.counts);
  const prompt = composerDraft.prompt;
  const composerImages = attachmentDraft.images;
  const composerFiles = attachmentDraft.files;
  // A question answer has no chips: its files live in the question draft and show in the
  // strip. Only the thread prompt's references decide which files leave the strip.
  const inlineFileIdSet = useMemo(() => {
    if (questionAttachmentTarget || composerFiles.length === 0) return new Set<string>();
    const contextIds = new Set(collectInlineContextIds(prompt));
    return new Set(
      composerFiles
        .filter((file) => contextIds.has(toKindScopedComposerContextId("file", file.id)))
        .map((file) => file.id),
    );
  }, [composerFiles, prompt, questionAttachmentTarget]);
  const composerVideos = composerFiles.filter((file) =>
    isPreviewableComposerVideo(file, environmentId),
  );
  const composerOtherFiles = composerOtherFilesForPresentation(
    composerFiles,
    environmentId,
    inlineFileIdSet,
  );
  const composerTerminalContexts = composerDraft.terminalContexts;
  const composerPreviewAnnotations = composerDraft.previewAnnotations;
  const composerReviewComments = composerDraft.reviewComments;
  const composerThreadContexts = attachmentDraft.threadContexts;
  const pendingSnapShotAnimations = useSyncExternalStore(
    subscribeToPendingSnapShotAnimations,
    getPendingSnapShotAnimations,
    getPendingSnapShotAnimations,
  );
  const pendingSnapShotIds = useMemo(
    () => pendingSnapShotAnimationIdsForTarget(pendingSnapShotAnimations, composerDraftTarget),
    [composerDraftTarget, pendingSnapShotAnimations],
  );
  const pendingSnapShotIdSet = useMemo(() => new Set(pendingSnapShotIds), [pendingSnapShotIds]);
  const uncommittedSnapShotIds = pendingSnapShotIds.filter(
    (id) => !composerImages.some((image) => image.id === id),
  );
  const standaloneComposerImages = useMemo(() => {
    const previewAnnotationIds = new Set(
      composerPreviewAnnotations.map((annotation) => annotation.id),
    );
    return composerImages.filter((image) => !previewAnnotationIds.has(image.id));
  }, [composerImages, composerPreviewAnnotations]);
  const nonPersistedComposerImageIds = attachmentDraft.nonPersistedImageIds;
  const uploadsByImageId = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const openPrLink = useOpenPrLink(routeThreadRef);
  const [previewFileId, setPreviewFileId] = useState<string | null>(null);
  const queuedAttachments = useMemo(
    () => queuedEditAttachments(editingQueuedContextRecords),
    [editingQueuedContextRecords],
  );
  const previewFile = [...composerFiles, ...queuedAttachments.files].find(
    (file) => file.id === previewFileId,
  );
  const composerContextActions = useMemo(
    () => ({
      environmentId,
      cwd: gitCwd ?? undefined,
      expandImage: (imageId: string) => {
        const preview = buildExpandedImagePreview(
          [...queuedAttachments.images, ...composerImages],
          imageId,
        );
        if (preview) onExpandImage(preview);
      },
      openFile: setPreviewFileId,
      openMention: (path: string) => useRightPanelStore.getState().openFile(routeThreadRef, path),
      expandVideo: (fileId: string) => {
        const file = [...composerFiles, ...queuedAttachments.files].find(
          (candidate) => candidate.id === fileId,
        );
        if (!file || !isVideoAttachment(file)) return;
        const localPreview = buildExpandedImagePreview([file], file.id);
        if (localPreview) {
          onExpandImage(localPreview);
          return;
        }
        if (file.uploadedAttachmentId === undefined || file.uploadEnvironmentId !== environmentId) {
          return;
        }
        const persistedPreview = buildAttachmentVideoPreview(environmentId, {
          type: "file",
          id: file.uploadedAttachmentId,
          name: file.name,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
        });
        if (persistedPreview) onExpandImage(persistedPreview);
      },
      openPullRequest: (event: React.MouseEvent<HTMLElement>, url: string) => {
        openPrLink(event, url);
      },
    }),
    [
      composerFiles,
      composerImages,
      gitCwd,
      environmentId,
      onExpandImage,
      openPrLink,
      queuedAttachments,
      routeThreadRef,
      setPreviewFileId,
    ],
  );
  const composerContextRecords = useMemo(
    () =>
      composerContextRecordsFromDraft({
        queuedRecords: editingQueuedContextRecords,
        terminalContexts: composerTerminalContexts,
        reviewComments: composerReviewComments,
        previewAnnotations: composerPreviewAnnotations,
        threadContexts: composerThreadContexts,
        images: composerImages,
        files: composerFiles,
        uploadsByImageId,
      }),
    [
      composerFiles,
      composerImages,
      composerPreviewAnnotations,
      composerReviewComments,
      composerTerminalContexts,
      composerThreadContexts,
      editingQueuedContextRecords,
      uploadsByImageId,
    ],
  );
  const needsReattachFileCount = composerFiles.filter(composerFileNeedsReattach).length;
  const fileStagingLimit = fileAttachmentStagingLimit({
    attachmentUploadsCapabilityKnown,
    supportsAttachmentUploads,
    maxFileAttachmentBytes,
  });
  const fileCapabilityBlockReason = fileAttachmentCapabilityBlockReason({
    files: composerFiles,
    attachmentUploadsCapabilityKnown,
    supportsAttachmentUploads,
    maxFileAttachmentBytes,
  });
  const attachmentBlockReason =
    (questionAttachmentTarget &&
    !supportsQuestionAttachments &&
    (composerImages.length > 0 || composerFiles.length > 0)
      ? "Update this server to send files with question answers"
      : null) ??
    fileCapabilityBlockReason ??
    (supportsAttachmentUploads
      ? needsReattachFileCount > 0
        ? needsReattachFileCount === 1
          ? "Attach the interrupted file again or remove it"
          : "Attach the interrupted files again or remove them"
        : composerSendUploadBlockReason({
            requiresUploadedAttachments:
              questionAttachmentTarget !== null ||
              isEditingQueuedMessage ||
              pendingApprovals.some((approval) => !heldRequestIds.has(approval.requestId)),
            imageIds: [...composerImages, ...composerFiles].map((attachment) => attachment.id),
            uploadsByImageId,
            environmentId,
          })
      : null);
  // Store actions are stable across draft writes.
  const {
    setPrompt: setComposerDraftPrompt,
    addImages: addComposerDraftImages,
    removeImage: removeComposerDraftImage,
    removeAttachments: removeComposerDraftAttachments,
    addFiles: addComposerDraftFiles,
    removeFile: removeComposerDraftFile,
    setFileUpload: setComposerDraftFileUpload,
    insertTerminalContext: insertComposerDraftTerminalContext,
    setTerminalContexts: setComposerDraftTerminalContexts,
    removePreviewAnnotation: removeComposerDraftPreviewAnnotation,
    removeReviewComment: removeComposerDraftReviewComment,
    clearPersistedAttachments: clearComposerDraftPersistedAttachments,
    clearTerminalContexts: clearComposerDraftTerminalContexts,
    clearComposerPromptAndImages: clearComposerDraftPromptAndImages,
    syncPersistedAttachments: syncComposerDraftPersistedAttachments,
    getComposerDraft,
    addTerminalContexts: addComposerDraftTerminalContexts,
    addReviewComment: addComposerDraftReviewComment,
    addPreviewAnnotation: addComposerDraftPreviewAnnotation,
    addThreadContexts: addComposerDraftThreadContexts,
    setThreadContexts: setComposerDraftThreadContexts,
    setContextInsertionHandler,
  } = readComposerDraftStore();
  // A new chat follows the account with room; an account the user picked by name is theirs.
  const accountPinned = composerDraft.modelAccountPinned === true;

  useEffect(() => {
    if (!attachmentUploadsCapabilityKnown) {
      return;
    }
    if (!supportsAttachmentUploads) {
      // The capability can flap on reconnect or version skew. Deleting a
      // persisted hydrated upload here would make the next send fail
      // verification while the file still sits in the draft.
      for (const attachment of attachmentsToReleaseOnUploadCapabilityLoss([
        ...composerImages,
        ...composerFiles,
      ])) {
        releaseAttachmentUpload(attachment.id);
      }
      return;
    }
    if (!canOperateThread) return;
    const invalidFiles =
      maxFileAttachmentBytes === null
        ? composerFiles
        : composerFiles.filter((file) => file.sizeBytes > maxFileAttachmentBytes);
    for (const attachment of attachmentsToReleaseOnUploadCapabilityLoss(invalidFiles)) {
      releaseAttachmentUpload(attachment.id);
    }
    const uploadableFiles =
      maxFileAttachmentBytes === null
        ? []
        : composerFiles.filter((file) => file.sizeBytes <= maxFileAttachmentBytes);
    const uploadableAttachments = [...composerImages, ...uploadableFiles];
    for (const attachment of uploadableAttachments) {
      // A needs-reattach file has no bytes to upload and no upload to verify.
      if (attachment.type === "file" && composerFileNeedsReattach(attachment)) {
        continue;
      }
      startAttachmentUpload({
        environmentId,
        image: attachment,
        draftTarget: attachmentDraftTarget,
      });
    }
  }, [
    attachmentUploadsCapabilityKnown,
    attachmentDraftTarget,
    canOperateThread,
    composerFiles,
    composerImages,
    environmentId,
    maxFileAttachmentBytes,
    supportsAttachmentUploads,
  ]);

  useEffect(() => {
    for (const file of composerFiles) {
      if (
        !attachmentUploadsCapabilityKnown ||
        !supportsAttachmentUploads ||
        maxFileAttachmentBytes === null ||
        file.sizeBytes > maxFileAttachmentBytes
      ) {
        continue;
      }
      const upload = uploadsByImageId[file.id];
      if (upload?.status === "ready" && upload.environmentId === environmentId) {
        setComposerDraftFileUpload(
          attachmentDraftTarget,
          file.id,
          environmentId,
          upload.attachmentId,
        );
      }
    }
  }, [
    attachmentUploadsCapabilityKnown,
    attachmentDraftTarget,
    composerFiles,
    environmentId,
    maxFileAttachmentBytes,
    setComposerDraftFileUpload,
    supportsAttachmentUploads,
    uploadsByImageId,
  ]);

  // ------------------------------------------------------------------
  // Model state
  // ------------------------------------------------------------------
  // Instance-aware projection of the wire provider list. One entry per
  // configured instance (default built-in + any custom `providerInstances.*`),
  // sorted default-first per driver kind for a stable picker order.
  const providerInstanceEntries = useMemo<ReadonlyArray<ProviderInstanceEntry>>(
    () =>
      sortProviderInstanceEntries(
        applyProviderInstanceSettings(
          deriveProviderInstanceEntries(providerStatuses),
          settings,
          activeProjectId,
        ),
      ),
    [providerStatuses, settings, activeProjectId],
  );
  // An existing chat follows its server selection, never a pick left in the local draft, the
  // same rule ChatView applies; otherwise the picker shows a stale model after a switch.
  const selectedProviderByThreadId = _isServerThread
    ? (activeThreadModelSelection?.instanceId ?? null)
    : (composerDraft.activeProvider ?? null);
  const {
    selectedProviderEntry,
    requestedDriverKind,
    lockedContinuationGroupKey,
    unavailableProviderInstanceId,
    canReplaceMissingRoute,
  } = useMemo(
    () =>
      resolveComposerProviderSelection({
        entries: providerInstanceEntries,
        savedInstanceId: _isServerThread ? selectedProviderByThreadId : null,
        // A chat free to switch by handoff (no lock) shows the model it switched to, not
        // the idle session it is leaving.
        candidateInstanceIds: composerProviderCandidates({
          picked: selectedProviderByThreadId,
          runtime: runtimeProviderInstanceId,
          chosen: activeThreadModelSelection?.instanceId,
          projectDefault: activeProjectDefaultModelSelection?.instanceId,
          switchesByHandoff: lockedProvider === null,
          driverOf: (instanceId) =>
            providerInstanceEntries.find((entry) => entry.instanceId === instanceId)?.driverKind,
        }),
        lockedProvider,
        lockedInstanceId: runtimeProviderInstanceId ?? activeThreadModelSelection?.instanceId,
      }),
    [
      activeProjectDefaultModelSelection?.instanceId,
      runtimeProviderInstanceId,
      activeThreadModelSelection?.instanceId,
      _isServerThread,
      selectedProviderByThreadId,
      lockedProvider,
      providerInstanceEntries,
    ],
  );
  const selectedInstanceId =
    selectedProviderEntry?.instanceId ?? NO_PROVIDER_MODEL_SELECTION.instanceId;
  const noProviderAvailable =
    selectedProviderEntry === undefined && multipleModelSelections === null;
  // Before the catalog arrives, every thread resolves to "no provider". Send
  // stays blocked either way; only the chrome waits, keeping the picker with
  // the thread's own selection instead of swapping in the setup button and
  // back once the catalog lands.
  const providerCatalogPending = noProviderAvailable && !providerCatalogKnown;
  const showProviderUnavailable = noProviderAvailable && !providerCatalogPending;
  const missingRoute =
    showProviderUnavailable && canReplaceMissingRoute && unavailableProviderInstanceId
      ? [
          _isServerThread
            ? undefined
            : composerDraft.modelSelectionByProvider[unavailableProviderInstanceId],
          activeThreadModelSelection,
          activeProjectDefaultModelSelection,
        ].find((pick) => pick?.instanceId === unavailableProviderInstanceId)
      : undefined;
  const pickerSelection = providerCatalogPending ? activeThreadModelSelection : missingRoute;
  const unavailableProviderEntry = unavailableProviderInstanceId
    ? providerInstanceEntries.find((entry) => entry.instanceId === unavailableProviderInstanceId)
    : undefined;
  const hasAnyAvailableProvider = providerInstanceEntries.some(
    (entry) => entry.enabled && entry.isAvailable,
  );
  // With no agent picked and none usable, offer the one that is quickest to get going.
  const agentToSetUp =
    noProviderAvailable && unavailableProviderInstanceId === undefined && lockedProvider === null
      ? agentToSetUpInWelcome(providerStatuses)
      : undefined;
  const providerSetupInstanceId = noProviderAvailable
    ? (unavailableProviderEntry?.instanceId ??
      (unavailableProviderInstanceId !== undefined
        ? providerInstanceEntries.find((entry) => entry.driverKind === requestedDriverKind)
            ?.instanceId
        : undefined) ??
      agentToSetUp?.instanceId ??
      (lockedProvider === null || unavailableProviderEntry === undefined
        ? providerInstanceEntries.find((entry) => hasProviderSetup(entry.snapshot))?.instanceId
        : undefined))
    : undefined;
  const providerUnavailablePlaceholder = agentToSetUp
    ? "Set up an agent to send a message"
    : unavailableProviderInstanceId !== undefined && unavailableProviderEntry === undefined
      ? "This chat’s provider was removed. Open provider settings."
      : unavailableProviderEntry !== undefined && hasAnyAvailableProvider
        ? `Turn on ${unavailableProviderEntry.displayName} in Settings to send a message`
        : "Turn on a provider in Settings to send a message";
  const providerUnavailableCompactPlaceholder = agentToSetUp
    ? "Set up an agent to start"
    : unavailableProviderInstanceId !== undefined && unavailableProviderEntry === undefined
      ? "Provider removed"
      : unavailableProviderEntry !== undefined && hasAnyAvailableProvider
        ? `Turn on ${unavailableProviderEntry.displayName} in Settings`
        : "Turn on a provider in Settings";
  const resolvedCompactDisabledReason =
    compactDisabledReason ?? (noProviderAvailable ? "Compacting is unavailable right now" : null);
  // The driver kind follows the instance that will actually run the turn,
  // which can differ from the persisted selection when that selection is
  // disabled.
  const selectedProvider: ProviderDriverKind =
    selectedProviderEntry?.driverKind ?? requestedDriverKind;
  const { modelOptions: composerModelOptions, selectedModel } = useEffectiveComposerModelState({
    isServerThread: _isServerThread,
    threadRef: composerDraftTarget,
    providers: providerStatuses,
    selectedProvider,
    selectedInstanceId,
    threadModelSelection: activeThreadModelSelection,
    projectModelSelection: activeProjectDefaultModelSelection,
    settings,
  });
  const providerSendBlockReason =
    (threadStarted || threadShellStarted
      ? null
      : firstMessageSetupReason(selectedProviderEntry?.snapshot)) ??
    getAntigravitySendBlockReason(selectedProviderEntry?.snapshot, selectedModel);
  const sendDisabledReason =
    externalSendDisabledReason ??
    (multipleModelSelections === null ? null : comparisonSelectionError(multipleModelSelections)) ??
    (activePendingProgress
      ? attachmentBlockReason
      : (attachmentBlockReason ??
        (multipleModelSelections === null ? providerSendBlockReason : null)));
  const isSendDisabled = sendDisabledReason !== null;
  // The chat holds a message sent before the computer said what this window may do.
  const scopesPending = useEnvironmentScopesPending(environmentId);
  const selectedProviderStatus = useMemo(
    () => selectedProviderEntry?.snapshot ?? null,
    [selectedProviderEntry],
  );
  const compactCommandAvailable = providerSupportsManualCompaction(selectedProviderEntry);
  // Memoized so the composer menu memo below can cache between renders.
  const sharedSkills = useSharedSkillsCatalog(environmentId);
  const selectedProviderSkills = useMemo(
    () =>
      selectedProviderStatus
        ? resolveProviderSkillsForCwd(selectedProviderStatus, gitCwd, {
            catalog: sharedSkills,
            agentId: selectedProviderEntry?.acpRegistryAgentId,
          })
        : [],
    [gitCwd, selectedProviderEntry?.acpRegistryAgentId, selectedProviderStatus, sharedSkills],
  );
  const selectedProviderSlashCommands = useMemo(
    () =>
      selectedProviderStatus
        ? resolveProviderSlashCommandsForCwd(selectedProviderStatus, gitCwd)
        : [],
    [gitCwd, selectedProviderStatus],
  );
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const runChatControlsCommand = useAtomCommand(serverEnvironment.chatControlsCommand, {
    reportFailure: false,
  });
  const prepareAutoModel = useAtomCommand(serverEnvironment.prepareAutoModel, {
    reportFailure: false,
    reportDefect: false,
  });
  // Loading the router takes longer than a pick, so it starts when the chat opens on Auto, and
  // again with the first words in case the chat sat long enough for the router to unload.
  const hasPromptText = prompt.trim() !== "";
  useEffect(() => {
    if (autoModelSelected) void prepareAutoModel({ environmentId, input: {} });
  }, [autoModelSelected, environmentId, hasPromptText, prepareAutoModel]);
  const saveApiKeyPermitted = useAtomValue(
    serverEnvironment.saveApiKey.permissionAtom(environmentId),
  );
  const canAddSecret = canOperateThread && saveApiKeyPermitted && !isLiteralPendingAnswer;
  const [addingSecret, setAddingSecret] = useState<{
    readonly targetKey: string;
    readonly prompt: string;
    readonly at: number;
  } | null>(null);
  if (addingSecret !== null && addingSecret.targetKey !== composerDraftTargetKey) {
    setAddingSecret(null);
  }
  const [subagentsOffConfirmOpen, setSubagentsOffConfirmOpen] = useState(false);
  const subagentsOffBySettings = useSubagentsOffInSettings(environmentId);
  const draftSubagentsEnabled = useComposerDraftStore((store) =>
    hasThreadShell ? undefined : store.getDraftThread(composerDraftTarget)?.subagentsEnabled,
  );
  const setSubagentsEnabled = (enabled: boolean) => {
    if (!hasThreadShell) {
      useComposerDraftStore
        .getState()
        .setDraftThreadContext(composerDraftTarget, { subagentsEnabled: enabled });
      return;
    }
    if (activeThreadId !== null && activeThreadEnvironmentId !== undefined) {
      void runChatControlsCommand({
        environmentId: activeThreadEnvironmentId,
        input: { action: "subagents", threadId: activeThreadId, enabled },
      }).then((result) => toastCommandFailure(result, "Could not change subagents for this chat"));
    }
  };
  const onSubagentsChangeStable = useStableCallback((enabled: boolean) => {
    if (subagentsToggleNeedsConfirm(enabled)) {
      setSubagentsOffConfirmOpen(true);
      return;
    }
    setSubagentsEnabled(enabled);
  });
  // The last scan this composer asked for. A request inside the TTL is not
  // repeated, so a client clock ahead of the server's cannot loop rescans.
  const workspaceRefreshKeyRef = useRef<{ key: string; requestedAt: number } | null>(null);
  const [workspaceRefreshRetry, setWorkspaceRefreshRetry] = useState<{
    key: string;
    notBefore: number;
  } | null>(null);
  const workspaceRefreshScopeKey =
    gitCwd && selectedProviderEntry
      ? `${environmentId}:${selectedProviderEntry.instanceId}:${gitCwd}`
      : null;
  const workspaceSlashCommandsPending =
    selectedProviderStatus?.workspaceSnapshots?.some(
      (snapshot) => snapshot.cwd === gitCwd && snapshot.slashCommandsPending === true,
    ) ?? false;
  useEffect(() => {
    if (
      !workspaceSlashCommandsPending ||
      !workspaceRefreshRetry ||
      workspaceRefreshRetry.key !== workspaceRefreshScopeKey
    )
      return;
    const timeout = setTimeout(
      () => {
        setWorkspaceRefreshRetry((current) => (current === workspaceRefreshRetry ? null : current));
      },
      Math.max(0, workspaceRefreshRetry.notBefore - Date.now()),
    );
    return () => clearTimeout(timeout);
  }, [workspaceRefreshRetry, workspaceRefreshScopeKey, workspaceSlashCommandsPending]);
  const hadWorkspaceSnapshotRef = useRef(false);
  useEffect(() => {
    const hasWorkspaceSnapshot = hasCompleteProviderWorkspaceSnapshot(
      selectedProviderStatus,
      gitCwd,
    );
    if (hadWorkspaceSnapshotRef.current && !hasWorkspaceSnapshot) {
      workspaceRefreshKeyRef.current = null;
      setWorkspaceRefreshRetry(null);
    }
    hadWorkspaceSnapshotRef.current = hasWorkspaceSnapshot;
  }, [gitCwd, selectedProviderStatus]);
  useEffect(() => {
    if (!gitCwd || !selectedProviderEntry) return;
    const key = `${environmentId}:${selectedProviderEntry.instanceId}:${gitCwd}`;
    const now = Date.now();
    const lastRequest = workspaceRefreshKeyRef.current;
    if (
      lastRequest?.key === key &&
      now - lastRequest.requestedAt < PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS
    )
      return;
    if (hasCurrentProviderWorkspaceSnapshot(selectedProviderStatus, gitCwd, now)) {
      setWorkspaceRefreshRetry(null);
      return;
    }
    const retry = workspaceRefreshRetry;
    if (retry?.key === key && now < retry.notBefore) return;
    const request = { key, requestedAt: now };
    workspaceRefreshKeyRef.current = request;
    const retryLater = () => {
      if (workspaceRefreshKeyRef.current !== request) return;
      workspaceRefreshKeyRef.current = null;
      setWorkspaceRefreshRetry({
        key,
        notBefore: Date.now() + WORKSPACE_SNAPSHOT_RETRY_COOLDOWN_MS,
      });
    };
    void refreshProviders({
      environmentId,
      input: {
        instanceId: selectedProviderEntry.instanceId,
        cwd: gitCwd,
        // The full reply lists every provider and model, and decoding it held up each new chat.
        workspaceSnapshotOnly: true,
      },
    }).then((result) => {
      const hasWorkspaceSnapshot =
        result._tag === "Success" &&
        hasCompleteProviderWorkspaceSnapshot(
          result.value.providers.find(
            (provider) => provider.instanceId === selectedProviderEntry.instanceId,
          ),
          gitCwd,
        );
      if (!hasWorkspaceSnapshot) retryLater();
    }, retryLater);
  }, [
    environmentId,
    gitCwd,
    prompt,
    refreshProviders,
    selectedProviderEntry,
    workspaceRefreshRetry,
  ]);
  const selectedProviderModels = useMemo<ReadonlyArray<ServerProvider["models"][number]>>(
    () => selectedProviderEntry?.models ?? [],
    [selectedProviderEntry],
  );

  const composerPromptInjectionState = useMemo(
    () => getComposerPromptInjectionState(prompt),
    [prompt],
  );
  const composerProviderState = useMemo(
    () =>
      getComposerProviderState({
        provider: selectedProvider,
        model: selectedModel,
        models: selectedProviderModels,
        promptInjectionState: composerPromptInjectionState,
        modelOptions: composerModelOptions?.[selectedInstanceId],
        planModeEnabled: settings.planModeEnabled,
      }),
    [
      composerModelOptions,
      composerPromptInjectionState,
      selectedInstanceId,
      selectedModel,
      selectedProvider,
      selectedProviderModels,
      settings.planModeEnabled,
    ],
  );

  const selectedCapabilities = getProviderModelCapabilities(
    selectedProviderModels,
    selectedModel,
    selectedProvider,
    settings.planModeEnabled,
  );
  const modelDescriptors = selectedCapabilities.optionDescriptors ?? [];
  const audioLabel = audioInputLabel(composerFiles, selectedCapabilities.audioInput);
  const approvalModes = findAcpApprovalModes(modelDescriptors);
  const hasAcpSpeed = modelDescriptors.some(acpSpeedChoices);
  const supportedRuntimeModes = selectedProviderEntry?.snapshot.supportedRuntimeModes;
  const compatibleRuntimeModeOptions = runtimeModeOptions.flatMap((option) => {
    if (supportedRuntimeModes?.length && !supportedRuntimeModes.includes(option.mode)) return [];
    if (!approvalModes) return [option];
    const native = approvalModes.approvals[option.mode];
    return native ? [{ ...option, description: native.description ?? option.description }] : [];
  });
  const compatibleRuntimeMode = compatibleRuntimeModeOptions.some(
    (option) => option.mode === runtimeMode,
  )
    ? runtimeMode
    : (compatibleRuntimeModeOptions[0]?.mode ?? runtimeMode);

  const selectedPromptEffort = composerProviderState.promptEffort;
  const selectedModelOptionsForDispatch = composerProviderState.modelOptionsForDispatch;
  const resolvedComposerInteractionMode = resolveComposerInteractionMode({
    planModeEnabled: settings.planModeEnabled,
    provider: selectedProviderStatus,
    interactionMode: requestedInteractionMode,
  });
  const planModeUiEnabled = Boolean(resolvedComposerInteractionMode.enabled);
  const interactionMode = resolvedComposerInteractionMode.interactionMode;
  const workflowsBeta = useWorkflowsBeta(environmentId);
  const wrappedOffer = useWrappedOffer();
  const wrappedYear = props.onOpenWrapped === undefined ? null : wrappedOffer;
  const workflowTargetKey = composerDraftTargetKey;
  const { pending: pendingWorkflow, pickerOpen: workflowPickerOpen } =
    useComposerWorkflow(workflowTargetKey);
  const startComposerWorkflow = useStartComposerWorkflow(environmentId);
  const selectedModelSelection = useMemo<ModelSelection>(
    () => createModelSelection(selectedInstanceId, selectedModel, selectedModelOptionsForDispatch),
    [selectedInstanceId, selectedModel, selectedModelOptionsForDispatch],
  );
  // While models are compared the chat runs on those, so the fallback's controls return.
  const composerOnAuto = autoModelSelected && multipleModelSelections === null;
  const selectedModelForPicker = selectedModel;
  // Instance-keyed option list so the picker can show each configured
  // instance (built-in + custom) as a first-class sidebar entry. The
  // options are server-reported models plus that exact instance's
  // configured custom models. A missing OpenCode selection is included as
  // an unavailable row until the catalog reports it again.
  const mentionModelPreferences = useEnvironmentModelPreferences(environmentId);
  const modelOptionsByInstance = useMemo<
    ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>
  >(() => {
    const out = new Map<ProviderInstanceId, ReadonlyArray<AppModelOption>>();
    for (const entry of providerInstanceEntries) {
      out.set(
        entry.instanceId,
        getAppModelOptionsForInstance(
          settings,
          entry,
          entry.instanceId === selectedInstanceId ? selectedModelForPicker : null,
          { keepHiddenSelection: _isServerThread },
        ),
      );
    }
    return out;
  }, [
    _isServerThread,
    providerInstanceEntries,
    selectedInstanceId,
    selectedModelForPicker,
    settings,
  ]);
  const selectedModelForPickerWithCustomFallback = useMemo(() => {
    const currentOptions = modelOptionsByInstance.get(selectedInstanceId) ?? [];
    return currentOptions.some((option) => option.slug === selectedModelForPicker)
      ? selectedModelForPicker
      : (normalizeModelSlug(selectedModelForPicker, selectedProvider) ?? selectedModelForPicker);
  }, [modelOptionsByInstance, selectedInstanceId, selectedModelForPicker, selectedProvider]);

  // ------------------------------------------------------------------
  // Context window
  // ------------------------------------------------------------------

  const activeThreadModelDisplayName = useMemo(
    () => resolveContextWindowModelDisplayName(activeThreadModelSelection, modelOptionsByInstance),
    [activeThreadModelSelection, modelOptionsByInstance],
  );
  const reserveContextWindowMeter = shouldReserveContextWindowMeter({
    meterEnabled: settings.contextWindowMeterEnabled,
    detailLoading: props.threadSyncPhase === "loading",
    threadStarted: threadShellStarted,
    providerReportsContextWindow: selectedProviderStatus
      ? selectedProviderStatus.reportsContextWindow === true
      : null,
  });

  // ------------------------------------------------------------------
  // Composer-local state
  // ------------------------------------------------------------------
  const initialCursor = () => {
    const value = isLiteralPendingAnswer ? (activePendingProgress?.customAnswer ?? prompt) : prompt;
    return collapseExpandedComposerCursor(value, value.length, isLiteralPendingAnswer);
  };
  const [composerCursor, setComposerCursor] = useState(initialCursor);
  const [cursorForQueuedEdit, setCursorForQueuedEdit] = useState(isEditingQueuedMessage);
  if (cursorForQueuedEdit !== isEditingQueuedMessage) {
    // Start the new editor with its own default so it can resume its saved selection.
    setCursorForQueuedEdit(isEditingQueuedMessage);
    setComposerCursor(initialCursor());
  }
  const {
    trigger: composerTrigger,
    setTrigger: setComposerTrigger,
    resolveTrigger: resolveComposerTrigger,
    dismissTrigger: dismissComposerTrigger,
    resetTrigger: resetComposerTrigger,
  } = useComposerTriggerState(() =>
    isLiteralPendingAnswer ? null : detectComposerTrigger(prompt, prompt.length),
  );
  const modelPlanQuery = composerTrigger?.kind === "path" && composerTrigger.query.includes(" ");
  // Workflows load only while an `@` query is typed, so idle composers stay off the stream.
  const workflowMentionQuery =
    workflowsBeta && !modelPlanQuery && composerTrigger?.kind === "path"
      ? composerTrigger.query.trim()
      : "";
  const mentionWorkflows = useWorkflowsState(workflowMentionQuery ? environmentId : null).state
    .workflows;
  const [composerHighlightedItemId, setComposerHighlightedItemId] = useState<string | null>(null);
  const composerSuggestionId = useId();
  const requestTextId = useId();
  const composerSuggestionListId = `${composerSuggestionId}-${encodeURIComponent(draftId ?? activeThreadId ?? "new")}-suggestions`;
  // Active ArrowUp recall. Cleared on edit and on thread switch.
  const promptHistoryPositionRef = useRef<ComposerPromptHistoryPosition | null>(null);
  const [composerHighlightedSearchKey, setComposerHighlightedSearchKey] = useState<string | null>(
    null,
  );
  const [isDragOverComposer, setIsDragOverComposer] = useState(false);
  const [isComposerFooterCompact, setIsComposerFooterCompact] = useState(false);
  const [isComposerPrimaryActionsCompact, setIsComposerPrimaryActionsCompact] = useState(false);
  const [isComposerModelPickerOpen, setIsComposerModelPickerOpen] = useState(false);
  const [recentComposerCommands, setRecentComposerCommands] = useState(readRecentComposerCommands);
  const [recentComposerPaths, setRecentComposerPaths] = useState(readRecentComposerPaths);
  const autoMenu = useMemo(
    () =>
      autoModelMenu({
        autoModel: autoStart,
        model: selectedModelForPickerWithCustomFallback,
        providers: providerStatuses,
      }),
    [autoStart, providerStatuses, selectedModelForPickerWithCustomFallback],
  );
  // The open menu keeps the offer it opened with; closing it leaves nothing pointing there.
  const autoOfferOpen =
    isComposerModelPickerOpen && multipleModelSelections === null && autoMenu?.grown === true;
  useEffect(() => {
    if (autoOfferOpen) onAutoOfferSeen();
  }, [autoOfferOpen, onAutoOfferSeen]);
  const [autoModelAnchor, setAutoModelAnchor] = useState<HTMLButtonElement | null>(null);
  const planTipProviders = useMemo(
    () =>
      providerInstanceEntries.map((entry) => ({
        ...entry.snapshot,
        enabled: entry.enabled,
        displayName: entry.displayName,
      })),
    [providerInstanceEntries],
  );
  const isMobileViewport = useMediaQuery("max-sm");
  const isSoftwareKeyboardOpen = useSoftwareKeyboardOpen();
  const {
    isComposerFocused,
    setIsComposerFocused,
    isComposerScrollCollapsed,
    setIsComposerScrollCollapsed,
    restoreAfterTimelineReachedEnd,
  } = useComposerFocusState();
  const [composerSubmissionError, setComposerSubmissionError] = useState<string | null>(null);
  const [providerInputSubmissionError, setProviderInputSubmissionError] = useState<string | null>(
    null,
  );
  const [composerMenuAnchor, setComposerMenuAnchor] = useState<HTMLDivElement | null>(null);
  const canTrackComposerScrollGesture =
    routeKind === "server" && activeThreadId !== null && !isMobileViewport;
  // A desktop composer that never collapses has no need to measure every keystroke.
  const collapseOnScroll = canTrackComposerScrollGesture && settings.composerCollapseOnScroll;
  const hasWrappedPrompt = useComposerMultilinePrompt(
    isMobileViewport || collapseOnScroll ? composerMenuAnchor : null,
  );
  const hasMultilinePrompt = prompt.includes("\n") || hasWrappedPrompt;
  const [isStashMenuOpen, setIsStashMenuOpen] = useState(false);
  const [isTasksDrawerOpen, setIsTasksDrawerOpen] = useState(false);
  const [stashPulse, setStashPulse] = useState<{ key: number; active: boolean }>({
    key: 0,
    active: false,
  });
  const isComposerCollapsedMobile =
    isMobileViewport &&
    pendingApprovals.length === 0 &&
    !forceExpandedOnMobile &&
    !isComposerFocused &&
    !hasMultilinePrompt &&
    preparingImages.length === 0;

  // ------------------------------------------------------------------
  // Refs
  // ------------------------------------------------------------------
  const composerEditorRef = useRef<ComposerPromptEditorHandle>(null);
  const pasteAsTextShortcutUntilRef = useRef(0);
  const pastedTextFileNamesRef = useRef<{ targetKey: string; names: Set<string> }>({
    targetKey: "",
    names: new Set(),
  });
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const composerFormRef = useRef<HTMLFormElement>(null);
  const composerSurfaceRef = useRef<HTMLDivElement>(null);
  const providerInputRejectedRef = useRef(false);
  const composerSelectLockRef = useRef(false);
  const composerMenuOpenRef = useRef(false);
  const composerMenuItemsRef = useRef<ComposerCommandItem[]>([]);
  const activeComposerMenuItemRef = useRef<ComposerCommandItem | null>(null);
  const composerBlurFrameRef = useRef<number | null>(null);
  const replacementFocusRef = useRef<{ target: string; frame: number } | null>(null);
  const mobileComposerExpandFrameRef = useRef<number | null>(null);
  const mobileComposerExpandReleaseFrameRef = useRef<number | null>(null);
  const mobileComposerExpandInFlightRef = useRef(false);
  const composerScrollCollapseTimeoutRef = useRef<number | null>(null);
  const composerScrollCollapseEligibleRef = useRef(false);
  const windowRefocusInFlightRef = useRef(false);
  const composerScrollGestureRef = useRef(createComposerScrollGestureState());
  const stashPulseKeyRef = useRef(0);
  const stashPulseTimeoutRef = useRef<number | null>(null);
  /**
   * Snapshots currently being encoded, keyed by target+prompt+image ids.
   * Keyed rather than boolean so a genuinely different prompt (or a different
   * thread) can still be stashed while an earlier encode is running.
   */
  const stashInFlightRef = useRef<Set<string>>(new Set());
  /**
   * Count of pasted images still being compressed, per thread. Reserved
   * against the attachment limit so concurrent pastes can't overshoot it,
   * and checked before sending so an image cannot move into
   * the next draft.
   */
  const pendingThreadImportsRef = useRef<Map<string, number>>(new Map());
  const isRevertingCheckpointRef = useCommittedRef(isRevertingCheckpoint);

  useEffect(() => {
    const armPasteAsTextShortcut = () => {
      // Electron can deliver its native menu action just before the paste
      // event, while browsers normally deliver keydown first. A short deadline
      // bridges both event paths without leaving later pastes in bypass mode.
      pasteAsTextShortcutUntilRef.current = Date.now() + 1_000;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.target instanceof Node &&
        composerFormRef.current?.contains(event.target) &&
        isPasteAsTextShortcut(event, isMacPlatform(navigator.platform))
      ) {
        if (event.defaultPrevented || event.isComposing) return;
        armPasteAsTextShortcut();
        // On macOS Electron can deliver the menu accelerator as keydown alone.
        // Own that keystroke so a native paste cannot also insert a second copy.
        if (
          event.metaKey &&
          event.target instanceof HTMLElement &&
          event.target.matches('[contenteditable="true"]') &&
          window.desktopBridge?.pasteAsText
        ) {
          event.preventDefault();
          void window.desktopBridge.pasteAsText();
        }
      }
    };
    const onBlur = () => {
      pasteAsTextShortcutUntilRef.current = 0;
    };
    const onDesktopPasteAsText = () => {
      const activeElement = document.activeElement;
      const blocksPasteToFocus =
        activeElement instanceof Element &&
        activeElement.closest(
          'input, textarea, select, button, a[href], summary, [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"], [role="button"], [role="menuitem"], [role="option"]',
        ) !== null;
      if (
        (activeElement instanceof Node && composerFormRef.current?.contains(activeElement)) ||
        !blocksPasteToFocus
      ) {
        armPasteAsTextShortcut();
      }
    };
    window.addEventListener(DESKTOP_PASTE_AS_TEXT_EVENT, onDesktopPasteAsText);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener(DESKTOP_PASTE_AS_TEXT_EVENT, onDesktopPasteAsText);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // ------------------------------------------------------------------
  // Derived: composer send state
  // ------------------------------------------------------------------
  const composerSendState = useMemo(
    () =>
      deriveComposerSendState({
        prompt,
        imageCount: composerImages.length + composerFiles.length,
        terminalContexts: composerTerminalContexts,
        // Matches the send path, which accepts a prompt of only thread chips.
        elementContextCount:
          composerPreviewAnnotations.length +
          composerReviewComments.length +
          composerThreadContexts.length,
      }),
    [
      composerFiles.length,
      composerImages.length,
      composerPreviewAnnotations.length,
      composerReviewComments.length,
      composerTerminalContexts,
      composerThreadContexts.length,
      prompt,
    ],
  );
  // ------------------------------------------------------------------
  // Derived: composer trigger / menu
  // ------------------------------------------------------------------
  const composerTriggerKind = composerTrigger?.kind ?? null;
  const pathTriggerQuery = composerTrigger?.kind === "path" ? composerTrigger.query : "";
  const pullRequestTriggerQuery =
    composerTrigger?.kind === "pull-request" ? composerTrigger.query : "";
  const pullRequestTextQuery =
    composerTriggerKind === "pull-request" &&
    pullRequestTriggerQuery.length > 0 &&
    !/^\d+$/u.test(pullRequestTriggerQuery)
      ? pullRequestTriggerQuery
      : null;
  const debouncedPullRequestTextQuery = useDebouncedValue(pullRequestTextQuery, 180);
  const settledPullRequestTextQuery =
    pullRequestTextQuery === debouncedPullRequestTextQuery ? pullRequestTextQuery : null;
  const isPathTrigger = composerTriggerKind === "path" && !modelPlanQuery;
  // `@[words with spaces]` describes a chat: the server's search by meaning finds it, and
  // the chat's title and model settle which one is meant.
  const chatMentionQuery = composerTrigger?.kind === "chat" ? composerTrigger.query : null;
  const isChatTrigger = chatMentionQuery !== null;
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const chatMentionSearch = useThreadSearch(
    isChatTrigger ? connectedEnvironmentIds : EMPTY_CHAT_MENTION_ENVIRONMENTS,
    chatMentionQuery === null ? "" : chatMentionSearchQuery(chatMentionQuery),
  );
  // While the next keystroke is searched the last answer stands, so the list does not
  // empty and reorder under the pointer on every letter. Results are taken as they arrive
  // (keyword first, then meaning), never only once the search reports done. This is state,
  // not a ref: the compiler does not see a ref change during render.
  const [lastChatMentionMatches, setLastChatMentionMatches] = useState(EMPTY_CHAT_MENTION_MATCHES);
  const chatMentionMatches = !isChatTrigger
    ? EMPTY_CHAT_MENTION_MATCHES
    : chatMentionSearch.isPending && chatMentionSearch.matches.length === 0
      ? lastChatMentionMatches
      : chatMentionSearch.matches;
  if (chatMentionMatches !== lastChatMentionMatches) setLastChatMentionMatches(chatMentionMatches);
  // Thread shells only feed `@` thread matches, so skip shell updates otherwise. A bare `@`
  // lists files only; idle subagents are fetched once a letter can match one.
  const environmentThreadShells = useThreadShells(
    isPathTrigger || isChatTrigger,
    isPathTrigger && pathTriggerQuery.trim().length > 0,
  );
  // Chats on the user's other machines can be mentioned too; they travel as transcripts.
  const { labels } = useEnvironments();
  const privateLabel = usePrivacyLabel();
  const privacyMode = usePrivacyMode();
  const otherEnvironmentLabel = useCallback(
    (id: EnvironmentId) => {
      const label = labels.get(id);
      return label !== undefined && connectedEnvironmentIds.includes(id)
        ? privateLabel("Computer", id, label)
        : null;
    },
    [connectedEnvironmentIds, labels, privateLabel],
  );
  const workspaceEntries = useComposerPathSearch({
    environmentId,
    cwd: isPathTrigger ? gitCwd : null,
    query: isPathTrigger ? pathTriggerQuery : null,
  });
  const slashCommandAtPromptStart =
    composerTrigger?.kind === "slash-command" &&
    isTriggerAtPromptStart(activePendingProgress?.customAnswer ?? prompt, composerTrigger);
  const compactSlashCommandAvailable =
    slashCommandAtPromptStart &&
    !compactThreadUnavailable &&
    prompt.slice(composerTrigger.rangeEnd).trim() === "" &&
    composerImages.length + composerFiles.length === 0 &&
    composerDraft.persistedAttachments.length === 0 &&
    composerTerminalContexts.length === 0 &&
    composerPreviewAnnotations.length === 0 &&
    composerReviewComments.length === 0;

  const pullRequestListTargets = useMemo(
    () =>
      composerTriggerKind !== "pull-request" ||
      pullRequestProjectId === null ||
      (pullRequestTextQuery !== null && settledPullRequestTextQuery === null)
        ? EMPTY_PULL_REQUEST_LIST_TARGETS
        : [
            {
              environmentId,
              input: {
                state: "all" as const,
                projectId: pullRequestProjectId,
                limit: COMPOSER_PULL_REQUEST_LIST_LIMIT,
                ...(settledPullRequestTextQuery === null
                  ? {}
                  : { query: settledPullRequestTextQuery }),
              },
            },
          ],
    [
      composerTriggerKind,
      environmentId,
      pullRequestProjectId,
      pullRequestTextQuery,
      settledPullRequestTextQuery,
    ],
  );
  const pullRequestLookup = usePullRequestList(pullRequestListTargets);
  const pullRequestTriggerNumber = useMemo(() => {
    if (composerTrigger?.kind !== "pull-request" || composerTrigger.query.length === 0) {
      return null;
    }
    const number = Number(composerTrigger.query);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
  }, [composerTrigger]);
  const debouncedPullRequestNumber = useDebouncedValue(pullRequestTriggerNumber, 180);
  const settledPullRequestNumber =
    pullRequestTriggerNumber === debouncedPullRequestNumber ? pullRequestTriggerNumber : null;
  const recentHasExactPullRequest =
    settledPullRequestNumber !== null &&
    pullRequestLookup.data?.entries.some(
      (entry) =>
        entry.projectId === pullRequestProjectId &&
        entry.repository.trim().toLowerCase() === pullRequestRepository?.trim().toLowerCase() &&
        entry.number === settledPullRequestNumber,
    ) === true;
  const exactPullRequestLookup = useEnvironmentQuery(
    settledPullRequestNumber === null ||
      pullRequestProjectId === null ||
      pullRequestRepository === null ||
      recentHasExactPullRequest
      ? null
      : pullRequestEnvironment.detail({
          environmentId,
          input: {
            projectId: pullRequestProjectId,
            repository: pullRequestRepository,
            number: settledPullRequestNumber,
          },
        }),
  );

  const linkedPullRequests = useMemo(
    () =>
      pullRequestProjectId === null
        ? []
        : composerPullRequestsFromLinks(threadPullRequests ?? [], pullRequestProjectId),
    [pullRequestProjectId, threadPullRequests],
  );

  const composerMenuItems = useMemo<ComposerCommandItem[]>(() => {
    if (!composerTrigger) return [];
    if (composerTrigger.kind === "chat") {
      return rankComposerChatMentions({
        shells: environmentThreadShells,
        environmentId,
        excludeThreadId: activeThreadId,
        query: composerTrigger.query,
        matches: chatMentionMatches,
        otherEnvironmentLabel,
        age: formatRelativeTimeLabel,
      });
    }
    if (composerTrigger.kind === "path") {
      // Threads only surface for a typed query so `@` alone stays a file picker. A title match
      // is far more specific than a fuzzy path hit, so the few threads lead the list.
      const modelItems = !providerCatalogPending
        ? matchComposerModelItems({
            instanceEntries: providerInstanceEntries,
            modelOptionsByInstance,
            query: composerTrigger.query,
            modelPreferences: settings.providerModelPreferences,
            catalogInput: {
              providerInstances: settings.providerInstances,
              balanceAccounts: settings.balanceAccounts,
              favorites: mentionModelPreferences.favorites.map((favorite) => ({
                instanceId: favorite.provider,
                slug: favorite.model,
              })),
            },
          })
        : [];
      if (modelPlanQuery) return modelItems;
      return [
        ...modelItems,
        ...matchComposerThreadItems({
          shells: environmentThreadShells,
          environmentId,
          excludeThreadId: activeThreadId,
          query: composerTrigger.query,
          otherEnvironmentLabel,
        }),
        ...matchComposerWorkflowItems(mentionWorkflows, workflowMentionQuery),
        ...(() => {
          const workspaceKey =
            composerTrigger.query.trim().length === 0
              ? composerPathWorkspaceKey(environmentId, gitCwd)
              : null;
          return workspaceKey
            ? orderByComposerRecentUse(
                workspaceEntries.entries,
                recentComposerPaths[workspaceKey] ?? [],
                (entry) => entry.path,
              )
            : workspaceEntries.entries;
        })().map((entry) => ({
          id: `path:${entry.kind}:${entry.path}`,
          type: "path" as const,
          path: entry.path,
          pathKind: entry.kind,
          searchTarget: workspaceEntries.searchedTarget,
          label: basenameOfPath(entry.path),
          description: entry.path.slice(0, Math.max(0, entry.path.lastIndexOf("/"))),
        })),
      ];
    }
    if (composerTrigger.kind === "slash-command") {
      const builtInSlashCommandItems = [
        {
          id: "slash:debug",
          type: "slash-command",
          command: DEBUG_COMMAND.name,
          label: "/debug",
          description: DEBUG_COMMAND.description,
        },
        {
          id: "slash:model",
          type: "slash-command",
          command: "model",
          label: "/model",
          description: "Switch response model for this chat",
        },
        ...(canAddSecret
          ? ([
              {
                id: "slash:secret",
                type: "slash-command",
                command: "secret",
                label: "/secret",
                description: "Save a key and insert {{NAME}}",
              },
            ] as const)
          : []),
        ...(props.onForkLatest !== undefined
          ? ([
              {
                id: "slash:fork",
                type: "slash-command",
                command: "fork",
                label: "/fork",
                description: "Fork from the last reply",
              },
            ] as const)
          : []),
        ...(wrappedYear !== null
          ? ([
              {
                id: "slash:wrapped",
                type: "slash-command",
                command: "wrapped",
                label: "/wrapped",
                description: `Your ${wrappedYear} in SSHCode`,
              },
            ] as const)
          : []),
        ...(workflowsBeta
          ? ([
              {
                id: "slash:workflow",
                type: "slash-command",
                command: "workflow",
                label: "/workflow",
                description: "Run a workflow on this task",
              },
            ] as const)
          : []),
        ...(planModeUiEnabled
          ? ([
              {
                id: "slash:plan",
                type: "slash-command",
                command: "plan",
                label: "/plan",
                description: "Switch this chat into plan mode",
              },
              {
                id: "slash:default",
                type: "slash-command",
                command: "default",
                label: "/default",
                description: "Switch this chat back to normal build mode",
              },
            ] as const)
          : []),
      ] satisfies ReadonlyArray<Extract<ComposerCommandItem, { type: "slash-command" }>>;
      const slashMenuSkills = getProviderSkillsForSlashMenu(
        selectedProviderSkills,
        settings.showSkillsInSlashMenu,
      );
      const builtInCommandNames = new Set<string>(
        builtInSlashCommandItems.map((item) => item.command),
      );
      // A provider command named like a built-in would show twice; the
      // built-in is the one that works here.
      const providerSlashCommandItems = getProviderSlashCommandsForSlashMenu(
        selectedProviderSlashCommands,
        slashMenuSkills,
        selectedProvider,
      )
        .filter((command) => !builtInCommandNames.has(command.name))
        .map((command) => ({
          id: `provider-slash-command:${selectedProvider}:${command.name}`,
          type: "provider-slash-command" as const,
          provider: selectedProvider,
          command,
          label: `/${command.name}`,
          description: command.description ?? command.input?.hint ?? "Run provider command",
        }));
      const query = composerTrigger.query.trim().toLowerCase();
      const skillItems = slashMenuSkills.map((skill) => ({
        id: `skill:${selectedProvider}:${skill.name}`,
        type: "skill" as const,
        provider: selectedProvider,
        skill,
        label: skillCommandLabel(skill),
        description:
          skill.shortDescription ??
          skill.description ??
          (skill.scope ? `${skill.scope} skill` : ""),
      }));
      const visibleProviderSlashCommandItems = providerSlashCommandItems.filter(
        (item) => item.command.name !== "compact" || compactSlashCommandAvailable,
      );
      const slashCommandItems = slashCommandItemsForPromptPosition(
        [...builtInSlashCommandItems, ...visibleProviderSlashCommandItems, ...skillItems],
        slashCommandAtPromptStart,
      );
      const items = searchSlashCommandItems(slashCommandItems, query, recentComposerCommands);
      return dedupeSlashMenuItems(items, selectedProvider);
    }
    if (composerTrigger.kind === "skill") {
      return searchProviderSkills(
        selectedProviderSkills,
        composerTrigger.query,
        undefined,
        recentComposerCommands,
      ).map((skill) => ({
        id: `skill:${selectedProvider}:${skill.name}`,
        type: "skill" as const,
        provider: selectedProvider,
        skill,
        label: skillCommandLabel(skill),
        description:
          skill.shortDescription ??
          skill.description ??
          (skill.scope ? `${skill.scope} skill` : "Run provider skill"),
      }));
    }
    if (
      composerTrigger.kind === "pull-request" &&
      pullRequestProjectId !== null &&
      pullRequestRepository !== null
    ) {
      const exactPullRequest =
        exactPullRequestLookup.data?.number === pullRequestTriggerNumber
          ? [exactPullRequestLookup.data]
          : [];
      const matches = /^\d*$/u.test(composerTrigger.query)
        ? filterComposerPullRequestMatches({
            entries: [...exactPullRequest, ...(pullRequestLookup.data?.entries ?? [])],
            linked: linkedPullRequests,
            projectId: pullRequestProjectId,
            repository: pullRequestRepository,
            query: composerTrigger.query,
            limit: COMPOSER_PULL_REQUEST_RESULT_LIMIT,
          })
        : rankPullRequestMatches(
            (pullRequestLookup.data?.entries ?? []).filter((entry) => {
              if (
                entry.projectId !== pullRequestProjectId ||
                entry.repository.trim().toLowerCase() !== pullRequestRepository.trim().toLowerCase()
              ) {
                return false;
              }
              const provider = pullRequestLookup.data?.providers.find(
                (candidate) => candidate.host === entry.host,
              );
              return (
                provider?.searchesOnHost === true ||
                matchesPullRequestQuery(entry, composerTrigger.query)
              );
            }),
            composerTrigger.query,
          ).slice(0, COMPOSER_PULL_REQUEST_RESULT_LIMIT);
      return matches.map((pullRequest) => ({
        id: `pull-request:${pullRequest.projectId}:${pullRequest.repository}:${pullRequest.number}`,
        type: "pull-request",
        pullRequest: {
          number: pullRequest.number,
          title: pullRequest.title,
          url: pullRequest.url,
          headBranch: pullRequest.headBranch,
          baseBranch: pullRequest.baseBranch,
          state: pullRequest.state,
          isDraft: pullRequest.isDraft,
        },
        label: `#${pullRequest.number}`,
        description:
          pullRequest.repository.trim().toLowerCase() === pullRequestRepository.trim().toLowerCase()
            ? pullRequest.title
            : `${pullRequest.repository} · ${pullRequest.title}`,
      }));
    }
    return [];
  }, [
    activeThreadId,
    canAddSecret,
    chatMentionMatches,
    slashCommandAtPromptStart,
    compactSlashCommandAvailable,
    composerTrigger,
    environmentId,
    environmentThreadShells,
    exactPullRequestLookup.data,
    linkedPullRequests,
    otherEnvironmentLabel,
    planModeUiEnabled,
    props.onForkLatest,
    pullRequestLookup.data,
    pullRequestProjectId,
    pullRequestRepository,
    pullRequestTriggerNumber,
    gitCwd,
    recentComposerCommands,
    recentComposerPaths,
    selectedProvider,
    selectedProviderSkills,
    selectedProviderSlashCommands,
    selectedProviderStatus,
    settings.showSkillsInSlashMenu,
    providerCatalogPending,
    providerInstanceEntries,
    modelOptionsByInstance,
    modelPlanQuery,
    mentionModelPreferences.favorites,
    settings.balanceAccounts,
    settings.providerInstances,
    settings.providerModelPreferences,
    workspaceEntries.entries,
    workspaceEntries.searchedTarget,
    workflowsBeta,
    wrappedYear,
    mentionWorkflows,
    workflowMentionQuery,
  ]);

  // The menu is portaled to the document, outside the kept pane's hidden DOM.
  const paneHidden = useKeptChatPaneHidden();
  const composerMenuOpen =
    !paneHidden &&
    !isLiteralPendingAnswer &&
    Boolean(composerTrigger) &&
    (!modelPlanQuery || composerMenuItems.length > 0);
  const menuSearchKeyFor = (trigger: ComposerTrigger) =>
    `${composerSuggestionListId}:${trigger.kind}:${trigger.query.trim().toLowerCase()}`;
  const composerMenuSearchKey = composerTrigger ? menuSearchKeyFor(composerTrigger) : null;
  const activeComposerMenuItem = useMemo(() => {
    const activeItemId = resolveComposerMenuActiveItemId({
      items: composerMenuItems,
      highlightedItemId: composerHighlightedItemId,
      currentSearchKey: composerMenuSearchKey,
      highlightedSearchKey: composerHighlightedSearchKey,
    });
    return composerMenuItems.find((item) => item.id === activeItemId) ?? null;
  }, [
    composerHighlightedItemId,
    composerHighlightedSearchKey,
    composerMenuItems,
    composerMenuSearchKey,
  ]);

  useLayoutEffect(() => {
    composerMenuOpenRef.current = composerMenuOpen;
    composerMenuItemsRef.current = composerMenuItems;
    activeComposerMenuItemRef.current = activeComposerMenuItem;
  });

  const nonPersistedComposerImageIdSet = useMemo(
    () => new Set(nonPersistedComposerImageIds),
    [nonPersistedComposerImageIds],
  );

  const isComposerApprovalState = activePendingApproval !== null;
  const {
    editorBlocked: isComposerApprovalBlocked,
    redirectsOnSend: hasApprovalRedirect,
    canDecline: canDeclineApprovals,
  } = composerApprovalState({
    approvals: pendingApprovals,
    approvalShown: isComposerApprovalState,
    hasQuestion: incomingPendingUserInputs.length > 0,
    editingQueuedMessage: isEditingQueuedMessage,
  });
  const followUpBehavior = hasApprovalRedirect ? "steer" : settings.followUpBehavior;
  const composerSuggestionsVisible = composerMenuOpen && !isComposerApprovalBlocked;
  const composerSuggestionListVisible = composerSuggestionsVisible && composerMenuItems.length > 0;
  const activePendingUserInput = pendingUserInputs[0] ?? null;
  const isChoiceOnlyPendingQuestion =
    activePendingProgress?.activeQuestion?.allowCustomAnswer === false;
  // The hint only promises a selected option once one is selected.
  // The hint shows only while the box is empty, and then an answer exists only by selection.
  const pendingOptionSelected = activePendingProgress?.canAdvance === true;
  const pendingAnswerPlaceholder =
    activePendingUserInput?.questions.find(
      (question) => question.id === activePendingProgress?.activeQuestion?.id,
    )?.options.length === 0
      ? "Type your answer"
      : activePendingProgress?.activeQuestion?.multiSelect === true
        ? pendingOptionSelected
          ? "Add your own words to the selected options, or leave this blank"
          : "Type your own answer, or pick options above"
        : pendingOptionSelected
          ? "Type your own answer, or leave this blank to use the selected option"
          : "Type your own answer, or pick an option above";
  const showComposerTopDrawer =
    isComposerApprovalState ||
    pendingUserInputs.length > 0 ||
    (!isComposerCollapsedMobile && showPlanFollowUpPrompt && activeProposedPlan !== null);
  const showCollapsedMobilePromptRow =
    isComposerCollapsedMobile && !isComposerApprovalBlocked && pendingUserInputs.length === 0;
  const showComposerAttachAction =
    fileStagingLimit !== null &&
    (!activePendingProgress ||
      (supportsQuestionAttachments &&
        activePendingProgress.activeQuestion?.allowCustomAnswer !== false));
  const schedulingContentReason = !prompt.trim()
    ? "Write a message in the composer first."
    : composerImages.length > 0 ||
        composerFiles.length > 0 ||
        composerTerminalContexts.length > 0 ||
        composerPreviewAnnotations.length > 0 ||
        composerReviewComments.length > 0 ||
        composerThreadContexts.length > 0 ||
        assistantCitationsToPlainText(prompt) !== prompt ||
        stripInlineContextReferences(prompt) !== prompt
      ? "Scheduled messages support text only. Remove attachments and context before scheduling."
      : multipleModelSelections !== null
        ? "Choose one model before scheduling a message."
        : null;
  const showModelComparisonAction = routeKind === "draft" && supportsMultipleModels;
  const modelComparisonDisabled =
    !canOperateThread ||
    !providerCatalogKnown ||
    showProviderUnavailable ||
    isSendBusy ||
    isConnecting ||
    isPreparingWorktree ||
    projectSelectionRequired ||
    environmentUnavailable !== null ||
    pendingApprovals.length > 0 ||
    pendingUserInputs.length > 0;
  const composerFooterHasWideActions = showPlanFollowUpPrompt || activePendingProgress !== null;
  const composerFooterActionLayoutKey = useMemo(() => {
    if (activePendingProgress) {
      return `pending:${activePendingProgress.questionIndex}:${activePendingProgress.isLastQuestion}:${activePendingIsResponding}`;
    }
    if (phase === "running") {
      return "running";
    }
    if (showPlanFollowUpPrompt) {
      return prompt.trim().length > 0 ? "plan:refine" : "plan:implement";
    }
    return `idle:${composerSendState.hasSendableContent}:${isSendBusy}:${isConnecting}:${isPreparingWorktree}`;
  }, [
    activePendingIsResponding,
    activePendingProgress,
    composerSendState.hasSendableContent,
    isConnecting,
    isPreparingWorktree,
    isSendBusy,
    phase,
    prompt,
    showPlanFollowUpPrompt,
  ]);

  const isComposerMenuLoading =
    (composerTriggerKind === "path" && pathTriggerQuery.length > 0 && workspaceEntries.isPending) ||
    (composerTriggerKind === "chat" && chatMentionSearch.isPending) ||
    (composerTriggerKind === "pull-request" &&
      pullRequestProjectId !== null &&
      pullRequestRepository !== null &&
      (pullRequestLookup.isPending ||
        pullRequestTextQuery !== debouncedPullRequestTextQuery ||
        pullRequestTriggerNumber !== debouncedPullRequestNumber ||
        exactPullRequestLookup.isPending));
  const composerMenuShowsOldMatches =
    (composerTriggerKind === "path" && workspaceEntries.isPending) ||
    (composerTriggerKind === "chat" &&
      chatMentionSearch.isPending &&
      chatMentionSearch.matches.length === 0);
  const composerMenuEmptyState = useMemo(() => {
    if (composerTriggerKind === "skill") {
      return "No skills found. Try / to browse provider commands.";
    }
    if (composerTriggerKind === "pull-request") {
      if (pullRequestProjectId === null || pullRequestRepository === null) {
        return "Pull requests are not available for this project.";
      }
      if (
        pullRequestLookup.error !== null ||
        pullRequestLookup.data?.errors.some((error) => error.projectId === pullRequestProjectId)
      ) {
        return "Pull requests could not be read for this project.";
      }
      return composerTrigger?.query
        ? `No pull request matches ${composerTrigger.query}.`
        : "No pull requests found in this repository.";
    }
    if (composerTriggerKind === "chat") return "No matching chats";
    return composerTriggerKind === "path"
      ? "No matching files or folders."
      : "No matching command.";
  }, [
    composerTrigger,
    composerTriggerKind,
    pullRequestLookup.data?.errors,
    pullRequestLookup.error,
    pullRequestProjectId,
    pullRequestRepository,
  ]);

  // ------------------------------------------------------------------
  // Provider traits UI
  // ------------------------------------------------------------------
  const setPromptFromTraits = (nextPrompt: string) => {
    if (nextPrompt === promptRef.current) {
      scheduleComposerFocus();
      return;
    }
    promptRef.current = nextPrompt;
    setComposerDraftPrompt(composerDraftTarget, nextPrompt);
    const nextCursor = collapseExpandedComposerCursor(nextPrompt, nextPrompt.length);
    setComposerCursor(nextCursor);
    setComposerTrigger(detectComposerTrigger(nextPrompt, nextPrompt.length));
    scheduleComposerFocus();
  };
  const setPromptFromTraitsStable = useStableCallback(setPromptFromTraits);

  // Effort lives in the model picker's Reasoning column; comparing models keeps it here.
  const reasoningColumnShown = multipleModelSelections === null && !missingRoute;
  const onSharedModelOptionsChange = useStableCallback(
    (options: ReadonlyArray<ProviderOptionSelection> | undefined, modelPick?: ModelPickerChoice) =>
      onProviderModelSelect(selectedInstanceId, selectedModel, {
        options: options ?? [],
        ...(modelPick && { modelPick }),
        focusComposer: false,
      }),
  );
  // Only a model with an effort chosen by a word in the prompt reads the text. For every other
  // model it stays empty, so typing does not redraw the model and effort controls.
  const traitsPrompt = selectedProviderModels.some((candidate) =>
    candidate.capabilities?.optionDescriptors?.some(
      (descriptor) =>
        descriptor.type === "select" && (descriptor.promptInjectedValues?.length ?? 0) > 0,
    ),
  )
    ? prompt
    : "";
  const selectedModelOptions = composerModelOptions?.[selectedInstanceId];
  const providerTraitsPickerInput = useMemo(
    () =>
      ({
        provider: selectedProvider,
        instanceId: selectedInstanceId,
        ...(routeKind === "server" ? { threadRef: routeThreadRef } : {}),
        ...(_isServerThread ? { onModelOptionsChange: onSharedModelOptionsChange } : {}),
        ...(routeKind === "draft" && draftId ? { draftId } : {}),
        model: selectedModel,
        models: selectedProviderModels,
        modelOptions: selectedModelOptions,
        reportedModelSelection,
        prompt: traitsPrompt,
        onPromptChange: setPromptFromTraitsStable,
        planModeEnabled: settings.planModeEnabled,
        isComposerOwned: true,
        // The model picker's Reasoning column holds effort, except while comparing models.
        omitReasoning: reasoningColumnShown,
        ...(hasAcpSpeed || approvalModes
          ? {
              acpSection: "traits" as const,
              acpMode: { interactionMode, onInteractionModeChange: handleInteractionModeChange },
            }
          : {}),
      }) satisfies Parameters<typeof renderProviderTraitsPicker>[0],
    [
      _isServerThread,
      approvalModes,
      draftId,
      handleInteractionModeChange,
      hasAcpSpeed,
      interactionMode,
      onSharedModelOptionsChange,
      reasoningColumnShown,
      reportedModelSelection,
      routeKind,
      routeThreadRef,
      selectedInstanceId,
      selectedModel,
      selectedModelOptions,
      selectedProvider,
      selectedProviderModels,
      setPromptFromTraitsStable,
      settings.planModeEnabled,
      traitsPrompt,
    ],
  );
  const providerTraitsMenuContent = renderProviderTraitsMenuContent({
    ...providerTraitsPickerInput,
    ...(providerTraitsPickerInput.acpSection ? { acpSection: "all" } : {}),
  });
  const modelReasoningColumn = reasoningColumnShown
    ? renderProviderReasoningColumn({
        ...providerTraitsPickerInput,
        onPicked: () => setIsComposerModelPickerOpen(false),
      })
    : null;
  const modelEffort = reasoningColumnShown
    ? providerEffortDisplay(providerTraitsPickerInput)
    : null;
  const activeOptionDescriptors = useMemo(
    () =>
      getProviderOptionDescriptors({
        caps: getProviderModelCapabilities(
          selectedProviderModels,
          selectedModel,
          selectedProvider,
          settings.planModeEnabled,
        ),
        selections: composerModelOptions?.[selectedInstanceId],
      }),
    [
      selectedProviderModels,
      selectedModel,
      selectedProvider,
      settings.planModeEnabled,
      composerModelOptions,
      selectedInstanceId,
    ],
  );
  const acpSpeedDescriptor = activeOptionDescriptors.find(
    (descriptor) => acpSpeedChoices(descriptor) !== null,
  );
  const isAcpSpeedOn = acpSpeedDescriptor
    ? (speedToggleChoice(selectedProvider, acpSpeedDescriptor)?.on ??
      getTraitsSpeedDisplay(selectedProvider, acpSpeedDescriptor)?.speedIcon !== null)
    : false;
  const visibleTraitsDescriptors = activeOptionDescriptors.filter((descriptor) => {
    if (reasoningColumnShown && isReasoningSelectDescriptor(descriptor)) return false;
    if (hasAcpSpeed && acpSpeedChoices(descriptor) !== null) return false;
    if (approvalModes && descriptor.id === approvalModes.descriptor.id) {
      return approvalModes.workModes.length > 1;
    }
    return true;
  });
  const loneTraitsSpeedToggle =
    !hasAcpSpeed && visibleTraitsDescriptors.length === 1
      ? speedToggleChoice(selectedProvider, visibleTraitsDescriptors[0]!)
      : null;
  const isTraitsLoneSpeedBolt = loneTraitsSpeedToggle !== null;
  const isTraitsLoneSpeedOn = loneTraitsSpeedToggle?.on ?? false;
  const hasNonDefaultTraitsOption = activeOptionDescriptors.some((descriptor) => {
    if (reasoningColumnShown && isReasoningSelectDescriptor(descriptor)) return false;
    const speedChoice = speedToggleChoice(selectedProvider, descriptor);
    if (speedChoice) return speedChoice.on;
    const speedDisplay = getTraitsSpeedDisplay(selectedProvider, descriptor);
    if (speedDisplay) return speedDisplay.speedIcon !== null;
    if (approvalModes && descriptor.id === approvalModes.descriptor.id) {
      return interactionMode === "plan";
    }
    if (descriptor.type === "select") {
      const defaultOption =
        descriptor.options.find((option) => option.isDefault) ?? descriptor.options[0];
      const currentValue = getProviderOptionCurrentValue(descriptor);
      return (
        defaultOption !== undefined &&
        currentValue !== undefined &&
        currentValue !== defaultOption.id
      );
    }
    return descriptor.currentValue === true;
  });
  const runtimeModeDiffersFromDefault =
    defaultRuntimeMode !== undefined && compatibleRuntimeMode !== defaultRuntimeMode;
  const composerBlockSpecsById = useMemo<Readonly<Record<string, ComposerControlBlockSpec>>>(
    () => ({
      traits: isTraitsLoneSpeedBolt
        ? { id: "traits", hidePriority: isTraitsLoneSpeedOn ? 3 : 1 }
        : { id: "traits", iconOnlyPriority: 2, hidePriority: 4 },
      speed: isAcpSpeedOn
        ? { id: "speed", hidePriority: 3 }
        : { id: "speed", hidePriority: 1, absorbedByBlockId: "traits" },
      mode: runtimeModeDiffersFromDefault
        ? { id: "mode", iconOnlyPriority: 6, neverOverflow: true }
        : { id: "mode", iconOnlyPriority: 5, hidePriority: 6 },
    }),
    [isAcpSpeedOn, isTraitsLoneSpeedBolt, isTraitsLoneSpeedOn, runtimeModeDiffersFromDefault],
  );
  const [inlineRestingControlsHost, setInlineRestingControlsHost] = useState<HTMLDivElement | null>(
    null,
  );
  const {
    controlsRef: restingComposerControlsRef,
    attachControls: attachRestingComposerControls,
    hiddenBlockIds: restingControlsHiddenBlockIds,
    iconOnlyBlockIds: restingControlsIconOnlyBlockIds,
    showOverflow: restingControlsShowOverflow,
    controlsVisible: restingControlsVisible,
  } = useRestingComposerControlsLayout(
    restingControlsHost ?? inlineRestingControlsHost,
    false,
    composerBlockSpecsById,
  );
  const expandedControlsLayout = useRestingComposerControlsLayout(
    null,
    true,
    composerBlockSpecsById,
  );
  const expandedControlsScroll = useHorizontalScrollEdges();
  const { attachControls: attachExpandedControlsLayout } = expandedControlsLayout;
  const { attachScroller: attachExpandedControlsScroller } = expandedControlsScroll;
  const attachExpandedControls = useCallback(
    (element: HTMLDivElement | null) => {
      attachExpandedControlsLayout(element);
      attachExpandedControlsScroller(element);
    },
    [attachExpandedControlsLayout, attachExpandedControlsScroller],
  );
  const pendingPrimaryAction = useMemo(
    () =>
      activePendingProgress
        ? {
            questionIndex: activePendingProgress.questionIndex,
            isLastQuestion: activePendingProgress.isLastQuestion,
            canAdvance:
              activePendingProgress.canAdvance &&
              !attachmentBlockReason &&
              !(questionPreparations[attachmentTargetKey] ?? 0),
            isResponding: activePendingIsResponding,
            isComplete: Boolean(activePendingResolvedAnswers),
          }
        : null,
    [
      activePendingIsResponding,
      activePendingProgress,
      activePendingResolvedAnswers,
      attachmentBlockReason,
      questionPreparations,
      attachmentTargetKey,
    ],
  );
  const showResumeAction =
    canResume && !composerDraftHasUserContent(composerDraft) && !isEditingQueuedMessage;
  // A side-chat command (`/btw`, `/side`) opens a side chat; it never queues or steers the turn,
  // so it keeps the send arrow while a turn runs. Matches the send path's detection.
  const isSideChatPrompt =
    !composerDraftHasUserContent(composerDraft ? { ...composerDraft, prompt: "" } : null) &&
    parseSideChatCommand(prompt, sideChatKindForDriver(lockedProvider ?? selectedProvider)) !==
      null;
  const isForkPrompt =
    !isEditingQueuedMessage &&
    pendingApprovals.length === 0 &&
    pendingUserInputs.length === 0 &&
    !composerDraftHasUserContent(composerDraft ? { ...composerDraft, prompt: "" } : null) &&
    isForkComposerCommand(prompt);
  const disconnectedSendBlocked =
    environmentUnavailable !== null &&
    (!canWaitForComposerConnection(environmentUnavailable.connection.phase) ||
      (!activePendingProgress &&
        (showResumeAction || showPlanFollowUpPrompt || pendingApprovals.length > 0)));
  // A reconnect can hold an ordinary send. Other actions need a live connection first.
  const sendUnavailableReason = disconnectedSendBlocked
    ? `Connect to ${environmentUnavailable.label} before sending`
    : projectSelectionRequired
      ? "Choose a project first"
      : providerCatalogPending
        ? "Loading agents"
        : missingRoute
          ? "Choose an available model first"
          : showProviderUnavailable
            ? agentToSetUp
              ? "Set up an agent first"
              : "No agent is available"
            : null;
  const connectionPlaceholder = disconnectedSendBlocked
    ? "Write a draft here. Connect before sending."
    : !isSendDisabled &&
        sendUnavailableReason === null &&
        (environmentUnavailable?.connection.phase === "reconnecting" ||
          environmentUnavailable?.connection.phase === "offline")
      ? "Write a draft here. Send waits for a connection."
      : null;
  const showMobilePendingAnswerActions =
    isMobileViewport && !isComposerCollapsedMobile && pendingPrimaryAction !== null;

  // ------------------------------------------------------------------
  // Prompt helpers
  // ------------------------------------------------------------------
  const setPrompt = (nextPrompt: string) => {
    setComposerDraftPrompt(composerDraftTarget, nextPrompt);
  };

  const addComposerImage = (image: ComposerImageAttachment) =>
    addComposerDraftImages(attachmentDraftTarget, [image]);

  const addComposerImagesToDraft = (images: ComposerImageAttachment[]) =>
    addComposerDraftImages(attachmentDraftTarget, images);

  const addComposerFilesToDraft = (files: ComposerFileAttachment[]) =>
    addComposerDraftFiles(attachmentDraftTarget, files, {
      appendReference: questionAttachmentTarget === null,
    });

  const removeComposerImageFromDraft = (imageId: string) => {
    if (questionAttachmentTarget && activePendingIsResponding) return;
    releaseAttachmentUpload(imageId);
    removeComposerDraftImage(attachmentDraftTarget, imageId);
  };

  const removeComposerFileFromDraft = (fileId: string) => {
    if (questionAttachmentTarget && activePendingIsResponding) return;
    // Release by the draft attachment, not the bare queue key: a hydrated
    // file's upload lives server-side under its persisted attachment id.
    const file = composerFilesRef.current.find((candidate) => candidate.id === fileId);
    if (file) {
      releaseDraftAttachment(file);
    } else {
      releaseAttachmentUpload(fileId);
    }
    removeComposerDraftFile(attachmentDraftTarget, fileId);
  };

  const buildContextClipboardFragment = (contextIds: ReadonlyArray<string>): string | null => {
    const wanted = new Set(contextIds);
    const copiedFiles = new Map<string, File>();
    // An annotation's screenshot is referenced by the annotation record, not by the copied
    // text. Pull it in so the round-trip keeps the image the annotation points at.
    for (const annotation of composerPreviewAnnotations) {
      if (
        wanted.has(previewAnnotationContextId(annotation.id)) &&
        composerImages.some((image) => image.id === annotation.id)
      ) {
        wanted.add(toKindScopedComposerContextId("image", annotation.id));
      }
    }
    const records: ComposerContextRecord[] = [
      ...composerTerminalContexts
        .filter((c) => wanted.has(terminalContextReference(c).contextId))
        .map(terminalContextRecord),
      ...composerThreadContexts.filter((record) => wanted.has(record.contextId)),
      ...composerReviewComments
        .filter((c) => wanted.has(reviewCommentContextId(c.id)))
        .map(reviewCommentContextRecord),
      ...composerPreviewAnnotations
        .filter((a) => wanted.has(previewAnnotationContextId(a.id)))
        .map((annotation) =>
          previewAnnotationContextRecord(annotation, {
            screenshotContextId: composerImages.some((image) => image.id === annotation.id)
              ? annotation.id
              : undefined,
          }),
        ),
      ...[...composerImages, ...composerFiles]
        .filter((attachment) =>
          wanted.has(toKindScopedComposerContextId(attachment.type, attachment.id)),
        )
        .flatMap((attachment) => {
          const record =
            uploadedAttachmentContextRecord(attachment, uploadsByImageId[attachment.id]) ??
            (attachment.file
              ? attachmentContextRecord({ attachment, attachmentId: attachment.id })
              : null);
          if (!record) return [];
          if (attachment.file) copiedFiles.set(record.attachmentId, attachment.file);
          return [record];
        }),
    ];
    if (records.length === 0) return null;
    const fragment = encodeComposerContextFragment({
      version: 1,
      source: { environmentId, ...(activeThreadId !== null ? { threadId: activeThreadId } : {}) },
      records,
    });
    if (fragment) rememberCopiedComposerAttachments(environmentId, copiedFiles);
    return fragment;
  };
  const buildContextClipboardFragmentStable = useStableCallback(buildContextClipboardFragment);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, { reportFailure: false });
  const loadThreadTranscript = useAtomCommand(orchestrationEnvironment.threadTranscript, {
    reportFailure: false,
  });
  const countReservedAttachments = () => {
    const questionRequest = pendingUserInputs[0];
    const otherQuestionKeys =
      questionAttachmentTarget && questionRequest && activeThreadId
        ? questionRequest.questions
            .map((question) =>
              questionAttachmentDraftId(
                environmentId,
                activeThreadId,
                questionRequest.requestId,
                question.id,
              ),
            )
            .filter((key) => key !== questionAttachmentTarget)
        : [];
    const draft = getComposerDraft(attachmentDraftTarget);
    const existingQueuedAttachmentCount =
      questionAttachmentTarget === null ? (editingQueuedAttachments?.length ?? 0) : 0;
    return (
      existingQueuedAttachmentCount +
      (draft?.images.length ?? 0) +
      (draft?.files.length ?? 0) +
      countPreparingComposerImages(attachmentTargetKey) +
      (pendingThreadImportsRef.current.get(attachmentTargetKey) ?? 0) +
      countQuestionAttachments(otherQuestionKeys)
    );
  };
  const countReservedAttachmentsStable = useStableCallback(countReservedAttachments);
  /** Whether this render's draft is still on screen, where an effect saves its pictures. */
  const showsAttachmentDraft = () =>
    composerEditorRef.current !== null && attachmentTargetKeyRef.current === attachmentTargetKey;
  /**
   * Bytes for a pasted image or file come back through the source environment's asset URL
   * (the client is the only party that can reach both) and re-enter this draft as a normal
   * attachment under a fresh id. The pasted chip is rewritten to that id and reads as
   * unresolved until the bytes land; a failed transfer says so and leaves the chip to remove.
   */
  const runAttachmentImport = async (
    record: Extract<ComposerContextRecord, { kind: "image" | "file" }>,
    localId: string,
    sourceEnvironmentId: EnvironmentId,
    importTargetKey: string,
  ) => {
    const fail = (reason: string) => {
      toastManager.add({
        type: "error",
        title: `Couldn't bring ${record.name} into this message`,
        description: `${reason} Remove the chip or attach the file again.`,
      });
    };
    let file = copiedComposerAttachmentFile(sourceEnvironmentId, record.attachmentId);
    if (!file) {
      const sourceConnection = readPreparedConnection(sourceEnvironmentId);
      if (!sourceConnection) {
        fail("The computer it came from is not connected.");
        return;
      }
      const result = await createAssetUrl({
        environmentId: sourceEnvironmentId,
        input: { resource: { _tag: "attachment", attachmentId: record.attachmentId } },
      });
      const url =
        result._tag === "Success"
          ? resolveAssetUrl(sourceConnection.httpBaseUrl, result.value.relativeUrl)
          : null;
      if (!url) {
        fail("The original attachment is no longer available.");
        return;
      }
      const blob = await fetchAttachmentBlob(environmentFetch, url);
      if (!blob) {
        fail("Downloading it from the source failed.");
        return;
      }
      // A chip deleted or sent while its bytes downloaded must stay gone. Read from the draft it
      // was pasted into: the composer may show another chat by now. Question attachments have no
      // inline reference, and an annotation can own its screenshot.
      const references = new Set(
        collectInlineContextIds(getComposerDraft(composerDraftTarget)?.prompt ?? ""),
      );
      if (
        !questionAttachmentTarget &&
        !references.has(toKindScopedComposerContextId(record.kind, localId)) &&
        !(
          record.kind === "image" &&
          references.has(previewAnnotationContextId(localId)) &&
          getComposerDraft(composerDraftTarget)?.previewAnnotations.some(
            (annotation) => annotation.id === localId,
          )
        )
      )
        return;
      file = new File([blob], record.name, { type: record.mimeType || blob.type });
    }
    // A question may have been answered or closed meanwhile, and nothing shows its draft then.
    if (questionAttachmentTarget && attachmentTargetKeyRef.current !== importTargetKey) return;
    const replacesFileMarker =
      record.kind === "file" &&
      (getComposerDraft(attachmentDraftTarget)?.files ?? []).some(
        (candidate) =>
          composerFileNeedsReattach(candidate) &&
          composerFileMatchesReattachMarker(candidate, {
            name: record.name,
            mimeType: file.type,
            sizeBytes: file.size,
          }),
      );
    if (
      !replacesFileMarker &&
      (pendingThreadImportsRef.current.get(importTargetKey) ?? 0) > 0 &&
      countReservedAttachments() >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS
    ) {
      fail("The attachment limit has been reached.");
      return;
    }
    if (record.kind === "image") {
      const accepted = addComposerDraftImages(
        attachmentDraftTarget,
        [
          {
            type: "image",
            id: localId,
            name: record.name,
            mimeType: file.type,
            sizeBytes: file.size,
            previewUrl: URL.createObjectURL(file),
            file,
          },
        ],
        {
          allowDuplicates:
            getComposerDraft(composerDraftTarget)?.previewAnnotations.some(
              (annotation) => annotation.id === localId,
            ) ?? false,
        },
      );
      if (!accepted.includes(localId))
        fail("The draft rejected this attachment (duplicate or attachment limit reached).");
      else if (!showsAttachmentDraft()) void persistQueuedEditImages(attachmentDraftTarget);
    } else {
      const accepted = addComposerFilesToDraft([
        {
          type: "file",
          id: localId,
          name: record.name,
          mimeType: file.type,
          sizeBytes: file.size,
          file,
        },
      ]);
      if (!accepted.includes(localId))
        fail("The draft rejected this attachment (duplicate or attachment limit reached).");
    }
  };
  const importAttachmentRecord = async (
    record: Extract<ComposerContextRecord, { kind: "image" | "file" }>,
    localId: string,
    sourceEnvironmentId: EnvironmentId,
  ) => {
    // The chip lands in the draft immediately while these bytes are still downloading. Count
    // the transfer against its own draft so a send cannot snapshot a message whose chip has no
    // attachment behind it, and so bytes for an abandoned draft never enter the next one.
    const importTargetKey = attachmentTargetKey;
    pendingDraftWork.begin(importTargetKey);
    await runAsyncFinally(
      () => runAttachmentImport(record, localId, sourceEnvironmentId, importTargetKey),
      () => pendingDraftWork.end(importTargetKey),
    );
  };
  const importDroppedThreadRef = useRef<
    ((ref: ScopedThreadRef, isActive: () => boolean) => Promise<void>) | null
  >(null);
  /**
   * Brings records into this draft (paste, stash restore). Binaries are transferred only
   * when `sourceEnvironmentId` is given; the stash restores its own images and files.
   */
  const importContextRecords = (
    records: ReadonlyArray<ComposerContextRecord>,
    sourceEnvironmentId: EnvironmentId | null,
  ): ReadonlyMap<string, string> => {
    const rewritten = new Map<string, string>();
    const dependentAttachmentLocalIds = new Map<string, string>();
    const skippedDependentAttachmentIds = new Set<string>();
    // Resolve annotations before their dependent screenshot records even if a foreign
    // clipboard producer emitted the records in a different order.
    const orderedRecords = records.toSorted((left, right) =>
      left.kind === "preview-annotation" && right.kind !== "preview-annotation"
        ? -1
        : right.kind === "preview-annotation" && left.kind !== "preview-annotation"
          ? 1
          : 0,
    );
    for (const candidate of orderedRecords) {
      // Producer ids fold into context ids, so two different excerpts can collide. Only skip
      // when the draft already holds the same payload; a colliding but different record is
      // re-minted under a fresh id so both survive the paste.
      const record = asKnownContextRecord(candidate);
      if (!record) continue;
      const existing = dependentAttachmentLocalIds.has(record.contextId)
        ? undefined
        : composerContextImportLookupIds(record).flatMap((contextId) => {
            const found = composerContextRecords.get(contextId);
            return found ? [found] : [];
          })[0];
      if (
        sourceEnvironmentId !== null &&
        (record.kind === "image" || record.kind === "file") &&
        (existing?.kind === "image" || existing?.kind === "file") &&
        existing.record.file !== null &&
        existing.record.file ===
          copiedComposerAttachmentFile(sourceEnvironmentId, record.attachmentId)
      )
        continue;
      const existingRecord =
        existing?.kind === "terminal"
          ? terminalContextRecord(existing.record)
          : existing?.kind === "review-comment"
            ? reviewCommentContextRecord(existing.record)
            : existing?.kind === "preview-annotation"
              ? previewAnnotationContextRecord(existing.record, {
                  screenshotContextId: composerImages.some(
                    (image) => image.id === existing.record.id,
                  )
                    ? existing.record.id
                    : undefined,
                })
              : existing?.kind === "thread"
                ? existing.record
                : existing
                  ? (uploadedContextRecordFromDraft(existing) ?? undefined)
                  : undefined;
      if (existingRecord && isSameComposerContextPayload(existingRecord, record)) {
        if (record.kind === "preview-annotation" && record.screenshotContextId) {
          skippedDependentAttachmentIds.add(record.screenshotContextId);
        }
        continue;
      }
      const conflicts = existing !== undefined;
      switch (record.kind) {
        case "terminal": {
          const threadId = activeThreadId;
          if (!threadId) break;
          const imported = terminalContextDraftFromRecord(record, threadId);
          const draft = conflicts ? { ...imported, id: randomUUID() } : imported;
          addComposerDraftTerminalContexts(composerDraftTarget, [draft], {
            appendReference: false,
          });
          rewritten.set(record.contextId, terminalContextReference(draft).contextId);
          break;
        }
        case "review-comment": {
          const imported = reviewCommentFromRecord(record);
          const comment = conflicts ? { ...imported, id: randomUUID() } : imported;
          addComposerDraftReviewComment(composerDraftTarget, comment, {
            appendReference: false,
          });
          rewritten.set(record.contextId, reviewCommentContextId(comment.id));
          break;
        }
        case "element":
        case "preview-annotation": {
          const imported =
            record.kind === "element"
              ? elementContextToPreviewAnnotation(record, randomUUID(), new Date().toISOString())
              : previewAnnotationFromRecord(record);
          const annotation = conflicts ? { ...imported, id: randomUUID() } : imported;
          if (record.kind === "preview-annotation" && record.screenshotContextId) {
            dependentAttachmentLocalIds.set(record.screenshotContextId, annotation.id);
          }
          addComposerDraftPreviewAnnotation(composerDraftTarget, annotation, {
            appendReference: false,
          });
          rewritten.set(record.contextId, previewAnnotationContextId(annotation.id));
          break;
        }
        case "thread": {
          // The agent can only read threads on its own server; a pasted foreign one goes along
          // as its transcript.
          if (record.environmentId !== environmentId) {
            const targetKey = attachmentTargetKey;
            void importDroppedThreadRef.current?.(
              { environmentId: record.environmentId, threadId: record.threadId },
              () => attachmentTargetKeyRef.current === targetKey,
            );
            break;
          }
          addComposerDraftThreadContexts(attachmentDraftTarget, [record], {
            appendReference: false,
          });
          rewritten.set(record.contextId, record.contextId);
          break;
        }
        case "image":
        case "file": {
          if (skippedDependentAttachmentIds.has(record.contextId)) break;
          if (sourceEnvironmentId === null && !conflicts) {
            rewritten.set(record.contextId, record.contextId);
            break;
          }
          if (sourceEnvironmentId === null) break;
          const localId = dependentAttachmentLocalIds.get(record.contextId) ?? randomUUID();
          rewritten.set(record.contextId, toKindScopedComposerContextId(record.kind, localId));
          void importAttachmentRecord(record, localId, sourceEnvironmentId);
          break;
        }
        default:
          break;
      }
    }
    return rewritten;
  };
  const importContextFragment = (
    fragment: ComposerContextClipboardFragment,
  ): ReadonlyMap<string, string> =>
    importContextRecords(fragment.records, fragment.source.environmentId);
  const importContextFragmentStable = useStableCallback(importContextFragment);

  // ------------------------------------------------------------------
  // Sync refs back to parent
  // ------------------------------------------------------------------
  // The effects that run on every keystroke set state only when it changes. Each needless
  // update waits behind the next key, and React throws after 50 keys typed without a gap,
  // as dictation tools and text expanders type.
  const clampComposerCursorStable = useStableCallback(() => {
    const clamped = clampCollapsedComposerCursor(prompt, composerCursor);
    if (clamped !== composerCursor) setComposerCursor(clamped);
  });
  useEffect(() => {
    if (isLiteralPendingAnswer) return;
    promptRef.current = prompt;
    clampComposerCursorStable();
  }, [clampComposerCursorStable, isLiteralPendingAnswer, prompt, promptRef]);

  useEffect(() => {
    if (composerSubmissionError === null) return;
    const nextError = getComposerPromptLengthValidationMessage(prompt);
    if (nextError !== composerSubmissionError) {
      setComposerSubmissionError(nextError);
    }
  }, [composerSubmissionError, prompt]);

  const clearProviderInputSubmissionErrorStable = useStableCallback(() => {
    if (providerInputSubmissionError !== null) setProviderInputSubmissionError(null);
  });
  useEffect(() => {
    clearProviderInputSubmissionErrorStable();
  }, [
    clearProviderInputSubmissionErrorStable,
    composerPreviewAnnotations,
    composerReviewComments,
    composerTerminalContexts,
    prompt,
    selectedModel,
    selectedPromptEffort,
    selectedProvider,
  ]);

  useEffect(() => {
    composerImagesRef.current = composerImages;
  }, [composerImages, composerImagesRef]);

  useEffect(() => {
    composerFilesRef.current = composerFiles;
  }, [composerFiles, composerFilesRef]);

  useEffect(() => {
    composerTerminalContextsRef.current = composerTerminalContexts;
  }, [composerTerminalContexts, composerTerminalContextsRef]);

  // ------------------------------------------------------------------
  // Composer menu highlight sync
  // ------------------------------------------------------------------
  useEffect(() => {
    if (!composerMenuOpen) {
      setComposerHighlightedItemId(null);
      setComposerHighlightedSearchKey(null);
      return;
    }
    const kept = composerMenuHighlightToKeep({
      items: composerMenuItems,
      highlightedItemId: composerHighlightedItemId,
      currentSearchKey: composerMenuSearchKey,
      highlightedSearchKey: composerHighlightedSearchKey,
      showsOldMatches: composerMenuShowsOldMatches,
    });
    if (kept === null) return;
    setComposerHighlightedItemId((existing) => (existing === kept.itemId ? existing : kept.itemId));
    setComposerHighlightedSearchKey((existing) =>
      existing === kept.searchKey ? existing : kept.searchKey,
    );
  }, [
    composerHighlightedItemId,
    composerHighlightedSearchKey,
    composerMenuItems,
    composerMenuOpen,
    composerMenuSearchKey,
    composerMenuShowsOldMatches,
  ]);

  const lastSyncedPendingInputRef = useRef<{
    requestId: string | null;
    questionId: string | null;
    text: string;
  } | null>(null);

  useEffect(() => {
    const nextCustomAnswer =
      activePendingProgress?.activeQuestion?.allowCustomAnswer === false
        ? undefined
        : activePendingProgress?.customAnswer;
    if (typeof nextCustomAnswer !== "string") {
      // The question is gone and the editor shows the thread draft again. The
      // ref still holds the last answer text, and Send reads the ref. Place
      // the caret at the end so the next keystroke appends, unless the draft
      // still starts with that answer: then the caret is where the user left it.
      if (lastSyncedPendingInputRef.current !== null) {
        promptRef.current = prompt;
        const answer = lastSyncedPendingInputRef.current.text.trimEnd();
        if (answer === "" || !prompt.startsWith(answer)) {
          const { cursor, trigger } = composerStateAtPromptEnd(prompt);
          setComposerCursor(cursor);
          resetComposerTrigger(trigger);
        }
      }
      lastSyncedPendingInputRef.current = null;
      return;
    }

    const nextRequestId = activePendingUserInput?.requestId ?? null;
    const nextQuestionId = activePendingProgress?.activeQuestion?.id ?? null;
    const questionChanged =
      lastSyncedPendingInputRef.current?.requestId !== nextRequestId ||
      lastSyncedPendingInputRef.current?.questionId !== nextQuestionId;
    const textChangedExternally = promptRef.current !== nextCustomAnswer;
    const words = questionDraftText(prompt);
    // Another device or window may have written a message here while the question was out of sight.
    const isOwnText =
      !words.trim() || words === questionDraftText(lastSyncedPendingInputRef.current?.text ?? "");

    lastSyncedPendingInputRef.current = {
      requestId: nextRequestId,
      questionId: nextQuestionId,
      text: nextCustomAnswer,
    };

    // Mirror the visible answer into the normal draft so every way a question
    // disappears leaves the user's text intact. When adopting the draft's words,
    // keep its chips in their original positions in the chat.
    if (questionChanged && isOwnText && words !== nextCustomAnswer) {
      setComposerDraftPrompt(composerDraftTarget, nextCustomAnswer);
    }
    if (!textChangedExternally) return;

    promptRef.current = nextCustomAnswer;
    const { cursor, trigger } = composerStateAtPromptEnd(nextCustomAnswer, isLiteralPendingAnswer);
    setComposerCursor(cursor);
    resetComposerTrigger(trigger);
    setComposerHighlightedItemId(null);
  }, [
    activePendingProgress?.customAnswer,
    activePendingProgress?.activeQuestion?.allowCustomAnswer,
    activePendingProgress?.activeQuestion?.id,
    isLiteralPendingAnswer,
    activePendingUserInput?.requestId,
    prompt,
    promptRef,
    composerDraftTarget,
    setComposerDraftPrompt,
    resetComposerTrigger,
  ]);

  // Typing drops an attached item whose chip is not in the text. The text of an open question is
  // its answer, so what was attached meanwhile (a code comment, a page element) lost its chip to
  // it, as did what the draft held before. Loading a saved draft puts missing chips back too.
  const restoreMissingChips = useStableCallback(() => {
    const draft = getComposerDraft(composerDraftTarget);
    if (!draft) return;
    const next = ensureInlineContextReferences(draft.prompt, [
      ...draft.terminalContexts.map(terminalContextReference),
      ...draft.reviewComments.map(reviewCommentContextReference),
      ...draft.previewAnnotations.map(previewAnnotationContextReference),
      ...draft.threadContexts.map(threadContextReference),
      ...draft.files.map(fileContextReference),
    ]);
    if (next !== draft.prompt) setComposerDraftPrompt(composerDraftTarget, next);
  });
  const isQuestionOpen = activePendingProgress !== null;
  useEffect(() => {
    if (!isQuestionOpen) restoreMissingChips();
  }, [composerDraftTargetKey, isQuestionOpen, restoreMissingChips]);

  // ------------------------------------------------------------------
  // Reset compositor state on thread/draft change
  // ------------------------------------------------------------------
  useEffect(() => {
    setComposerHighlightedItemId(null);
    setComposerHighlightedSearchKey(null);
    setComposerSubmissionError(null);
    setProviderInputSubmissionError(null);
    const { cursor, trigger } = composerStateAtPromptEnd(promptRef.current, isLiteralPendingAnswer);
    setComposerCursor(cursor);
    resetComposerTrigger(trigger);
    setIsDragOverComposer(false);
    setIsComposerScrollCollapsed(false);
  }, [
    draftId,
    activeThreadId,
    isLiteralPendingAnswer,
    promptRef,
    resetComposerTrigger,
    setIsComposerScrollCollapsed,
  ]);

  // ------------------------------------------------------------------
  // Footer compact layout observation
  // ------------------------------------------------------------------
  useLayoutEffect(() => {
    const composerForm = composerFormRef.current;
    if (!composerForm) return;
    const measureComposerFormWidth = () => composerForm.clientWidth;
    const measureFooterCompactness = () => {
      const composerFormWidth = measureComposerFormWidth();
      const footerCompact = shouldUseCompactComposerFooter(composerFormWidth, {
        hasWideActions: composerFooterHasWideActions,
      });
      const primaryActionsCompact =
        footerCompact &&
        shouldUseCompactComposerPrimaryActions(composerFormWidth, {
          hasWideActions: composerFooterHasWideActions,
        });
      return {
        primaryActionsCompact,
        footerCompact,
      };
    };

    const initialCompactness = measureFooterCompactness();
    setIsComposerPrimaryActionsCompact(initialCompactness.primaryActionsCompact);
    setIsComposerFooterCompact(initialCompactness.footerCompact);
    return observeResize(composerForm, () => {
      const nextCompactness = measureFooterCompactness();
      setIsComposerPrimaryActionsCompact((previous) =>
        previous === nextCompactness.primaryActionsCompact
          ? previous
          : nextCompactness.primaryActionsCompact,
      );
      setIsComposerFooterCompact((previous) =>
        previous === nextCompactness.footerCompact ? previous : nextCompactness.footerCompact,
      );
    });
  }, [
    activeThreadId,
    composerFooterActionLayoutKey,
    composerFooterHasWideActions,
    isComposerApprovalState,
    isComposerCollapsedMobile,
  ]);

  // Every window that shows a draft has a message box, also a chat's own window.
  useEffect(() => void startUnsentAttachments(), []);

  // ------------------------------------------------------------------
  // Image persist effect
  // ------------------------------------------------------------------
  useEffect(() => {
    // A picture is saved even when another chat is opened while it is being read: this effect does
    // not run again for a draft that is not on screen. A changed draft has its own run.
    const replaced = () => getComposerDraft(attachmentDraftTarget)?.images !== composerImages;
    void (async () => {
      if (composerImages.length === 0) {
        clearComposerDraftPersistedAttachments(attachmentDraftTarget);
        return;
      }
      const getPersistedAttachmentsForThread = () =>
        getComposerDraft(attachmentDraftTarget)?.persistedAttachments ?? [];
      try {
        const currentPersistedAttachments = getPersistedAttachmentsForThread();
        const serialized = await serializeComposerImages(
          composerImages,
          currentPersistedAttachments,
        );
        if (replaced()) return;
        syncComposerDraftPersistedAttachments(attachmentDraftTarget, serialized);
      } catch {
        const currentImageIds = new Set(composerImages.map((image) => image.id));
        const fallbackPersistedAttachments = getPersistedAttachmentsForThread();
        const fallbackPersistedIds: Array<string> = [];
        for (const attachment of fallbackPersistedAttachments) {
          if (currentImageIds.has(attachment.id)) {
            fallbackPersistedIds.push(attachment.id);
          }
        }
        const fallbackPersistedIdSet = new Set(fallbackPersistedIds);
        const fallbackAttachments = fallbackPersistedAttachments.filter((attachment) =>
          fallbackPersistedIdSet.has(attachment.id),
        );
        if (replaced()) return;
        syncComposerDraftPersistedAttachments(attachmentDraftTarget, fallbackAttachments);
      }
    })();
  }, [
    attachmentDraftTarget,
    clearComposerDraftPersistedAttachments,
    composerImages,
    getComposerDraft,
    syncComposerDraftPersistedAttachments,
  ]);

  // ------------------------------------------------------------------
  // Callbacks: prompt change
  // ------------------------------------------------------------------
  const expandComposerForEditorChange = () => {
    // Editor changes win over the momentum tail of the active scroll gesture.
    suppressActiveComposerScrollGesture(
      composerScrollGestureRef.current,
      window.performance.now(),
      COMPOSER_SCROLL_GESTURE_RESET_MS,
    );
    setIsComposerScrollCollapsed(false);
  };
  const expandComposerForEditorChangeStable = useStableCallback(expandComposerForEditorChange);

  /**
   * Payloads for chips the prompt no longer references. History undo restores the
   * reference text but knows nothing about the draft records behind it, so a delete keeps its
   * payload here and an undo puts it back rather than leaving a dangling chip.
   */
  const removedContextPayloadsRef = useRef<{
    terminals: Map<string, TerminalContextDraft>;
    reviewComments: Map<string, ReviewCommentContext>;
    threads: Map<string, ThreadContextRecord>;
  }>({ terminals: new Map(), reviewComments: new Map(), threads: new Map() });
  const removedAttachmentContextPayloadsRef = useRef<RetainedAttachmentContextPayloads>({
    files: new Map(),
    images: new Map(),
    previewAnnotations: new Map(),
  });

  const restoreImages = (images: ReadonlyArray<ComposerImageAttachment>) => {
    if (!images.length) return;
    addComposerDraftImages(
      attachmentDraftTarget,
      // Removing an image revokes its preview.
      images.map((image) => ({
        ...image,
        previewUrl: image.file ? URL.createObjectURL(image.file) : image.previewUrl,
      })),
      { allowDuplicates: true },
    );
  };
  // Inverse steps share their batch with the original. Keep uploads until undo
  // gives them back to the draft, the draft is sent/stashed/retargeted, or the
  // composer is evicted (not just hidden).
  const removedBatches = useRef(
    new Map<ComposerAttachmentIds, Pick<ComposerThreadDraftState, "images" | "files">>(),
  );
  const releaseRemovedBatches = useCallback(() => {
    const batches = removedBatches.current;
    if (batches.size === 0) return;
    const removed = [...batches.values()];
    batches.clear();
    for (const { images, files } of removed) releaseDraftAttachments([...images, ...files]);
  }, []);
  useInsertionEffect(() => {
    const batches = removedBatches.current;
    return () => {
      if (batches.size === 0) return;
      const removed = [...batches.values()];
      batches.clear();
      queueMicrotask(() => {
        for (const { images, files } of removed) releaseDraftAttachments([...images, ...files]);
      });
    };
  }, [attachmentTargetKey]);
  const onAttachmentHistory = useStableCallback(({ batch, remove }: AttachmentStep) => {
    if (remove) {
      const draft = getComposerDraft(attachmentDraftTarget);
      if (!draft) return;
      const images = new Set(batch.imageIds);
      const files = new Set(batch.fileIds);
      removedBatches.current.set(batch, {
        images: draft.images.filter((image) => images.has(image.id)),
        files: draft.files.filter((file) => files.has(file.id)),
      });
      removeComposerDraftAttachments(attachmentDraftTarget, batch);
      return;
    }
    const saved = removedBatches.current.get(batch);
    if (!saved) return;
    removedBatches.current.delete(batch);
    restoreImages(saved.images);
    if (saved.files.length)
      addComposerDraftFiles(attachmentDraftTarget, saved.files, {
        allowDuplicates: true,
        appendReference: false,
      });
  });

  const onPromptChange = (
    nextPrompt: string,
    nextCursor: number,
    expandedCursor: number,
    cursorAdjacentToMention: boolean,
    contextIds: string[],
  ) => {
    expandComposerForEditorChange();
    if (activePendingProgress?.activeQuestion && pendingUserInputs.length > 0) {
      if (activePendingProgress.activeQuestion.allowCustomAnswer === false) return;
      setComposerCursor(nextCursor);
      setComposerTrigger(
        cursorAdjacentToMention ? null : detectComposerTrigger(nextPrompt, expandedCursor),
      );
      onChangeActivePendingUserInputCustomAnswer(
        activePendingProgress.activeQuestion.id,
        nextPrompt,
        nextCursor,
        expandedCursor,
        cursorAdjacentToMention,
      );
      return;
    }
    if (promptRef.current === nextPrompt) {
      setComposerCursor(nextCursor);
      setComposerTrigger(
        cursorAdjacentToMention ? null : detectComposerTrigger(nextPrompt, expandedCursor),
      );
      return;
    }
    onTypingGuardDraftChange();
    const previousPrompt = promptRef.current;
    promptRef.current = nextPrompt;
    setPrompt(nextPrompt);
    // Any edit ends browsing, even one later undone by hand: typing a
    // character and deleting it leaves the text equal to the recall, and
    // ArrowDown must move the caret then, not clear the composer.
    if (promptHistoryPositionRef.current?.recalled !== nextPrompt) {
      promptHistoryPositionRef.current = null;
    }
    setComposerCursor(nextCursor);
    setComposerTrigger(
      cursorAdjacentToMention ? null : detectComposerTrigger(nextPrompt, expandedCursor),
    );
    if (
      contextIds.length === 0 &&
      composerTerminalContexts.length === 0 &&
      composerThreadContexts.length === 0 &&
      composerReviewComments.length === 0 &&
      composerPreviewAnnotations.length === 0 &&
      composerFiles.length === 0 &&
      composerImages.length === 0
    ) {
      return;
    }
    const referenced = new Set(contextIds);
    const retained = removedContextPayloadsRef.current;

    // An undone delete brings the reference back; restore the payload it points at.
    const liveTerminalIds = new Set<string>(
      composerTerminalContexts.map((context) => terminalContextReference(context).contextId),
    );
    const restoredTerminals = [...referenced].flatMap((contextId) => {
      if (liveTerminalIds.has(contextId)) return [];
      const context = retained.terminals.get(contextId);
      return context ? [context] : [];
    });
    const nextTerminals = [
      ...composerTerminalContexts.filter((context) =>
        referenced.has(terminalContextReference(context).contextId),
      ),
      ...restoredTerminals,
    ];
    for (const context of composerTerminalContexts) {
      const contextId = terminalContextReference(context).contextId;
      if (!referenced.has(contextId)) retained.terminals.set(contextId, context);
    }
    if (nextTerminals.length !== composerTerminalContexts.length || restoredTerminals.length > 0) {
      setComposerDraftTerminalContexts(composerDraftTarget, nextTerminals);
    }

    const liveThreadIds = new Set<string>(composerThreadContexts.map((record) => record.contextId));
    const restoredThreads = [...referenced].flatMap((contextId) => {
      if (liveThreadIds.has(contextId)) return [];
      const record = retained.threads.get(contextId);
      return record ? [record] : [];
    });
    const nextThreads = [
      ...composerThreadContexts.filter((record) => referenced.has(record.contextId)),
      ...restoredThreads,
    ];
    for (const record of composerThreadContexts) {
      if (!referenced.has(record.contextId)) retained.threads.set(record.contextId, record);
    }
    if (nextThreads.length !== composerThreadContexts.length || restoredThreads.length > 0) {
      setComposerDraftThreadContexts(composerDraftTarget, nextThreads);
    }

    for (const comment of composerReviewComments) {
      const contextId = reviewCommentContextId(comment.id);
      if (!referenced.has(contextId)) {
        retained.reviewComments.set(contextId, comment);
        removeComposerDraftReviewComment(composerDraftTarget, comment.id);
      }
    }
    const liveReviewIds = new Set<string>(
      composerReviewComments.map((comment) => reviewCommentContextId(comment.id)),
    );
    for (const contextId of referenced) {
      if (liveReviewIds.has(contextId)) continue;
      const comment = retained.reviewComments.get(contextId);
      if (comment) {
        addComposerDraftReviewComment(composerDraftTarget, comment, { appendReference: false });
      }
    }

    // The transaction may have just moved a whole batch in or out of the draft.
    const live = getComposerDraft(attachmentDraftTarget);
    const attachmentChanges = reconcileAttachmentContextReferences({
      previousContextIds: new Set(
        live?.images.length ? collectInlineContextIds(previousPrompt) : [],
      ),
      referencedContextIds: referenced,
      files: live?.files ?? [],
      images: live?.images ?? [],
      previewAnnotations: composerPreviewAnnotations,
      retained: removedAttachmentContextPayloadsRef.current,
    });
    for (const annotationId of attachmentChanges.annotationIdsToRemove) {
      // Keep the upload queue entry alive: undo restores the image that owns it.
      removeComposerDraftPreviewAnnotation(composerDraftTarget, annotationId);
    }
    for (const restored of attachmentChanges.annotationsToRestore) {
      if (restored.image) addComposerDraftImages(attachmentDraftTarget, [restored.image]);
      addComposerDraftPreviewAnnotation(composerDraftTarget, restored.annotation, {
        appendReference: false,
      });
    }
    for (const fileId of attachmentChanges.filesToRemove) {
      // The retained File and upload are still sendable if the editor restores the chip.
      removeComposerDraftFile(attachmentDraftTarget, fileId);
    }
    if (attachmentChanges.filesToRestore.length > 0) {
      addComposerDraftFiles(attachmentDraftTarget, attachmentChanges.filesToRestore);
    }
    for (const imageId of attachmentChanges.imagesToRemove) {
      // As with annotations, the upload stays: undo brings back the picture that owns it.
      removeComposerDraftImage(attachmentDraftTarget, imageId);
    }
    restoreImages(attachmentChanges.imagesToRestore);
  };
  const onPromptChangeStable = useStableCallback(onPromptChange);

  // ------------------------------------------------------------------
  // Callbacks: prompt replacement / menu
  // ------------------------------------------------------------------
  // The parent can reuse its composer ref for another chat before the next paint.
  useLayoutEffect(
    () => () => {
      const pending = replacementFocusRef.current;
      if (pending?.target === attachmentTargetKey) {
        window.cancelAnimationFrame(pending.frame);
        replacementFocusRef.current = null;
      }
    },
    [attachmentTargetKey],
  );

  // A paste and its new file chip can both request focus before the next paint.
  const scheduleReplacementFocus = (focus: () => void) => {
    if (replacementFocusRef.current !== null)
      window.cancelAnimationFrame(replacementFocusRef.current.frame);
    const focused = document.activeElement;
    const frame = window.requestAnimationFrame(() => {
      replacementFocusRef.current = null;
      // The user may already have focused search or another control.
      if (document.activeElement === focused || document.activeElement === document.body) focus();
    });
    replacementFocusRef.current = { target: attachmentTargetKey, frame };
  };

  const applyPromptReplacement = (
    rangeStart: number,
    rangeEnd: number,
    replacement: string,
    options?: {
      expectedText?: string;
      expandedCursorAfterReplace?: number;
      focusEditorAfterReplace?: boolean;
      citationComment?: {
        start: number;
        sourceAnchor: AssistantCitationSourceAnchor;
        insertedSpaces: ComposerCitationCommentRequest["insertedSpaces"];
      };
    },
  ): boolean => {
    if (
      activePendingUserInput &&
      activePendingProgress?.activeQuestion?.allowCustomAnswer === false
    ) {
      return false;
    }
    const currentText = promptRef.current;
    const safeStart = Math.max(0, Math.min(currentText.length, rangeStart));
    const safeEnd = Math.max(safeStart, Math.min(currentText.length, rangeEnd));
    if (
      options?.expectedText !== undefined &&
      currentText.slice(safeStart, safeEnd) !== options.expectedText
    ) {
      return false;
    }
    const next = replaceTextRange(promptRef.current, rangeStart, rangeEnd, replacement);
    const nextCursor = collapseExpandedComposerCursor(
      next.text,
      options?.expandedCursorAfterReplace ?? next.cursor,
      isLiteralPendingAnswer,
    );
    const nextExpandedCursor = expandCollapsedComposerCursor(
      next.text,
      nextCursor,
      isLiteralPendingAnswer,
    );
    if (options?.citationComment) {
      composerEditorRef.current?.requestCitationComment({
        previousValue: currentText,
        value: next.text,
        citationStart: options.citationComment.start,
        sourceAnchor: options.citationComment.sourceAnchor,
        insertedSpaces: options.citationComment.insertedSpaces,
      });
    }
    promptRef.current = next.text;
    const activePendingQuestion = activePendingProgress?.activeQuestion;
    if (activePendingQuestion && activePendingUserInput) {
      onChangeActivePendingUserInputCustomAnswer(
        activePendingQuestion.id,
        next.text,
        nextCursor,
        nextExpandedCursor,
        isLiteralPendingAnswer,
      );
    } else {
      setPrompt(next.text);
      onTypingGuardDraftChange();
    }
    setComposerCursor(nextCursor);
    setComposerTrigger(
      isLiteralPendingAnswer ? null : detectComposerTrigger(next.text, nextExpandedCursor),
    );
    if (options?.focusEditorAfterReplace !== false) {
      scheduleReplacementFocus(() => {
        // Type-to-focus routes only the first key through here; once the
        // controlled update focuses the editor, later keys land natively.
        // Skip the deferred caret placement when the draft has moved on,
        // or it drags the caret back behind what was typed since.
        if (promptRef.current !== next.text) return;
        composerEditorRef.current?.focusAt(nextCursor);
      });
    }
    return true;
  };
  const applyPromptReplacementStable = useStableCallback(applyPromptReplacement);

  const readComposerSnapshot = (): {
    value: string;
    cursor: number;
    expandedCursor: number;
    contextIds: string[];
  } => {
    const editorSnapshot = composerEditorRef.current?.readSnapshot();
    if (editorSnapshot) {
      return editorSnapshot;
    }
    return {
      value: promptRef.current,
      cursor: composerCursor,
      expandedCursor: expandCollapsedComposerCursor(
        promptRef.current,
        composerCursor,
        isLiteralPendingAnswer,
      ),
      contextIds: isLiteralPendingAnswer ? [] : collectInlineContextIds(promptRef.current),
    };
  };
  const readComposerSnapshotStable = useStableCallback(readComposerSnapshot);
  const openAttachmentPickerStable = useStableCallback(() => attachmentInputRef.current?.click());
  const openAddSecretStable = useStableCallback(() => {
    const snapshot = readComposerSnapshot();
    setAddingSecret({
      targetKey: composerDraftTargetKey,
      prompt: snapshot.value,
      at: snapshot.expandedCursor,
    });
  });

  const resolveActiveComposerTrigger = (): {
    snapshot: { value: string; cursor: number; expandedCursor: number };
    trigger: ComposerTrigger | null;
  } => {
    const snapshot = readComposerSnapshot();
    return {
      snapshot,
      trigger: isLiteralPendingAnswer
        ? null
        : resolveComposerTrigger(detectComposerTrigger(snapshot.value, snapshot.expandedCursor)),
    };
  };

  const { onUsageLimitsCommand, onOpenWrapped, onForkLatest } = props;
  const onSelectComposerItem = (item: ComposerCommandItem) => {
    if (composerSelectLockRef.current) return;
    composerSelectLockRef.current = true;
    window.requestAnimationFrame(() => {
      composerSelectLockRef.current = false;
    });
    const { snapshot, trigger } = resolveActiveComposerTrigger();
    if (!trigger) return;
    if (item.type === "model") {
      if (trigger.kind !== "path") return;
      const replacement = `${formatModelLink(item.instanceId, item.model, item.label)} `;
      const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
        snapshot.value,
        trigger.rangeEnd,
        replacement,
      );
      const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, replacement, {
        expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
      });
      if (applied) {
        setComposerHighlightedItemId(null);
      }
      return;
    }
    if (item.type === "path") {
      if (!isPathSuggestionCurrent(item.searchTarget, trigger, environmentId, gitCwd)) return;
      const replacement = `${serializeComposerFileLink(item.path)} `;
      const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
        snapshot.value,
        trigger.rangeEnd,
        replacement,
      );
      const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, replacement, {
        expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
      });
      if (applied) {
        const workspaceKey = composerPathWorkspaceKey(environmentId, gitCwd);
        if (workspaceKey) setRecentComposerPaths(recordRecentComposerPath(workspaceKey, item.path));
        setComposerHighlightedItemId(null);
      }
      return;
    }
    if (item.type === "slash-command") {
      if (item.command === "model") {
        const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
          expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
          focusEditorAfterReplace: false,
        });
        if (applied) {
          setRecentComposerCommands(
            recordRecentComposerCommand(composerBuiltInSlashRecencyKey(item.command)),
          );
          setComposerHighlightedItemId(null);
          setIsComposerModelPickerOpen(true);
        }
        return;
      }
      if (item.command === "secret") {
        const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
          expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
          focusEditorAfterReplace: false,
        });
        if (applied) {
          setRecentComposerCommands(
            recordRecentComposerCommand(composerBuiltInSlashRecencyKey(item.command)),
          );
          setComposerHighlightedItemId(null);
          setAddingSecret({
            targetKey: composerDraftTargetKey,
            prompt: promptRef.current,
            at: trigger.rangeStart,
          });
        }
        return;
      }
      if (item.command === "fork") {
        const currentTargetKey = composerDraftTargetKey;
        const expectedText = snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd);
        const clearCommand = () => {
          if (
            composerDraftTargetKeyRef.current !== currentTargetKey ||
            promptRef.current !== snapshot.value
          ) {
            return false;
          }
          const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
            expectedText,
          });
          if (applied) {
            setRecentComposerCommands(
              recordRecentComposerCommand(composerBuiltInSlashRecencyKey(item.command)),
            );
            setComposerHighlightedItemId(null);
          }
          return applied;
        };
        void onForkLatest?.(clearCommand);
        return;
      }
      if (item.command === "wrapped") {
        const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
          expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
          focusEditorAfterReplace: false,
        });
        if (applied) {
          setRecentComposerCommands(
            recordRecentComposerCommand(composerBuiltInSlashRecencyKey(item.command)),
          );
          setComposerHighlightedItemId(null);
          onOpenWrapped?.();
        }
        return;
      }
      if (item.command === "workflow") {
        const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
          expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
        });
        if (applied) {
          setRecentComposerCommands(
            recordRecentComposerCommand(composerBuiltInSlashRecencyKey(item.command)),
          );
          setComposerHighlightedItemId(null);
          openComposerWorkflowPicker(workflowTargetKey);
        }
        return;
      }
      if (item.command === DEBUG_COMMAND.name) {
        const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "/debug ", {
          expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
        });
        if (applied) {
          setRecentComposerCommands(
            recordRecentComposerCommand(composerBuiltInSlashRecencyKey(item.command)),
          );
          setComposerHighlightedItemId(null);
        }
        return;
      }
      if (!planModeUiEnabled) return;
      void handleInteractionModeChange(item.command === "plan" ? "plan" : "default");
      const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
        expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
      });
      if (applied) {
        setRecentComposerCommands(
          recordRecentComposerCommand(composerBuiltInSlashRecencyKey(item.command)),
        );
        setComposerHighlightedItemId(null);
      }
      return;
    }
    if (item.type === "provider-slash-command") {
      if (item.command.name === USAGE_LIMITS_COMMAND.name && onUsageLimitsCommand) {
        const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
          expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
          focusEditorAfterReplace: false,
        });
        if (applied) {
          setRecentComposerCommands(
            recordRecentComposerCommand(composerProviderSlashRecencyKey(item.command.name)),
          );
          setComposerHighlightedItemId(null);
          onUsageLimitsCommand();
        }
        return;
      }
      const replacement = `/${item.command.name} `;
      const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
        snapshot.value,
        trigger.rangeEnd,
        replacement,
      );
      const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, replacement, {
        expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
      });
      if (applied) {
        setRecentComposerCommands(
          recordRecentComposerCommand(composerProviderSlashRecencyKey(item.command.name)),
        );
        setComposerHighlightedItemId(null);
      }
      return;
    }
    if (item.type === "skill") {
      const replacement = `$${item.skill.name} `;
      const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
        snapshot.value,
        trigger.rangeEnd,
        replacement,
      );
      const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, replacement, {
        expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
      });
      if (applied) {
        setRecentComposerCommands(
          recordRecentComposerCommand(composerSkillRecencyKey(item.skill.name)),
        );
        setComposerHighlightedItemId(null);
      }
      return;
    }
    if (item.type === "pull-request") {
      if (
        trigger.kind !== "pull-request" ||
        !composerMenuItemsRef.current.some((candidate) => candidate.id === item.id)
      ) {
        return;
      }
      const comment = buildPullRequestReferenceContext(item.pullRequest);
      const replacement = `${formatInlineContextReference(
        reviewCommentContextReference(comment),
      )} `;
      const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
        snapshot.value,
        trigger.rangeEnd,
        replacement,
      );
      const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, replacement, {
        expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
      });
      if (applied) {
        addComposerDraftReviewComment(composerDraftTarget, comment, {
          appendReference: false,
        });
        setComposerHighlightedItemId(null);
      }
      return;
    }
    if (item.type === "workflow") {
      if (trigger.kind !== "path") return;
      const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
        snapshot.value,
        trigger.rangeEnd,
        "",
      );
      const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, "", {
        expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
      });
      if (applied) {
        setComposerWorkflow(workflowTargetKey, {
          workflowId: item.workflowId,
          name: item.label,
          updatedAt: item.updatedAt,
        });
        setComposerHighlightedItemId(null);
      }
      return;
    }
    if (item.type === "thread") {
      if (trigger.kind !== "path" && trigger.kind !== "chat") return;
      if (item.thread.environmentId !== environmentId) {
        // This agent can't read another machine's chat, so its transcript goes along instead.
        const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
          snapshot.value,
          trigger.rangeEnd,
          "",
        );
        const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, "", {
          expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
        });
        if (applied) {
          const targetKey = attachmentTargetKey;
          void importDroppedThreadRef.current?.(
            item.thread,
            () => attachmentTargetKeyRef.current === targetKey,
          );
          setComposerHighlightedItemId(null);
        }
        return;
      }
      const record = threadContextRecord(
        item.thread,
        readThreadShell(item.thread)?.title ?? item.label,
      );
      const replacement = `${formatInlineContextReference(threadContextReference(record))} `;
      const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
        snapshot.value,
        trigger.rangeEnd,
        replacement,
      );
      const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, replacement, {
        expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
      });
      if (applied) {
        addComposerDraftThreadContexts(attachmentDraftTarget, [record], {
          appendReference: false,
        });
        setComposerHighlightedItemId(null);
      }
      return;
    }
  };
  const onSelectComposerItemStable = useStableCallback(onSelectComposerItem);

  const awaitMenuPick = useAwaitedMenuPick({
    searchKey: composerMenuSearchKey,
    isLoading: isComposerMenuLoading,
    pick: () => {
      const item = activeComposerMenuItemRef.current ?? composerMenuItemsRef.current[0];
      if (item) onSelectComposerItem(item);
      return item !== undefined;
    },
  });
  /** Whether the matches for the typed file or chat are still to come. */
  const awaitsMenuMatches = (trigger: ComposerTrigger, item: ComposerCommandItem | undefined) =>
    (trigger.kind === "path" || trigger.kind === "chat") &&
    trigger.query.trim().length > 0 &&
    (isComposerMenuLoading || menuSearchKeyFor(trigger) !== composerMenuSearchKey) &&
    (item === undefined ||
      (trigger.kind === "chat" &&
        (composerMenuShowsOldMatches || menuSearchKeyFor(trigger) !== composerMenuSearchKey)) ||
      (item.type === "path" &&
        !isPathSuggestionCurrent(item.searchTarget, trigger, environmentId, gitCwd)));

  const onComposerMenuItemHighlighted = (itemId: string | null) => {
    setComposerHighlightedItemId(itemId);
    setComposerHighlightedSearchKey(composerMenuSearchKey);
  };
  const onComposerMenuItemHighlightedStable = useStableCallback(onComposerMenuItemHighlighted);

  const nudgeComposerMenuHighlight = (key: "ArrowDown" | "ArrowUp") => {
    if (composerMenuItems.length === 0) return;
    const highlightedIndex = composerMenuItems.findIndex(
      (item) => item.id === activeComposerMenuItem?.id,
    );
    const normalizedIndex = highlightedIndex >= 0 ? highlightedIndex : key === "ArrowDown" ? -1 : 0;
    const offset = key === "ArrowDown" ? 1 : -1;
    const nextIndex =
      (normalizedIndex + offset + composerMenuItems.length) % composerMenuItems.length;
    onComposerMenuItemHighlighted(composerMenuItems[nextIndex]?.id ?? null);
  };

  const blurMobileComposerAfterSend = () => {
    if (!isSoftwareKeyboardOpen) return;
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
      composerBlurFrameRef.current = null;
    }
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement) {
      activeElement.blur();
    }
    setIsComposerFocused(false);
  };

  const shouldBlurMobileComposerOnSubmit = () => {
    if (!isSoftwareKeyboardOpen) return false;
    if (
      isSendBusy ||
      isSendDisabled ||
      isConnecting ||
      noProviderAvailable ||
      environmentUnavailable !== null ||
      phase === "running"
    ) {
      return false;
    }
    if (activePendingProgress) {
      return activePendingProgress.isLastQuestion && Boolean(activePendingResolvedAnswers);
    }
    return showPlanFollowUpPrompt || composerSendState.hasSendableContent;
  };

  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const composerTopDrawerScopeKey = composerTargetKey(routeThreadRef);
  const [sendClearGhost, setSendClearGhost] = useState<{
    readonly id: number;
    readonly scopeKey: string;
    readonly text: string;
  } | null>(null);
  const heldSendRef = useRef<HeldSend<
    readonly [ComposerDispatchMode | undefined, ComposerSubmissionIntent | undefined]
  > | null>(null);
  // The last paste while its pictures are still being read: nothing of it is in the text yet.
  const pendingPasteRef = useRef<{
    insertion: ComposerAttachmentInsertion;
    targetKey: string;
    imageIds: ReadonlySet<string>;
    onUndone?: () => void;
  } | null>(null);
  /** Undo right after such a paste gives up the paste, not the edit before it. */
  const undoPendingPaste = (): boolean => {
    const paste = pendingPasteRef.current;
    pendingPasteRef.current = null;
    if (!paste?.insertion.isUntouched()) return false;
    if (removePreparingComposerImages(paste.targetKey, paste.imageIds).size === 0) return false;
    paste.onUndone?.();
    heldSendRef.current = null;
    return true;
  };
  const undoPendingPasteStable = useStableCallback(undoPendingPaste);
  const submitComposer = (
    event?: { preventDefault: () => void },
    dispatchMode?: ComposerDispatchMode,
    submissionIntent?: ComposerSubmissionIntent,
  ) => {
    if (
      noProviderAvailable ||
      isSendDisabled ||
      (!scopesPending && !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
    ) {
      event?.preventDefault();
      // The grey button tells the reason only to a mouse over it; Enter must not do nothing unsaid.
      const reason = sendDisabledReason ?? sendUnavailableReason;
      if (reason !== null && composerSendState.hasSendableContent) {
        toastManager.add({
          id: "composer-send-disabled",
          type: "info",
          title: "Message still in the composer",
          description: reason,
        });
      }
      return;
    }
    const warning = composerEditorRef.current?.pendingInputWarning();
    if (warning) {
      event?.preventDefault();
      toastManager.add({ id: "composer-input-pending", type: "info", title: warning });
      return;
    }
    // A send may wait for a picture or for the message before it, and a message that changed
    // meanwhile stays unsent.
    composerEditorRef.current?.keepWordsAsTyped();
    // A send while a pasted image is still compressing would strand that
    // image: the turn snapshot wouldn't include it, and it would surface
    // in the *next* draft instead.
    if (activeThreadId && countPreparingComposerImages(attachmentTargetKey) > 0) {
      event?.preventDefault();
      holdSend(heldSendRef, {
        targetKey: attachmentTargetKey,
        prompt: activePendingProgress?.customAnswer ?? promptRef.current,
        args: [dispatchMode, submissionIntent],
      });
      return;
    }
    // A pasted chip's bytes arrive over the network, so the same hazard applies for longer:
    // sending now would snapshot a chip with no attachment behind it.
    if (pendingDraftWork.has(attachmentTargetKey)) {
      event?.preventDefault();
      toastManager.add({
        type: "info",
        title: "Still bringing attached context into this message.",
        description: "Send again once its chip resolves.",
      });
      return;
    }
    if (pendingWorkflow && workflowsBeta && !activePendingProgress) {
      event?.preventDefault();
      const problem = composerWorkflowProblem(composerDraftTarget, pendingWorkflow.name);
      setComposerSubmissionError(problem);
      if (problem) return;
      void startComposerWorkflow({
        targetKey: workflowTargetKey,
        target: composerDraftTarget,
        chatThreadId:
          _isServerThread && typeof composerDraftTarget !== "string"
            ? composerDraftTarget.threadId
            : null,
      });
      return;
    }
    const outgoingPromptText = activePendingProgress
      ? activePendingProgress.customAnswer
      : promptRef.current;
    const submission = submitComposerDraft({
      prompt: promptRef.current,
      submissionTarget: activePendingProgress ? "pending-user-input" : "provider-turn",
      event,
      onSend: (sendEvent) => {
        // ChatView reports its final composed-input preflight through the
        // composer handle before its first asynchronous send step.
        providerInputRejectedRef.current = false;
        onSend(
          sendEvent,
          dispatchMode ??
            resolveComposerDispatchMode({
              running: followUpRunning,
              alternateModifier: false,
              activeTurnDefault: followUpBehavior,
              canSteer: canSteer && !isCompacting,
            }),
          submissionIntent,
        );
        return !providerInputRejectedRef.current;
      },
    });
    setComposerSubmissionError(submission.validationMessage);
    if (!submission.didDispatch) return;
    releaseRemovedBatches();
    if (!prefersReducedMotion && !privacyMode && outgoingPromptText.trim().length > 0) {
      setSendClearGhost((current) => ({
        id: (current?.id ?? 0) + 1,
        scopeKey: composerTopDrawerScopeKey,
        text: promptWithVisibleLabels(
          outgoingPromptText,
          composerThreadContexts,
          false,
          false,
          gitCwd ?? undefined,
        ),
      }));
    }
    onTypingGuardSend();
    if (shouldBlurMobileComposerOnSubmit()) {
      blurMobileComposerAfterSend();
    }
  };
  const submitComposerStable = useStableCallback(submitComposer);
  useSendOncePrepared({
    held: heldSendRef,
    targetKey: attachmentTargetKey,
    isPreparing: preparingImages.length > 0,
    readPrompt: () => activePendingProgress?.customAnswer ?? promptRef.current,
    send: ([dispatchMode, submissionIntent]) =>
      submitComposer(undefined, dispatchMode, submissionIntent),
  });
  const handleSubmitMessage = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    submitComposer(
      event,
      resolveComposerDispatchMode({
        running: followUpRunning,
        alternateModifier: event.metaKey || event.ctrlKey,
        activeTurnDefault: followUpBehavior,
        canSteer: canSteer && !isCompacting,
      }),
    );
  };
  const handleSubmitMessageStable = useStableCallback(handleSubmitMessage);
  const submitCitationAndSend = () => {
    submitComposer(
      undefined,
      resolveComposerDispatchMode({
        running: followUpRunning,
        alternateModifier: false,
        activeTurnDefault: followUpBehavior,
        canSteer: canSteer && !isCompacting,
      }),
    );
  };
  const submitCitationAndSendStable = useStableCallback(submitCitationAndSend);
  // A question or approval took the editor while a citation comment was
  // unsaved. Keep the comment in the prompt that comes back afterward.
  const saveCitationDraftToPrompt = (replacedValue: string, savedValue: string) => {
    if (replacedValue !== prompt) return;
    if (promptRef.current === replacedValue) promptRef.current = savedValue;
    setPrompt(savedValue);
  };
  const saveCitationDraftToPromptStable = useStableCallback(saveCitationDraftToPrompt);
  const compactThreadContext = () => {
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      compactDisabled ||
      noProviderAvailable ||
      activePendingApproval !== null ||
      pendingUserInputs.length > 0 ||
      phase === "running" ||
      isSendBusy ||
      isConnecting ||
      !activeThreadId
    ) {
      return;
    }
    onCompactContext();
  };
  const compactThreadContextStable = useStableCallback(compactThreadContext);
  const expandMobileComposer = () => {
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
      composerBlurFrameRef.current = null;
    }
    if (mobileComposerExpandFrameRef.current !== null) {
      window.cancelAnimationFrame(mobileComposerExpandFrameRef.current);
    }
    if (mobileComposerExpandReleaseFrameRef.current !== null) {
      window.cancelAnimationFrame(mobileComposerExpandReleaseFrameRef.current);
    }
    mobileComposerExpandInFlightRef.current = true;
    setIsComposerFocused(true);
    mobileComposerExpandFrameRef.current = window.requestAnimationFrame(() => {
      mobileComposerExpandFrameRef.current = null;
      if (!document.activeElement?.closest("[data-composer-stash-drawer]")) {
        composerEditorRef.current?.focusAtEnd();
      }
      mobileComposerExpandReleaseFrameRef.current = window.requestAnimationFrame(() => {
        mobileComposerExpandReleaseFrameRef.current = null;
        mobileComposerExpandInFlightRef.current = false;
      });
    });
  };
  const expandMobileComposerStable = useStableCallback(expandMobileComposer);

  // ------------------------------------------------------------------
  // Prompt history (ArrowUp / ArrowDown)
  // ------------------------------------------------------------------
  // The composer persists across threads. A recall from thread A must not
  // be treated as active in thread B, where the text-match fallback could
  // otherwise turn B's own draft into a browsing position.
  const promptHistoryTargetKey = composerTargetKey(composerDraftTarget);
  useEffect(() => {
    promptHistoryPositionRef.current = null;
  }, [promptHistoryTargetKey]);

  const replacePromptFromHistory = (
    nextPrompt: string,
    mentions?: ComposerPromptHistoryMentions,
  ) => {
    promptRef.current = nextPrompt;
    setComposerDraftPrompt(composerDraftTarget, nextPrompt);
    // A recalled thread chip needs its record in the draft to resolve.
    if (mentions) setComposerDraftThreadContexts(composerDraftTarget, mentions);
    setComposerCursor(collapseExpandedComposerCursor(nextPrompt, nextPrompt.length));
    setComposerTrigger(null);
    setComposerHighlightedItemId(null);
  };

  // A queued edit or a question can disappear while the dialog is open. Never apply the
  // choice to the draft underneath. Scheduling a new chat can itself create its thread.
  const dialogTarget =
    questionAttachmentTarget ??
    (isEditingQueuedMessage ? composerDraftTargetKey : composerTopDrawerScopeKey);
  const [composerDialog, setComposerDialog] = useState<
    | { kind: "history"; target: string; entries: ReadonlyArray<ComposerPromptHistoryEntry> }
    | { kind: "schedule"; target: string }
    | null
  >(null);
  if (composerDialog && composerDialog.target !== dialogTarget) setComposerDialog(null);
  // A schedule can finish after another dialog has opened.
  const closeComposerDialog = () =>
    setComposerDialog((open) => (open === composerDialog ? null : open));
  const openScheduleMessageStable = useStableCallback(() =>
    setComposerDialog({ kind: "schedule", target: dialogTarget }),
  );
  const openEarlierPromptsStable = useStableCallback(() =>
    setComposerDialog({
      kind: "history",
      target: dialogTarget,
      entries: buildComposerPromptHistoryEntries(readPromptHistoryMessages()),
    }),
  );
  const earlierPrompts = composerDialog?.kind === "history" ? composerDialog.entries : null;
  const useEarlierPromptStable = useStableCallback((picked: string) => {
    promptHistoryPositionRef.current = null;
    const mentions = earlierPrompts?.find((entry) => entry.prompt === picked)?.mentions ?? [];
    const nextPrompt = insertEarlierPrompt(promptRef.current, picked);
    // While a question is open the box shows its answer. Text put into the chat's draft then is
    // out of sight, and the next keystroke replaces it.
    if (activePendingProgress === null) {
      replacePromptFromHistory(nextPrompt);
    } else if (!applyPromptReplacement(0, promptRef.current.length, nextPrompt)) {
      toastManager.add({
        type: "info",
        title: "This question can't take a written answer.",
        description: "Answer or dismiss the question first, then pick the prompt again.",
      });
      return;
    }
    if (mentions.length > 0) {
      addComposerDraftThreadContexts(attachmentDraftTarget, mentions, { appendReference: false });
    }
    scheduleComposerFocus();
  });

  const navigatePromptHistory = (
    direction: "backward" | "forward",
    event: KeyboardEvent,
  ): boolean => {
    if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || event.isComposing) {
      return false;
    }
    if (isComposerApprovalBlocked || pendingUserInputs.length > 0) return false;
    // A composer holding an image, file, picked element, preview
    // annotation, or review comment is not empty. Recalling text into it
    // would send the old prompt with the new context, which is never what
    // ArrowUp meant.
    if (
      composerImagesRef.current.length > 0 ||
      composerFilesRef.current.length > 0 ||
      composerTerminalContextsRef.current.length > 0 ||
      composerPreviewAnnotations.length > 0 ||
      composerReviewComments.length > 0
    ) {
      return false;
    }
    // A typed draft with no active recall can never step, so skip the
    // layout read and the entry build for that common case.
    if (promptHistoryPositionRef.current === null && promptRef.current.length > 0) {
      return false;
    }
    const editor = composerEditorRef.current;
    if (!editor?.isCaretOnVisualEdge(direction === "backward" ? "start" : "end")) {
      return false;
    }
    const step = stepComposerPromptHistory({
      direction,
      entries: buildComposerPromptHistoryEntries(readPromptHistoryMessages()),
      position: promptHistoryPositionRef.current,
      currentPrompt: promptRef.current,
    });
    if (!step) return false;
    promptHistoryPositionRef.current = step.position;
    replacePromptFromHistory(step.prompt, step.mentions);
    return true;
  };

  // ------------------------------------------------------------------
  // Callbacks: command key
  // ------------------------------------------------------------------
  const submitFromKey = (submissionIntent: ComposerSubmissionIntent) =>
    submitComposer(
      undefined,
      resolveComposerDispatchMode({
        running: followUpRunning,
        alternateModifier: submissionIntent === "alternate",
        activeTurnDefault: followUpBehavior,
        canSteer: canSteer && !isCompacting,
      }),
      submissionIntent,
    );
  const submitFromKeyStable = useStableCallback(submitFromKey);
  const onComposerCommandKey = (key: string, event: KeyboardEvent, isTaskItem = false) => {
    const keyInput = {
      event,
      keybindings,
      isSoftwareKeyboardOpen,
      isDraftThread: routeKind === "draft",
      isRunning: followUpRunning,
      sendShortcut: settings.sendShortcut,
      prompt: promptRef.current,
    };
    if (isHeldComposerSendKey(keyInput)) return true;
    const submissionIntent = composerSubmissionIntentForKey(keyInput);
    if (key === "Tab" && event.shiftKey && submissionIntent === null) {
      if (!planModeUiEnabled) return false;
      toggleInteractionMode();
      return true;
    }
    // Only menu-navigation keys need the pre-edit trigger; ordinary typing updates suggestions post-edit.
    const isMenuNavKey =
      key === "Escape" ||
      key === "ArrowDown" ||
      key === "ArrowUp" ||
      key === "Enter" ||
      key === "Tab";
    const trigger =
      !isLiteralPendingAnswer && isMenuNavKey ? resolveActiveComposerTrigger().trigger : null;
    const menuIsActive =
      !isLiteralPendingAnswer && isMenuNavKey && (composerMenuOpenRef.current || trigger !== null);
    if (key === "Escape") {
      if (!menuIsActive || event.isComposing || event.keyCode === 229) return false;
      dismissComposerTrigger(trigger);
      composerMenuOpenRef.current = false;
      return true;
    }
    // Enter picks the suggestion; ⌘Enter and Ctrl+Enter only ever send.
    const sendsBesideMenu =
      submissionIntent !== null &&
      (submissionIntent !== "foreground" || event.metaKey || event.ctrlKey);
    if (menuIsActive && !sendsBesideMenu) {
      const currentItems = composerMenuItemsRef.current;
      const selectedItem = activeComposerMenuItemRef.current ?? currentItems[0];
      if (key === "ArrowDown" && currentItems.length > 0) {
        nudgeComposerMenuHighlight("ArrowDown");
        return true;
      }
      if (key === "ArrowUp" && currentItems.length > 0) {
        nudgeComposerMenuHighlight("ArrowUp");
        return true;
      }
      if (key === "Enter" || key === "Tab") {
        if (trigger && awaitsMenuMatches(trigger, selectedItem)) {
          const held = awaitMenuPick(menuSearchKeyFor(trigger), () => {
            if (submissionIntent) submitFromKeyStable(submissionIntent);
          });
          if (held) return true;
        } else if (selectedItem) {
          onSelectComposerItem(selectedItem);
          return true;
        }
      }
    }
    if ((key === "ArrowUp" || key === "ArrowDown") && submissionIntent === null) {
      return navigatePromptHistory(key === "ArrowUp" ? "backward" : "forward", event);
    }
    if (submissionIntent) {
      submitFromKey(submissionIntent);
      return true;
    }
    if (isComposerEnterShortcut(keyInput)) return true;
    // Native task splitting preserves marks and chips on both sides of the caret.
    if (key === "Enter" && isTaskItem) return false;
    if (
      !isLiteralPendingAnswer &&
      !event.isComposing &&
      (key === "Enter" || (key === "Tab" && !event.shiftKey))
    ) {
      const selection = composerEditorRef.current?.readSelectionRange();
      const snapshot = readComposerSnapshot();
      if (selection && selection.start === selection.end && snapshot.value === promptRef.current) {
        const edit =
          key === "Enter"
            ? listContinuationForEnter(snapshot.value, selection.start)
            : listIndentForTab(snapshot.value, selection.start, selection.end);
        if (
          edit &&
          applyPromptReplacement(
            edit.start,
            edit.end,
            edit.replacement,
            edit.cursorAfter === undefined
              ? undefined
              : { expandedCursorAfterReplace: edit.cursorAfter },
          )
        ) {
          return true;
        }
      }
    }
    return false;
  };

  // ------------------------------------------------------------------
  // Prompt stash (⌘S)
  // ------------------------------------------------------------------
  // Files remain tied to the environment that owns their uploaded bytes.
  const stashQueue = usePromptStashStore((state) => state.entries);
  const stashEntryToQueue = usePromptStashStore((state) => state.stashEntry);
  const takeStashEntry = usePromptStashStore((state) => state.takeEntry);
  const finalizeStashEntryImages = usePromptStashStore((state) => state.finalizeEntryImages);

  useEffect(() => {
    return () => {
      if (stashPulseTimeoutRef.current !== null) {
        window.clearTimeout(stashPulseTimeoutRef.current);
      }
    };
  }, []);

  /** Briefly highlight the badge so the save registers without a flourish. */
  const pulseStashBadge = () => {
    stashPulseKeyRef.current += 1;
    setStashPulse({ key: stashPulseKeyRef.current, active: true });
    if (stashPulseTimeoutRef.current !== null) {
      window.clearTimeout(stashPulseTimeoutRef.current);
    }
    stashPulseTimeoutRef.current = window.setTimeout(() => {
      stashPulseTimeoutRef.current = null;
      setStashPulse((current) => ({ ...current, active: false }));
    }, 1200);
  };

  const restoreStashEntry = async (menuEntry: PromptStashEntry) => {
    const filesToVerify = menuEntry.files ?? [];
    if (filesToVerify.some((file) => file.environmentId !== environmentId)) {
      toastManager.add({
        type: "error",
        title: "These files are on another computer",
        description: "Restore this prompt in a chat on the computer that has its files.",
      });
      return;
    }
    // While a question is open the box shows its answer, which holds words and chat mentions only.
    if (
      activePendingProgress !== null &&
      (activePendingProgress.activeQuestion?.allowCustomAnswer === false ||
        filesToVerify.length > 0 ||
        menuEntry.attachments.length > 0 ||
        (menuEntry.pendingImageCount ?? 0) > 0 ||
        menuEntry.records?.some((record) => record.kind !== "thread"))
    ) {
      toastManager.add({
        type: "info",
        title: "This prompt can't be added to a question answer.",
        description: "Answer or dismiss the question first, then restore it.",
      });
      return;
    }
    setIsStashMenuOpen(false);

    // The server sweeps pending uploads after 24 hours, so ask before
    // reattaching. An expired upload restores as a needs-reattach row
    // instead of a reference the next send would fail to verify. Verify
    // BEFORE taking: the take removes the entry from durable storage, and a
    // tab closed during this await must still find it there after reload.
    const [verifications] = await Promise.all([
      Promise.all(
        filesToVerify.map((file) =>
          verifyStashedAttachmentUpload({ environmentId, attachmentId: file.attachmentId }),
        ),
      ),
      // Pictures still being saved would find the entry gone.
      stashEntryImagesSaved(menuEntry.id),
    ]);
    const expiredAttachmentIds = new Set(
      filesToVerify
        .filter((_, index) => verifications[index]?.status === "missing")
        .map((file) => file.attachmentId),
    );

    // A thread switch or an opened question during the verify await would mix
    // what the box shows now with this invocation's captured target. Nothing was
    // taken yet, so abort and leave the entry restorable where the user now is.
    if (
      isRevertingCheckpointRef.current ||
      attachmentTargetKey !== attachmentTargetKeyRef.current
    ) {
      return;
    }

    // The take is also the double-activation guard (click + Enter): the
    // second caller finds the entry gone and stops here.
    const { entry, durable } = takeStashEntry(menuEntry.id);
    if (!entry) return;
    if (!durable) {
      toastManager.add({
        type: "warning",
        title: "Restored prompt may reappear in the stash",
        description:
          "Browser storage rejected the update, so this entry could still be there after a reload.",
        data: { hideCopyButton: true },
      });
    }

    const rewrittenContextIds = entry.records
      ? importContextRecords(entry.records, null)
      : new Map<string, string>();
    const restoredPrompt = replaceComposerContextReferences(entry.prompt, (reference) => {
      const contextId = rewrittenContextIds.get(reference.contextId);
      return contextId
        ? formatInlineContextReference({
            ...reference,
            contextId,
            kind: reference.kind === "element" ? "preview-annotation" : reference.kind,
          })
        : reference.source;
    });
    const currentPrompt = promptRef.current;
    // An image-only stash must not append blank lines to whatever is
    // already in the composer.
    const nextPrompt =
      restoredPrompt.length === 0
        ? currentPrompt
        : currentPrompt.trim().length
          ? `${currentPrompt.replace(/\s+$/, "")}\n\n${restoredPrompt}`
          : restoredPrompt;
    let promptChanged = nextPrompt !== currentPrompt;
    if (promptChanged && activePendingProgress !== null) {
      applyPromptReplacement(0, currentPrompt.length, nextPrompt);
    } else if (promptChanged) {
      promptRef.current = nextPrompt;
      setComposerDraftPrompt(composerDraftTarget, nextPrompt);
      setComposerCursor(collapseExpandedComposerCursor(nextPrompt, nextPrompt.length));
      setComposerTrigger(null);
    }

    let unrestoredFileNames: string[] = [];
    const expiredFileNames: string[] = [];
    let restoredFileCount = 0;
    const stashedFiles = entry.files ?? [];
    if (stashedFiles.length > 0) {
      const composerFilesNow = composerFilesRef.current;
      const existingFileIds = new Set(composerFilesNow.map((file) => file.id));
      const retainedUploadIds = new Set(
        composerFilesNow.flatMap((file) =>
          file.uploadedAttachmentId ? [file.uploadedAttachmentId] : [],
        ),
      );
      const reattachMarkers = composerFilesNow.filter(composerFileNeedsReattach);
      const restoredMarkerIds = new Set<string>();
      const duplicateFiles: PersistedComposerFileAttachment[] = [];
      const markerReplacements: ComposerFileAttachment[] = [];
      const appendedFiles: ComposerFileAttachment[] = [];
      for (const file of stashedFiles) {
        const expired = expiredAttachmentIds.has(file.attachmentId);
        const restored: ComposerFileAttachment = {
          type: "file",
          id: file.id,
          name: file.name,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
          file: null,
          ...(file.source ? { source: file.source } : {}),
          // An expired upload carries no ids, so it hydrates as a
          // needs-reattach row and the "Attach again" flow takes over.
          ...(expired
            ? {}
            : { uploadedAttachmentId: file.attachmentId, uploadEnvironmentId: environmentId }),
        };
        if (existingFileIds.has(file.id) || retainedUploadIds.has(file.attachmentId)) {
          if (!expired && !retainedUploadIds.has(file.attachmentId)) {
            duplicateFiles.push(file);
          }
          continue;
        }
        const reattachMarker = reattachMarkers.find(
          (marker) =>
            !restoredMarkerIds.has(marker.id) && composerFileMatchesReattachMarker(marker, file),
        );
        if (reattachMarker) {
          restoredMarkerIds.add(reattachMarker.id);
          existingFileIds.add(file.id);
          if (expired) {
            expiredFileNames.push(file.name);
          } else {
            retainedUploadIds.add(file.attachmentId);
            markerReplacements.push(restored);
          }
          continue;
        }
        existingFileIds.add(file.id);
        if (expired) {
          expiredFileNames.push(file.name);
        } else {
          retainedUploadIds.add(file.attachmentId);
        }
        appendedFiles.push(restored);
      }
      const capacity = remainingComposerAttachmentSlots(
        composerImagesRef.current.length + composerFilesNow.length,
        pendingThreadImportsRef.current.get(composerTargetKey(composerDraftTarget)) ?? 0,
      );
      // Marker replacements reuse their marker's slot; only appended files
      // consume capacity.
      const filesToAppend = appendedFiles.slice(0, capacity);
      const skippedFiles = appendedFiles.slice(capacity);
      unrestoredFileNames = skippedFiles.map((file) => file.name);
      // A non-durable take can resurrect the stash entry after a reload;
      // deleting these uploads would leave it pointing at nothing.
      if (durable) {
        for (const file of duplicateFiles) {
          releasePersistedAttachmentUpload({
            id: file.id,
            environmentId,
            attachmentId: file.attachmentId,
          });
        }
        for (const file of skippedFiles) {
          if (file.uploadedAttachmentId) {
            releasePersistedAttachmentUpload({
              id: file.id,
              environmentId,
              attachmentId: file.uploadedAttachmentId,
            });
          }
        }
      }
      if (markerReplacements.length > 0 || filesToAppend.length > 0) {
        // Only reattaching needs a metadata match. Two versions in a stash can have
        // the same name and size, and only their upload ids distinguish them now.
        addComposerDraftFiles(composerDraftTarget, markerReplacements, { appendReference: true });
        addComposerDraftFiles(composerDraftTarget, filesToAppend, {
          appendReference: true,
          allowDuplicates: true,
        });
        const restoredFilePrompt = getComposerDraft(composerDraftTarget)?.prompt;
        if (restoredFilePrompt !== undefined && restoredFilePrompt !== promptRef.current) {
          promptRef.current = restoredFilePrompt;
          setComposerCursor(
            collapseExpandedComposerCursor(restoredFilePrompt, restoredFilePrompt.length),
          );
          setComposerTrigger(null);
          promptChanged = true;
        }
        restoredFileCount = filesToAppend.length;
      }
    }

    let unrestoredImageNames: string[] = [];
    if (entry.attachments.length > 0) {
      const existingIds = new Set(composerImagesRef.current.map((image) => image.id));
      // Filter on the draft store's dedupe key here. Counting a duplicate
      // against capacity would burn a slot the store then refuses to fill,
      // pushing a genuinely unique image into the overflow list for nothing.
      const existingDedupKeys = new Set(composerImagesRef.current.map(composerImageDedupKey));
      const capacity = remainingComposerAttachmentSlots(
        composerImagesRef.current.length + composerFilesRef.current.length + restoredFileCount,
        pendingThreadImportsRef.current.get(composerTargetKey(composerDraftTarget)) ?? 0,
      );
      const pending = hydrateImagesFromPersisted(entry.attachments).filter(
        (image) =>
          !existingIds.has(image.id) && !existingDedupKeys.has(composerImageDedupKey(image)),
      );
      // Anything past the attachment limit cannot be restored. The entry is
      // already out of the queue, so report the overflow by name instead of
      // discarding it silently.
      unrestoredImageNames = pending.slice(capacity).map((image) => image.name);
      const restoredImages = pending.slice(0, capacity);
      if (restoredImages.length > 0) {
        addComposerDraftImages(composerDraftTarget, restoredImages);
      }
    }

    // Deliberately no model/provider restore: the stash exists to carry a
    // prompt across threads and providers, so whatever the composer has
    // selected right now stays selected.

    // Each cause gets its own sentence so "too large" is never blamed for a
    // file that actually failed to decode, or for one the composer simply
    // had no room to take back.
    const missingImageReasons: string[] = [];
    if (entry.droppedImageNames.length > 0) {
      missingImageReasons.push(
        `${entry.droppedImageNames.join(", ")} exceeded the stash size limit when this prompt was saved.`,
      );
    }
    if (entry.unreadableImageNames && entry.unreadableImageNames.length > 0) {
      missingImageReasons.push(
        `${entry.unreadableImageNames.join(", ")} could not be read when this prompt was saved.`,
      );
    }
    if (unrestoredImageNames.length > 0) {
      missingImageReasons.push(
        `${unrestoredImageNames.join(", ")} could not be restored: the composer is at its ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS}-attachment limit.`,
      );
    }
    if (unrestoredFileNames.length > 0) {
      missingImageReasons.push(
        `${unrestoredFileNames.join(", ")} could not be restored: the composer is at its ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS}-attachment limit.`,
      );
    }
    if (expiredFileNames.length > 0) {
      missingImageReasons.push(
        `${expiredFileNames.join(", ")}: stashed files are kept for 24 hours and this upload expired. Attach the file again.`,
      );
    }
    if (missingImageReasons.length > 0) {
      toastManager.add({
        type: "warning",
        title: "Some attachments were not restored",
        description: missingImageReasons.join(" "),
        data: { whenNamesHidden: { description: "Check the attachments before sending." } },
      });
    }

    // Only yank the caret to the end when text was actually inserted;
    // restoring images alone should leave the user where they were typing.
    if (promptChanged) {
      window.requestAnimationFrame(() => {
        composerEditorRef.current?.focusAtEnd();
      });
    }
  };
  const restoreStashEntryStable = useStableCallback(restoreStashEntry);

  const deleteStashEntry = (entry: PromptStashEntry) => {
    const { entry: removed, durable } = takeStashEntry(entry.id);
    if (!stashQueue.some((candidate) => candidate.id !== entry.id)) {
      setIsStashMenuOpen(false);
    }
    if (durable && removed) {
      for (const file of removed.files ?? []) {
        releasePersistedAttachmentUpload({
          id: file.id,
          environmentId: file.environmentId,
          attachmentId: file.attachmentId,
        });
      }
    }
    if (!durable) {
      toastManager.add({
        type: "warning",
        title: "Stash entry may come back",
        description:
          "Browser storage rejected the delete, so this prompt could reappear after a reload.",
        data: { hideCopyButton: true },
      });
    }
  };
  const deleteStashEntryStable = useStableCallback(deleteStashEntry);

  const stashCurrentPrompt = async () => {
    // Stashing clears the draft. A pasted attachment still downloading would then land in the
    // emptied composer instead of travelling with the entry it belongs to.
    if (pendingDraftWork.has(attachmentTargetKeyRef.current)) {
      toastManager.add({
        type: "info",
        title: "Still bringing attached context into this message.",
        description: "Stash again once its chip resolves.",
      });
      return;
    }
    // The snapshot only holds compressed images; a still-compressing one would land in the
    // emptied composer instead of travelling with this entry.
    if (countPreparingComposerImages(attachmentTargetKeyRef.current) > 0) {
      toastManager.add({
        type: "info",
        title: "Still compressing a pasted image.",
        description: "Stash again once it finishes compressing.",
      });
      return;
    }
    // Keep indentation, newlines and the whitespace that makes a final name a chip.
    const prompt = promptRef.current.trim() ? promptRef.current : "";
    const images = [...composerImagesRef.current];
    const files = [...composerFilesRef.current];
    // Context chips keep their links in the prompt; the payloads behind them travel as
    // records so the restore can resolve every chip.
    const stashedRecords: ComposerContextRecord[] = [
      ...composerTerminalContextsRef.current.map(terminalContextRecord),
      ...composerReviewComments.map(reviewCommentContextRecord),
      ...composerPreviewAnnotations.map((annotation) =>
        previewAnnotationContextRecord(annotation, {
          screenshotContextId: images.some((image) => image.id === annotation.id)
            ? annotation.id
            : undefined,
        }),
      ),
      ...composerThreadContexts,
    ];
    if (prompt.length === 0 && images.length === 0 && files.length === 0) {
      const entries = usePromptStashStore.getState().entries;
      const entry = entries.length === 1 ? entries[0] : undefined;
      if (entry && !entry.pendingImageCount) {
        await restoreStashEntry(entry);
      } else {
        setIsStashMenuOpen((open) => !open);
      }
      return;
    }
    const stashedFiles: PersistedComposerFileAttachment[] = [];
    for (const file of files) {
      if (composerFileNeedsReattach(file)) {
        toastManager.add({
          type: "error",
          title: "Attach dropped files again or remove them before stashing",
        });
        return;
      }
      const upload = readAttachmentUpload(file.id);
      if (upload?.status !== "ready" || upload.environmentId !== environmentId) {
        toastManager.add({
          type: "error",
          title: "Wait for file uploads before stashing this prompt",
        });
        return;
      }
      stashedFiles.push({
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        attachmentId: upload.attachmentId,
        environmentId,
        ...(file.source ? { source: file.source } : {}),
      });
    }
    // A repeat ⌘S on the *same* still-unencoded snapshot would stash it
    // twice. Guard on the snapshot itself rather than a bare boolean: once
    // the composer has been cleared the user can type something genuinely
    // new (or switch threads) while encoding continues, and that deserves its
    // own entry.
    const attachmentKey = images
      .map((image) => `image:${image.id}`)
      .concat(files.map((file) => `file:${file.id}`))
      .join(",");
    const snapshotKey = [String(composerDraftTarget), prompt, attachmentKey].join("\n");
    if (stashInFlightRef.current.has(snapshotKey)) return;
    stashInFlightRef.current.add(snapshotKey);

    const stashTarget = composerDraftTarget;
    const entryId = randomUUID();
    await runAsyncFinally(
      async () => {
        // Persist the text-only entry *first*, then clear. Ordering matters in
        // both directions: writing before clearing means a crash or closed tab
        // mid-encode still leaves the prompt recoverable, while clearing before
        // the async image work means edits typed during encoding are not wiped.
        // Images are appended to the stored entry as they finish encoding.
        const { full, written, durable } = stashEntryToQueue({
          id: entryId,
          createdAt: new Date().toISOString(),
          prompt,
          attachments: [],
          ...(stashedFiles.length > 0 ? { files: stashedFiles } : {}),
          droppedImageNames: [],
          unreadableImageNames: [],
          pendingImageCount: images.length,
          ...(stashedRecords.length > 0 ? { records: stashedRecords } : {}),
        });

        if (full) {
          toastManager.add({
            type: "warning",
            title: "Stash is full",
            description: `It holds ${MAX_STASH_ENTRIES} prompts. Restore or delete one first; this prompt stays here.`,
            data: { hideCopyButton: true },
          });
          return;
        }
        // Clearing the composer is only safe once the write actually landed.
        // If it was rejected (quota) the store has already rolled itself back,
        // so leave the composer untouched rather than making it the second
        // casualty of a reload.
        if (!written) {
          toastManager.add({
            type: "error",
            title: "Could not stash this prompt",
            description:
              "Browser storage rejected the write, so the composer was left as-is. Free up site data and try again.",
            data: { hideCopyButton: true },
          });
          return;
        }
        // Written but only into the in-memory fallback (localStorage blocked):
        // the entry is visible and restorable this session, so proceed with the
        // clear, but say it won't survive a reload.
        if (!durable) {
          toastManager.add({
            type: "warning",
            title: "Stashed prompt will not survive a reload",
            description:
              "Browser storage is unavailable, so this stash is kept in memory only for this session.",
            data: { hideCopyButton: true },
          });
        }

        // Everything the entry carries leaves the draft with it.
        promptRef.current = "";
        releaseRemovedBatches();
        clearComposerDraftPromptAndImages(stashTarget);
        clearComposerDraftTerminalContexts(stashTarget);
        setComposerDraftThreadContexts(stashTarget, []);
        for (const comment of composerReviewComments) {
          removeComposerDraftReviewComment(stashTarget, comment.id);
        }
        for (const annotation of composerPreviewAnnotations) {
          releaseAttachmentUpload(annotation.id);
          removeComposerDraftPreviewAnnotation(stashTarget, annotation.id);
        }
        setComposerDraftPrompt(stashTarget, "");
        for (const image of images) {
          releaseAttachmentUpload(image.id);
        }
        setComposerCursor(0);
        setComposerTrigger(null);
        pulseStashBadge();

        // Images are re-encoded for the stash rather than stored verbatim: the
        // composer allows up to 10MB per image, but localStorage gives the whole
        // origin ~5MB. Only the stashed copy shrinks; the live attachment (and
        // anything sent without stashing) keeps the original file.
        const candidateAttachments: PersistedComposerImageAttachment[] = [];
        const oversizedImageNames: string[] = [];
        const unreadableImageNames: string[] = [];
        for (const image of images) {
          const result = await compressImageForStash(image.file);
          if (!result.ok) {
            // "too large" and "could not be read" are distinct outcomes; the
            // menu and restore toast report them separately.
            (result.reason === "too-large" ? oversizedImageNames : unreadableImageNames).push(
              image.name,
            );
            continue;
          }
          candidateAttachments.push({
            id: image.id,
            name: image.name,
            mimeType: result.image.mimeType,
            sizeBytes: result.image.sizeBytes,
            dataUrl: result.image.dataUrl,
            ...(image.source
              ? { source: resizeSnapShotSource(image.source, result.image.imageSize) }
              : {}),
          });
        }
        const { kept, droppedNames } = partitionStashAttachments(candidateAttachments);

        const { attached, durable: imagesDurable } = finalizeStashEntryImages(entryId, {
          attachments: kept,
          droppedImageNames: [...oversizedImageNames, ...droppedNames],
          unreadableImageNames,
        });
        if (attached) {
          // The second phase can be rejected on its own: the text-only entry
          // fit, but adding image payloads pushed past the quota. Disk would
          // then still hold the phase-one entry with pendingImageCount set,
          // which reads as an orphan after reload — so say so now. Gated on the
          // entry write having been durable: on the in-memory fallback nothing
          // is ever durable, and the session-only warning already covered it.
          if (!imagesDurable && durable && images.length > 0) {
            toastManager.add({
              type: "warning",
              title: "Stashed images were not saved",
              description:
                "The prompt was stashed, but browser storage rejected its images. They will be missing if you reload.",
              data: { hideCopyButton: true },
            });
          }
        } else if (kept.length > 0) {
          // The entry was restored or deleted before its images finished
          // encoding, so they have nowhere to land. Say so rather than letting
          // them evaporate.
          toastManager.add({
            type: "warning",
            title: "Stashed images did not attach",
            description: `That prompt was restored or deleted before ${kept.length} image${kept.length === 1 ? "" : "s"} finished saving. Re-attach ${kept.length === 1 ? "it" : "them"} if you still need ${kept.length === 1 ? "it" : "them"}.`,
            data: { hideCopyButton: true },
          });
        }
      },
      () => {
        // Must clear on every path: a throw that left this set would wedge this
        // snapshot's ⌘S until the composer remounts.
        stashInFlightRef.current.delete(snapshotKey);
      },
    );
  };
  const stashCurrentPromptStable = useStableCallback(stashCurrentPrompt);

  const toggleStashMenu = () => {
    if (isComposerCollapsedMobile) {
      expandMobileComposer();
      setIsStashMenuOpen(true);
      return;
    }
    setIsStashMenuOpen((open) => !open);
  };
  const toggleStashMenuStable = useStableCallback(toggleStashMenu);
  const toggleTasksDrawer = () => {
    setIsTasksDrawerOpen((open) => !open);
  };
  const toggleTasksDrawerStable = useStableCallback(toggleTasksDrawer);
  const hasBannerItems = props.bannerItems.length > 0;
  const hasBlockingComposerTopDrawer =
    activePendingApproval !== null || pendingUserInputs.length > 0;
  const showInlineTasksBadge =
    activeTasksProgress !== null &&
    activeTaskSteps !== null &&
    !isTasksDrawerOpen &&
    !hasBlockingComposerTopDrawer &&
    (hasBannerItems || showComposerTopDrawer || isComposerCollapsedMobile);
  const inlineTasksBadge = showInlineTasksBadge ? (
    <ComposerTasksBadge
      expanded={false}
      onToggle={toggleTasksDrawerStable}
      placement="inline"
      progress={activeTasksProgress}
      steps={activeTaskSteps}
    />
  ) : null;
  const hasImageAttachmentAttention = standaloneComposerImages.some((image) => {
    const upload = uploadsByImageId[image.id];
    const failedInCurrentEnvironment =
      supportsAttachmentUploads &&
      upload?.status === "failed" &&
      upload.environmentId === environmentId;
    // A failed upload remains actionable in the expanded attachment tray, but
    // its collapsed thumbnail is enough to signal that the draft has images.
    return nonPersistedComposerImageIdSet.has(image.id) && !failedInCurrentEnvironment;
  });
  // Banners and the tasks badge dock above the surface rather than inside
  // it, so they do not hold the composer open; only surface-internal chrome
  // does.
  const composerHasExpandedChrome =
    preparingImages.length > 0 ||
    hasApprovalRedirect ||
    showComposerTopDrawer ||
    isTasksDrawerOpen ||
    composerMenuOpen ||
    isStashMenuOpen ||
    isDragOverComposer ||
    isPreparingWorktree ||
    showProviderUnavailable ||
    projectSelectionRequired ||
    environmentUnavailable !== null ||
    composerSubmissionError !== null ||
    providerInputSubmissionError !== null ||
    hasImageAttachmentAttention;
  const isComposerResting =
    !discord &&
    shouldUseRestingComposerLayout({
      isExistingThread: routeKind === "server" && activeThreadId !== null,
      isMobileViewport,
      isScrollCollapsed: isComposerScrollCollapsed,
      hasExpandedChrome: composerHasExpandedChrome,
      hasMultilinePrompt,
      timelineOverflows,
    });
  const expandedComposerImages = isComposerResting
    ? standaloneComposerImages.filter((image) => pendingSnapShotIdSet.has(image.id))
    : standaloneComposerImages;
  // Keep collapsed controls inside the input when workspace context is hidden.
  const composerControlsCollapsed = isComposerResting || isComposerCollapsedMobile;
  const showInlineRestingControls = composerControlsCollapsed && restingControlsHost === null;
  const composerControlsVisibleInStrip =
    composerControlsCollapsed && restingControlsHost !== null && restingControlsVisible;
  const composerControlsHidden = composerControlsCollapsed && !restingControlsVisible;
  if (composerControlsHidden && isComposerModelPickerOpen) {
    setIsComposerModelPickerOpen(false);
  }
  useLayoutEffect(() => {
    onRestingControlsVisibilityChange(composerControlsVisibleInStrip);
  }, [composerControlsVisibleInStrip, onRestingControlsVisibilityChange]);
  useLayoutEffect(() => {
    onRestingChange(isComposerResting);
  }, [isComposerResting, onRestingChange]);
  // The resting footer floats over the prompt row, so the row reserves its
  // measured width. Wide actions like the compact-before-send chip vary too much for a fixed inset.
  const [restingActionsElement, setRestingActionsElement] = useState<HTMLDivElement | null>(null);
  const [restingActionsWidth, setRestingActionsWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!isComposerResting || !restingActionsElement) return;
    const measure = () => setRestingActionsWidth(restingActionsElement.offsetWidth);
    measure();
    return observeResize(restingActionsElement, measure);
  }, [isComposerResting, restingActionsElement]);
  const restingImagePreviewCounts = getRestingComposerImagePreviewCounts(
    standaloneComposerImages.length,
  );
  const restingComposerImages = standaloneComposerImages.slice(
    0,
    restingImagePreviewCounts.visibleCount,
  );
  // The preview gives focus back to what had it. After a click that is the message, or typing on
  // would go nowhere; from the keyboard (no click count) it is the picture. Focus in the message
  // would bring up a phone's touch keyboard.
  const expandAttachment = (event: React.MouseEvent, preview: ExpandedImagePreview) => {
    if (event.detail > 0 && !isMobileViewport) composerEditorRef.current?.focus();
    onExpandImage(preview);
  };
  const fileLabel = (name: string) => privateLabel("File", name, name);
  const collapsedComposerImagePreviews =
    restingComposerImages.length > 0 ? (
      <div
        data-chat-composer-resting-images="true"
        className="flex shrink-0 items-center gap-1 ps-1"
      >
        {restingComposerImages.map((image) => (
          <button
            key={image.id}
            type="button"
            className="relative size-7 shrink-0 cursor-zoom-in overflow-hidden rounded-md border border-border/70 bg-muted/60"
            aria-label={`Preview ${fileLabel(image.name)}`}
            onPointerDown={(event) => event.preventDefault()}
            onClick={(event) => {
              const preview = buildExpandedImagePreview(composerImages, image.id);
              if (preview) expandAttachment(event, preview);
            }}
          >
            {image.previewUrl ? (
              <ComposerImageThumbnail
                file={image.file}
                alt=""
                className="size-full object-cover"
                fallback={
                  <PierreEntryIcon
                    pathValue={image.name}
                    kind="file"
                    theme={resolvedTheme}
                    className="m-auto size-3.5"
                  />
                }
              />
            ) : (
              <PierreEntryIcon
                pathValue={image.name}
                kind="file"
                theme={resolvedTheme}
                className="m-auto size-3.5"
              />
            )}
          </button>
        ))}
        {restingImagePreviewCounts.overflowCount > 0 ? (
          <button
            type="button"
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border/70 bg-muted/60 font-medium text-secondary-label text-xs tabular-nums outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
            aria-label={`Show ${String(restingImagePreviewCounts.overflowCount)} more image attachments`}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              if (isComposerCollapsedMobile) {
                expandMobileComposer();
                return;
              }
              setIsComposerScrollCollapsed(false);
              setIsComposerFocused(true);
              scheduleComposerFocus();
            }}
          >
            +{restingImagePreviewCounts.overflowCount}
          </button>
        ) : null}
      </div>
    ) : null;
  const { active: panelAnimationsActive, durationMs: panelAnimationDurationMs } =
    usePanelAnimationSettings();
  const sendClearGhostId = sendClearGhost?.id ?? null;
  useEffect(() => {
    if (sendClearGhostId === null) return;
    const timeout = window.setTimeout(() => {
      setSendClearGhost((current) => (current?.id === sendClearGhostId ? null : current));
    }, 140);
    return () => window.clearTimeout(timeout);
  }, [sendClearGhostId]);
  const editorPromptValue = isComposerApprovalBlocked
    ? ""
    : activePendingProgress && !isChoiceOnlyPendingQuestion
      ? activePendingProgress.customAnswer
      : prompt;
  const activeSendClearGhost =
    !prefersReducedMotion &&
    !privacyMode &&
    sendClearGhost !== null &&
    sendClearGhost.scopeKey === composerTopDrawerScopeKey &&
    editorPromptValue.length === 0
      ? sendClearGhost
      : null;
  const composerTopDrawerOpen =
    showComposerTopDrawer && (!isTasksDrawerOpen || hasBlockingComposerTopDrawer);
  // A drawer observed while the thread syncs or is hidden cannot establish a live baseline.
  const topDrawerMotionReady = pendingRequestsHydrated && !paneHidden && !prefersReducedMotion;
  const [topDrawerMotion, setTopDrawerMotion] = useState(() => ({
    scopeKey: composerTopDrawerScopeKey,
    open: composerTopDrawerOpen,
    ready: topDrawerMotionReady,
    animateEnter: false,
  }));
  if (
    topDrawerMotion.scopeKey !== composerTopDrawerScopeKey ||
    topDrawerMotion.open !== composerTopDrawerOpen ||
    topDrawerMotion.ready !== topDrawerMotionReady
  ) {
    setTopDrawerMotion({
      scopeKey: composerTopDrawerScopeKey,
      open: composerTopDrawerOpen,
      ready: topDrawerMotionReady,
      animateEnter:
        topDrawerMotion.scopeKey === composerTopDrawerScopeKey &&
        topDrawerMotion.ready &&
        topDrawerMotionReady &&
        !topDrawerMotion.open &&
        composerTopDrawerOpen,
    });
  }
  const composerTopDrawerSnapshot = useMemo(
    () => ({
      activePendingApproval,
      pendingApprovals,
      pendingUserInputs,
      activePendingUserInput,
      activePendingIsResponding,
      activePendingDraftAnswers,
      activePendingQuestionIndex,
      activePendingProgress,
      isChoiceOnlyPendingQuestion,
      showPlanFollowUpPrompt,
      activeProposedPlan,
      isComposerCollapsedMobile,
    }),
    [
      activePendingApproval,
      pendingApprovals,
      pendingUserInputs,
      activePendingUserInput,
      activePendingIsResponding,
      activePendingDraftAnswers,
      activePendingQuestionIndex,
      activePendingProgress,
      isChoiceOnlyPendingQuestion,
      showPlanFollowUpPrompt,
      activeProposedPlan,
      isComposerCollapsedMobile,
    ],
  );
  const composerTopDrawerPresence = usePanelPresence(
    composerTopDrawerOpen,
    composerTopDrawerSnapshot,
    topDrawerMotionReady,
    composerTopDrawerScopeKey,
    130,
  );
  const renderedTopDrawer = composerTopDrawerPresence.value;
  const topDrawerExiting = composerTopDrawerPresence.present && !composerTopDrawerOpen;
  const topDrawerFocusedRef = useRef(false);
  // An answer closes the drawer with the pressed button in it. The message box is next to
  // write in, so the keyboard goes there; on a phone that would bring up the touch keyboard.
  useLayoutEffect(() => {
    if (composerTopDrawerOpen || !topDrawerFocusedRef.current) return;
    topDrawerFocusedRef.current = false;
    const focused = document.activeElement;
    if (focused !== document.body && !focused?.closest("[data-chat-composer-top-drawer-state]")) {
      return;
    }
    if (!isMobileViewport) composerEditorRef.current?.focus();
  }, [composerTopDrawerOpen, isMobileViewport]);
  const composerMainSurfaceRef = useComposerRestingTransition(
    composerControlsCollapsed,
    isComposerResting,
    restingComposerControlsRef,
    onComposerOverlayHeightChange,
    panelAnimationsActive,
    panelAnimationDurationMs,
  );
  const canScrollCollapseComposer =
    collapseOnScroll && !hasMultilinePrompt && !composerHasExpandedChrome && !showInlineTasksBadge;
  // Scrolling only has something to collapse while the composer is expanded,
  // focused or not, so the wheel handler keys off the resting state rather
  // than editor focus.
  useLayoutEffect(() => {
    composerScrollCollapseEligibleRef.current = canScrollCollapseComposer && !isComposerResting;
  });

  useEffect(() => {
    if (!canScrollCollapseComposer) {
      setIsComposerScrollCollapsed(false);
    }
  }, [canScrollCollapseComposer, setIsComposerScrollCollapsed]);

  // Returning to the window re-fires focus on the element that already held
  // it. That focus arrives after the window's own event, so a window focus
  // marks the frame in which it should be ignored by the form's capture.
  useEffect(() => {
    if (!isComposerScrollCollapsed) return;
    let frame: number | null = null;
    const onWindowFocus = () => {
      windowRefocusInFlightRef.current = true;
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        frame = null;
        windowRefocusInFlightRef.current = false;
      });
    };
    window.addEventListener("focus", onWindowFocus);
    return () => {
      window.removeEventListener("focus", onWindowFocus);
      if (frame !== null) window.cancelAnimationFrame(frame);
      windowRefocusInFlightRef.current = false;
    };
  }, [isComposerScrollCollapsed]);

  useEffect(() => {
    if (!canTrackComposerScrollGesture) return;

    const finishScrollGesture = () => {
      if (composerScrollCollapseTimeoutRef.current !== null) {
        window.clearTimeout(composerScrollCollapseTimeoutRef.current);
      }
      composerScrollCollapseTimeoutRef.current = null;
      resetComposerScrollGesture(composerScrollGestureRef.current);
    };
    const handleTimelineWheel = (event: WheelEvent) => {
      if (event.ctrlKey || !(event.target instanceof Element)) {
        return;
      }

      const scrollNode = getTimelineScrollableNode();
      if (!scrollNode) return;
      const targetsTimeline = isTimelineScrollTarget(event.target, scrollNode, event.deltaY);
      if (
        !scrollNode.contains(event.target) &&
        !composerScrollGestureRef.current.collapseSuppressed
      )
        return;

      if (composerScrollCollapseTimeoutRef.current !== null) {
        window.clearTimeout(composerScrollCollapseTimeoutRef.current);
      }
      composerScrollCollapseTimeoutRef.current = window.setTimeout(
        finishScrollGesture,
        COMPOSER_SCROLL_GESTURE_RESET_MS,
      );

      const canScrollInGestureDirection =
        targetsTimeline &&
        (event.deltaY < 0
          ? scrollNode.scrollTop > 0
          : scrollNode.scrollTop < scrollNode.scrollHeight - scrollNode.clientHeight);
      const deltaPx =
        Math.abs(event.deltaY) *
        (event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? scrollNode.clientHeight
            : 1);
      const shouldCollapse = recordComposerScrollGestureEvent(composerScrollGestureRef.current, {
        now: window.performance.now(),
        deltaPx,
        collapseThresholdPx: COMPOSER_SCROLL_COLLAPSE_THRESHOLD_PX,
        collapseEligible: targetsTimeline && composerScrollCollapseEligibleRef.current,
        canScrollInGestureDirection,
        scrollsTowardLogicalEnd: event.deltaY > 0 && isTimelineAtLogicalEnd(),
      });
      if (!shouldCollapse) {
        return;
      }

      setIsComposerScrollCollapsed(true);
    };

    document.addEventListener("wheel", handleTimelineWheel, { capture: true, passive: true });
    return () => {
      document.removeEventListener("wheel", handleTimelineWheel, true);
      finishScrollGesture();
    };
  }, [
    activeThreadId,
    canTrackComposerScrollGesture,
    getTimelineScrollableNode,
    isTimelineAtLogicalEnd,
    setIsComposerScrollCollapsed,
  ]);

  const openModelPicker = () => {
    if (composerControlsHidden) {
      if (composerBlurFrameRef.current !== null) {
        window.cancelAnimationFrame(composerBlurFrameRef.current);
        composerBlurFrameRef.current = null;
      }
      setIsComposerScrollCollapsed(false);
      setIsComposerFocused(true);
    }
    setIsComposerModelPickerOpen(true);
  };
  const openModelPickerStable = useStableCallback(openModelPicker);
  const handleComparisonChange = (enabled: boolean) => {
    if (!showModelComparisonAction || modelComparisonDisabled) return;
    setMultipleModelSelections(enabled ? [selectedModelSelection] : null);
    if (enabled) openModelPicker();
  };
  const handleComparisonChangeStable = useStableCallback(handleComparisonChange);
  // Made apart from the controls below, which are rebuilt for each key: the picker is not.
  const pickerModelDisabledReason = (instanceId: ProviderInstanceId, model: string) => {
    const selected = multipleModelSelections?.some((selection) => {
      if (selection.instanceId !== instanceId) return false;
      const entry = providerInstanceEntries.find((entry) => entry.instanceId === instanceId);
      const resolved = resolveModelPickerSelectedModel({
        driverKind: entry?.driverKind,
        model: selection.model,
        options: modelOptionsByInstance.get(instanceId) ?? [],
      });
      return (resolved?.slug ?? selection.model) === model;
    });
    if (selected) return null;
    const reason = getModelDisabledReason(instanceId, model);
    if (reason || multipleModelSelections === null) return reason;
    const next = [...multipleModelSelections, { instanceId, model }];
    return next.length >= 2 ? comparisonSelectionError(next) : null;
  };
  const onPickerModelChangeStable = useStableCallback<
    Parameters<ComponentProps<typeof ProviderModelPicker>["onInstanceModelChange"]>,
    void
  >((instanceId, model, options, accountPick, effort) => {
    setMultipleModelSelections(null);
    // With the Reasoning column the picker stays open for the effort, so focus stays there.
    onProviderModelSelect(instanceId, model, {
      ...(options ? { options } : {}),
      modelPick: { model, modelPickedAt: Date.now(), ...(effort && { effort }) },
      ...(modelReasoningColumn ? { focusComposer: false } : {}),
      ...(accountPick ? { accountPick: true } : {}),
    });
  });
  // No hook may sit between here and `composerControls`: the compiler could then not keep the
  // controls, and every key would redraw them all.
  const hiddenRestingBlockIds = composerControlsCollapsed
    ? restingControlsHiddenBlockIds
    : expandedControlsLayout.hiddenBlockIds;
  const iconOnlyRestingBlockIds = composerControlsCollapsed
    ? restingControlsIconOnlyBlockIds
    : expandedControlsLayout.iconOnlyBlockIds;
  const showRestingControlsOverflow = composerControlsCollapsed
    ? restingControlsShowOverflow
    : expandedControlsLayout.showOverflow;
  const isTraitsHidden = hiddenRestingBlockIds.includes("traits");
  const isSpeedHidden = hiddenRestingBlockIds.includes("speed");
  const isModeHidden = hiddenRestingBlockIds.includes("mode");
  const speedAbsorbedIntoTraits = hasAcpSpeed && isSpeedHidden && !isTraitsHidden && !isAcpSpeedOn;
  // On Auto the model is not known yet, so none of one model's own controls show.
  const restingProviderTraitsPicker = composerOnAuto
    ? null
    : renderProviderTraitsPicker({
        ...providerTraitsPickerInput,
        ...(speedAbsorbedIntoTraits ? { acpSection: "all" as const } : {}),
        size: composerControlsCollapsed ? "xs" : "sm",
        hidden: composerControlsHidden || isTraitsHidden,
      });
  const restingAcpSpeedPicker =
    hasAcpSpeed && !composerOnAuto
      ? renderProviderTraitsPicker({
          ...providerTraitsPickerInput,
          acpSection: "speed",
          size: composerControlsCollapsed ? "xs" : "sm",
          hidden: composerControlsHidden || isSpeedHidden,
        })
      : null;
  const restingBlockDefs = [
    ...(restingProviderTraitsPicker
      ? [
          {
            id: "traits",
            content: restingProviderTraitsPicker,
          },
        ]
      : []),
    ...(restingAcpSpeedPicker
      ? [
          {
            id: "speed",
            content: restingAcpSpeedPicker,
          },
        ]
      : []),
    {
      id: "mode",
      content: (
        <ComposerFooterModeControls
          showInteractionModeToggle={planModeUiEnabled && !approvalModes?.plan}
          interactionMode={interactionMode}
          runtimeMode={compatibleRuntimeMode}
          providerDriver={selectedProvider}
          defaultRuntimeMode={defaultRuntimeMode}
          runtimeModeOptions={compatibleRuntimeModeOptions}
          size={composerControlsCollapsed ? "xs" : "sm"}
          hidden={composerControlsHidden || isModeHidden}
          onToggleInteractionMode={toggleInteractionMode}
          onRuntimeModeChange={handleRuntimeModeChange}
        />
      ),
    },
  ];
  const overflowTraitsMenuContent = composerOnAuto
    ? undefined
    : isTraitsHidden
      ? providerTraitsMenuContent
      : isSpeedHidden && !speedAbsorbedIntoTraits && hasAcpSpeed
        ? renderProviderTraitsMenuContent({
            ...providerTraitsPickerInput,
            acpSection: "speed",
          })
        : undefined;
  const overflowHasNonDefaultState =
    (!composerOnAuto &&
      ((isTraitsHidden && hasNonDefaultTraitsOption) ||
        (isSpeedHidden && !speedAbsorbedIntoTraits && isAcpSpeedOn))) ||
    (isModeHidden &&
      ((planModeUiEnabled && !approvalModes?.plan && interactionMode === "plan") ||
        runtimeModeDiffersFromDefault));
  const showProviderSetup = showProviderUnavailable && !missingRoute;
  const composerControls = showProviderSetup ? (
    <ComposerControl
      type="button"
      disabled={!providerSetupInstanceId}
      onClick={() => {
        if (providerSetupInstanceId) {
          onOpenProviderSetup(providerSetupInstanceId);
        }
      }}
      data-chat-provider-unavailable="true"
      className="shrink-0"
    >
      <CircleAlertIcon className="size-4" />
      {agentToSetUp
        ? "Set up an agent"
        : providerSetupInstanceId
          ? "Open provider settings"
          : "No provider available"}
    </ComposerControl>
  ) : (
    <>
      {composerControlsCollapsed &&
      restingControlsHost !== null &&
      restingControlsHaveLeadingContext ? (
        <ComposerControlSeparator
          size="xs"
          className="@max-[400px]/composer-surface:hidden"
          data-resting-controls-separator="true"
        />
      ) : null}
      {/* Rendered here, not through the picker: a new render prop on every keystroke made the
          memoized picker re-render as you type. */}
      {autoModelOffered &&
      settings.autoModelEnabled &&
      !autoModelSelected &&
      !missingRoute &&
      multipleModelSelections === null &&
      !hasTimelineEntries &&
      !threadStarted &&
      !threadShellStarted &&
      (routeKind === "draft" || (hasThreadShell && activeThreadId !== null)) &&
      !composerDraft.autoModel?.sent ? (
        <AutoModelSuggestion
          anchor={autoModelAnchor}
          key={composerDraftTargetKey}
          target={composerDraftTarget}
          environmentId={environmentId}
          text={prompt}
          attachmentCount={composerImages.length + composerFiles.length}
          currentSelection={selectedModelSelection}
          models={modelOptionsByInstance}
          pickerOpen={isComposerModelPickerOpen}
          busy={isSendBusy || providerCatalogPending}
          onSelect={(selection) => {
            setMultipleModelSelections(null);
            onProviderModelSelectProp(selection.instanceId, selection.model, {
              ...(selection.options ? { options: selection.options } : {}),
              focusComposer: false,
              // A suggestion fits this one task; new chats keep starting on the usual model.
              remember: false,
            });
          }}
        />
      ) : null}
      <ProviderModelPicker
        environmentId={environmentId}
        compact={false}
        isComposerOwned
        {...(autoModelOffered
          ? {
              onSelectAuto: onSelectAutoModel,
              autoSelected: autoModelSelected,
              autoOpensChat: autoModelOpensChat,
            }
          : {})}
        autoMenu={autoMenu}
        autoTag={autoTag}
        onAutoModelAnchor={setAutoModelAnchor}
        // The trigger grows away from this edge when its label changes. The wider picker with
        // its Reasoning column opens from the trigger's start so it stays over the composer.
        popupAlign={composerControlsCollapsed || modelReasoningColumn ? "start" : "end"}
        disabled={providerCatalogPending || isSendBusy}
        {...(showModelComparisonAction && multipleModelSelections !== null
          ? {
              selectedModels: multipleModelSelections,
              onToggleModel: (
                instanceId: ProviderInstanceId,
                model: string,
                options?: ReadonlyArray<ProviderOptionSelection>,
              ) => {
                const current = multipleModelSelections ?? [selectedModelSelection];
                const matchesModel = (selection: ModelSelection) => {
                  if (selection.instanceId !== instanceId) return false;
                  const entry = providerInstanceEntries.find(
                    (entry) => entry.instanceId === selection.instanceId,
                  );
                  const resolvedModel = resolveModelPickerSelectedModel({
                    driverKind: entry?.driverKind,
                    model: selection.model,
                    options: modelOptionsByInstance.get(selection.instanceId) ?? [],
                  });
                  return (resolvedModel?.slug ?? selection.model) === model;
                };
                const existing = current.find(matchesModel);
                if (
                  existing &&
                  options &&
                  (existing.options?.length !== options.length ||
                    options.some(
                      (option, index) =>
                        existing.options?.[index]?.id !== option.id ||
                        existing.options?.[index]?.value !== option.value,
                    ))
                ) {
                  setMultipleModelSelections(
                    current.map((selection) =>
                      matchesModel(selection)
                        ? createModelSelection(instanceId, model, options)
                        : selection,
                    ),
                  );
                  if (
                    selectedModelSelection.instanceId === instanceId &&
                    matchesModel(selectedModelSelection)
                  ) {
                    onProviderModelSelect(instanceId, model, { options, focusComposer: false });
                  }
                  return;
                }
                const exists = existing !== undefined;
                // A model added by Shift-click brings the options chosen for it before.
                const remembered =
                  useComposerDraftStore.getState().stickyOptionsByModelByProvider[instanceId]?.[
                    model
                  ];
                const next = exists
                  ? current.filter((selection) => !matchesModel(selection))
                  : [...current, createModelSelection(instanceId, model, options ?? remembered)];
                if (!exists && next.length >= 2 && comparisonSelectionError(next)) return;
                setMultipleModelSelections(next);
              },
            }
          : {})}
        activeInstanceId={pickerSelection?.instanceId ?? selectedInstanceId}
        model={pickerSelection?.model ?? selectedModelForPickerWithCustomFallback}
        lockedProvider={lockedProvider}
        lockedContinuationGroupKey={lockedContinuationGroupKey}
        instanceEntries={providerInstanceEntries}
        keybindings={keybindings}
        modelOptionsByInstance={modelOptionsByInstance}
        size={composerControlsCollapsed ? "xs" : "sm"}
        triggerClassName={
          composerControlsCollapsed
            ? cn(
                "min-w-13 shrink text-xs!",
                !showInlineRestingControls &&
                  "@max-[640px]/composer-surface:[&_[data-chat-provider-model-picker-label]]:w-0 @max-[640px]/composer-surface:[&_[data-chat-provider-model-picker-label]]:ms-0 @max-[640px]/composer-surface:[&_[data-chat-provider-model-picker-label]]:flex-none @max-[640px]/composer-surface:[&_[data-chat-provider-model-picker-effort]]:hidden @max-[640px]/composer-surface:[&_[data-auto-model-tag]]:hidden",
              )
            : // Room for the start of the name; the access label gives way before it.
              "min-w-13 @max-[640px]/composer-surface:min-w-28"
        }
        terminalOpen={terminalOpen}
        open={isComposerModelPickerOpen}
        instanceIndicatorBackground={
          composerControlsCollapsed
            ? "color-mix(in srgb, var(--chat-composer-glass-surface) var(--glass-opacity), transparent)"
            : "var(--contrast-input)"
        }
        {...(composerProviderState.modelPickerIconClassName || composerControlsCollapsed
          ? {
              activeProviderIconClassName: cn(
                composerProviderState.modelPickerIconClassName,
                composerControlsCollapsed &&
                  // Package glyphs get opaque fills and one opacity, so overlapping paths don't band.
                  "fill-muted-foreground/70! text-muted-foreground/70! [&_path]:fill-muted-foreground/70! [&_rect]:fill-muted-foreground/70! [&_[data-icon-detail]]:fill-transparent! [&[data-provider-package-icon]]:opacity-70 [&[data-provider-package-icon]_path:not([data-icon-detail])]:fill-muted-foreground!",
              ),
            }
          : {})}
        onOpenChange={setIsComposerModelPickerOpen}
        getModelDisabledReason={pickerModelDisabledReason}
        activeModelOptions={selectedModelSelection.options}
        accountSession={_isServerThread ? "running" : "new"}
        usedInstanceIds={usedInstanceIds}
        balanceAccounts={settings.balanceAccounts}
        accountPinned={accountPinned}
        {...(modelReasoningColumn
          ? {
              reasoningColumn: modelReasoningColumn,
              triggerEffort: modelEffort,
              triggerShortcut: "composer.effort",
            }
          : {})}
        onInstanceModelChange={onPickerModelChangeStable}
        onOpenProviderSetup={onOpenProviderSetup}
      />

      <>
        {restingBlockDefs.map((def) => {
          const hidden = hiddenRestingBlockIds.includes(def.id);
          const iconOnly = iconOnlyRestingBlockIds.includes(def.id);
          return (
            <div
              key={def.id}
              data-resting-block={def.id}
              data-composer-block-icon-only={iconOnly ? "true" : "false"}
              aria-hidden={hidden || undefined}
              inert={hidden || undefined}
              className={cn(
                "flex w-max min-w-max shrink-0 items-center gap-1",
                hidden && "pointer-events-none invisible absolute",
                iconOnly &&
                  "[&_[data-composer-control-label]]:pointer-events-none [&_[data-composer-control-label]]:invisible [&_[data-composer-control-label]]:absolute [&_[data-composer-control-label]]:w-max [&_[data-composer-control-label]]:max-w-none [&_[data-composer-control-compact-icon]]:[visibility:inherit] [&_[data-composer-control-compact-icon]]:relative",
              )}
            >
              {def.content}
            </div>
          );
        })}
        <div
          data-resting-controls-overflow
          aria-hidden={!showRestingControlsOverflow || undefined}
          inert={!showRestingControlsOverflow || undefined}
          className={cn(
            "min-w-0 shrink-0",
            !showRestingControlsOverflow && "pointer-events-none invisible absolute",
          )}
        >
          <CompactComposerControlsMenu
            interactionMode={interactionMode}
            runtimeMode={compatibleRuntimeMode}
            providerDriver={selectedProvider}
            runtimeModeOptions={compatibleRuntimeModeOptions}
            size={composerControlsCollapsed ? "xs" : "sm"}
            hidden={composerControlsHidden || !showRestingControlsOverflow}
            showInteractionModeToggle={planModeUiEnabled && !approvalModes?.plan && isModeHidden}
            showRuntimeMode={isModeHidden}
            hasNonDefaultState={overflowHasNonDefaultState}
            traitsMenuContent={overflowTraitsMenuContent}
            onToggleInteractionMode={toggleInteractionMode}
            onRuntimeModeChange={handleRuntimeModeChange}
          />
        </div>
      </>
    </>
  );
  const showTasksTab =
    !hasBannerItems &&
    !showComposerTopDrawer &&
    !isTasksDrawerOpen &&
    !isComposerCollapsedMobile &&
    activeTasksProgress !== null &&
    activeTaskSteps !== null &&
    activeTasksProgress.totalSteps > 0;
  const activityStackContent = hasBannerItems ? (
    shownSyncPhase ? (
      <ComposerActivityRow phase={shownSyncPhase} failed={props.threadSyncFailed} />
    ) : !hasBlockingComposerTopDrawer && activeTasksProgress && activeTaskSteps ? (
      <ComposerTasksContent
        expanded={isTasksDrawerOpen}
        onToggle={toggleTasksDrawerStable}
        progress={activeTasksProgress}
        steps={activeTaskSteps}
      />
    ) : null
  ) : null;
  const activityStackItem: ComposerBannerStackContent | null = activityStackContent
    ? {
        id: "composer-activity",
        variant: "default",
        priority: "activity",
        content: activityStackContent,
      }
    : null;
  const bannerStackItems = activityStackItem
    ? [activityStackItem, ...props.bannerItems]
    : props.bannerItems;
  useEffect(() => {
    if (activeTasksProgress === null || activeTaskSteps === null) {
      setIsTasksDrawerOpen(false);
    }
  }, [activeTaskSteps, activeTasksProgress]);

  useEffect(() => {
    if (hasBlockingComposerTopDrawer) {
      setIsTasksDrawerOpen(false);
    }
  }, [hasBlockingComposerTopDrawer]);

  useEffect(() => {
    setIsTasksDrawerOpen(false);
  }, [activeThreadId]);

  // Close the stash menu whenever the trigger-driven command menu opens so
  // the two popovers never stack in the same layer, and when the user
  // resumes typing (the menu is a transient picker, not a panel).
  useEffect(() => {
    if (composerMenuOpen) {
      setIsStashMenuOpen(false);
    }
  }, [composerMenuOpen]);
  const closeStashMenuStable = useStableCallback(() => {
    if (isStashMenuOpen) setIsStashMenuOpen(false);
  });
  useEffect(() => {
    closeStashMenuStable();
  }, [closeStashMenuStable, prompt]);
  useLayoutEffect(() => {
    if (usePromptStashStore.getState().entries.length === 0) closeStashMenuStable();
  }, [closeStashMenuStable, composerTopDrawerScopeKey]);

  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      if (splitPane?.focused === false) return;
      const comparisonMember = composerFormRef.current?.closest("[data-comparison-member]");
      if (
        comparisonMember &&
        event.target instanceof Node &&
        !comparisonMember.contains(event.target)
      )
        return;
      const command = resolveShortcutCommand(event, keybindings, {
        matchCommand: (candidate) => candidate === "composer.stash",
        readContext: () => ({
          terminalFocus: getTerminalFocusOwner() !== null,
          terminalOpen,
          modelPickerOpen: isComposerModelPickerOpen,
        }),
      });
      if (command !== "composer.stash") return;
      // Always claim the shortcut so the browser save dialog never opens,
      // even when the composer is in a state that can't stash.
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || isCommandPaletteOpen() || isRevertingCheckpoint) {
        return;
      }
      if (event.target instanceof Element && event.target.closest("[data-composer-stash-drawer]")) {
        setIsStashMenuOpen(false);
        return;
      }
      // Someone typing elsewhere, such as in an open file, means to save that.
      if (
        isEditableFocused(event.target) &&
        !(event.target instanceof Node && composerFormRef.current?.contains(event.target))
      ) {
        return;
      }
      if (pendingUserInputs.length > 0 && !isComposerApprovalBlocked) {
        setIsStashMenuOpen((open) => !open);
        return;
      }
      if (isComposerApprovalBlocked || projectSelectionRequired || activePendingProgress !== null) {
        return;
      }
      void stashCurrentPromptStable();
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [
    splitPane?.focused,
    activePendingProgress,
    isComposerApprovalBlocked,
    isComposerModelPickerOpen,
    keybindings,
    pendingUserInputs.length,
    projectSelectionRequired,
    stashCurrentPromptStable,
    isRevertingCheckpoint,
    terminalOpen,
  ]);

  // ------------------------------------------------------------------
  // Callbacks: attachments
  // ------------------------------------------------------------------
  /** Whether this chat runs on this Mac, so files can be linked where they are. */
  const linksLocalFiles = () =>
    window.desktopBridge?.getPathForFile !== undefined &&
    folderDropTarget({
      localEnvironmentDisabled: isLocalEnvironmentDisabled(),
      environmentId,
      primaryEnvironmentId,
    }) === "local";
  const reportLinkedFiles = (paths: ReadonlyArray<string>) => {
    toastManager.add({
      type: "info",
      title:
        paths.length === 1
          ? `Linked ${paths[0]!.split("/").at(-1)} instead of attaching it`
          : `Linked ${paths.length} files instead of attaching them`,
      description:
        paths.length === 1
          ? "It's too big to copy, so the agent reads it where it is on this Mac."
          : "They're too big to copy, so the agent reads them where they are on this Mac.",
      data: { hideCopyButton: true },
    });
  };

  const promptInsertionBlocked =
    isConnecting ||
    isComposerApprovalBlocked ||
    pendingUserInputs.length > 0 ||
    projectSelectionRequired;
  const addComposerAttachments = async (
    files: Array<File | { path: string }>,
    options?: {
      readonly source?: ChatFileAttachment["source"];
      readonly selection?: { start: number; end: number };
      readonly skipImageInlineChip?: boolean;
      readonly clipboardError?: string | null;
      readonly clipboardPreviewId?: string;
      readonly additionOrder?: number;
      readonly folders?: ReadonlySet<File>;
      readonly insertion?: ComposerAttachmentInsertion | undefined;
      /** Text that was copied with the files. It goes into the message with them, as one edit. */
      readonly caption?: Pick<DataTransfer, "getData"> | undefined;
    },
  ): Promise<boolean> => {
    const additionOrder = options?.additionOrder ?? nextAttachmentOrder();
    const caption = options?.caption;
    const pasteCaption = (
      references: ReadonlyArray<ComposerInlineReference>,
      onUndone?: () => void,
    ) => {
      if (!caption) return;
      insertAttachmentReferencesForDraft({
        target: composerDraftTarget,
        // The box of a question belongs to the question, and it holds no chips.
        liveAttachmentTargetKey: showsAttachmentDraft()
          ? composerTargetKey(composerDraftTarget)
          : "",
        livePrompt: questionAttachmentTarget
          ? (getComposerDraft(composerDraftTarget)?.prompt ?? "")
          : promptRef.current,
        text: readPastedPlainText(caption),
        references,
        insertReferences: () => {
          composerEditorRef.current?.pasteWithFiles({
            clipboardData: caption,
            references,
            insertion: options.insertion,
            onUndone,
          });
          return true;
        },
      });
    };
    if (!activeThreadId || isRevertingCheckpointRef.current) {
      pasteCaption([]);
      return false;
    }
    if (files.length === 0 && !options?.clipboardError) {
      pasteCaption([]);
      return false;
    }
    if (
      pendingUserInputs.length > 0 &&
      (!supportsQuestionAttachments ||
        activePendingProgress?.activeQuestion?.allowCustomAnswer === false ||
        activePendingIsResponding)
    ) {
      toastManager.add({
        type: "error",
        title: "This question cannot accept attachments.",
      });
      pasteCaption([]);
      return false;
    }
    // Captured before the awaits below: the user may switch threads while a
    // large image is being compressed, and the attachments and errors belong
    // to the thread the paste happened in.
    const threadId = activeThreadId;
    // Images landing with no prose live on the shelf with no chip. Read before
    // the awaits below: compression is async and the prompt may change while it
    // runs. An explicit selection replace and states where the editor refuses
    // input (connecting, approval, pending questions, project selection) still
    // get chips so the image is never invisible, unless paste-as-text explicitly
    // requests no inline image chip.
    const imagesJoinText =
      options?.selection !== undefined ||
      promptInsertionBlocked ||
      stripInlineContextReferences(getComposerDraft(composerDraftTarget)?.prompt ?? "").trim()
        .length > 0;

    // Validation happens synchronously so concurrent pastes see each other:
    // accepted files reserve their attachment slots (via the pending counter)
    // before the first await, keeping the total under the limit.
    // The clipboard preview already holds one of these slots.
    let reservedCount = countReservedAttachments() - (options?.clipboardPreviewId ? 1 : 0);
    // A pick that matches a needs-reattach marker replaces it in the draft, so
    // it must not consume a slot; a draft full of markers would otherwise hit
    // the capacity error before the replacement path could run.
    const reattachMarkers = (getComposerDraft(attachmentDraftTarget)?.files ?? []).filter(
      composerFileNeedsReattach,
    );
    const replacedReattachMarkerIds = new Set<string>();
    const acceptedImages: Array<{ id: string; file: File }> = [];
    const acceptedFiles: ComposerFileAttachment[] = [];
    let newFileSlots = 0;
    // Keep Finder order across deduplication and compression. A link has no upload id.
    const order: Array<{ id: string } | { path: string; folder?: boolean }> = [];
    const canLinkLocalFiles = linksLocalFiles();
    // Finder may have skipped a file. Accepting the others must not clear that warning.
    const leftOut: string[] = options?.clipboardError ? [options.clipboardError] : [];
    let overLimit = 0;
    for (const file of files) {
      if (!("name" in file)) {
        order.push(file);
        continue;
      }
      if (options?.folders?.has(file)) {
        const path = canLinkLocalFiles
          ? resolveDroppedFolderPath(file, window.desktopBridge?.getPathForFile)
          : null;
        if (path) order.push({ path, folder: true });
        else
          leftOut.push(
            canLinkLocalFiles
              ? `Couldn't get the path of "${file.name}". Type the folder path with @ instead.`
              : "Folders can only be pasted into chats on this computer in the desktop app.",
          );
        continue;
      }
      const attachmentKind = classifyComposerAttachmentFile(file);
      const fileMimeType = attachmentKind === "file" ? composerFileMimeType(file) : file.type;
      const matchingReattachMarker =
        attachmentKind === "file"
          ? reattachMarkers.find(
              (marker) =>
                !replacedReattachMarkerIds.has(marker.id) &&
                composerFileMatchesReattachMarker(marker, {
                  name: file.name || "file",
                  mimeType: fileMimeType,
                  sizeBytes: file.size,
                }),
            )
          : undefined;
      if (matchingReattachMarker) {
        replacedReattachMarkerIds.add(matchingReattachMarker.id);
      }
      if (!matchingReattachMarker && reservedCount >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        overLimit += 1;
        // Keep scanning: a later file in this batch can still replace a
        // needs-reattach marker without needing a free slot.
        continue;
      }
      if (attachmentKind === "image") {
        const image = { id: randomUUID(), file: normalizeComposerImageFileMimeType(file) };
        acceptedImages.push(image);
        order.push(image);
      } else {
        if (fileStagingLimit === null) {
          leftOut.push("This server does not accept file attachments right now.");
          continue;
        }
        if (file.size <= 0) {
          leftOut.push(`'${file.name}' is empty or could not be read.`);
          continue;
        }
        // On this Mac a big file is linked where it is, even if it could be sent.
        const localPath =
          canLinkLocalFiles && file.size > PROVIDER_SEND_TURN_MAX_FILE_BYTES
            ? resolveDroppedFolderPath(file, window.desktopBridge?.getPathForFile)
            : null;
        if (localPath !== null) {
          order.push({ path: localPath });
          continue;
        }
        if (file.size > fileStagingLimit) {
          leftOut.push(fileAttachmentTooLargeMessage(file.name, fileStagingLimit));
          continue;
        }
        const attachmentFile =
          file.type === fileMimeType
            ? file
            : new File([file], file.name, { type: fileMimeType, lastModified: file.lastModified });
        const accepted: ComposerFileAttachment = {
          type: "file",
          additionOrder,
          id: randomUUID(),
          name: attachmentFile.name || "file",
          mimeType: fileMimeType,
          sizeBytes: attachmentFile.size,
          file: attachmentFile,
          ...(options?.source ? { source: options.source } : {}),
        };
        acceptedFiles.push(accepted);
        if (!matchingReattachMarker) newFileSlots++;
        order.push(accepted);
      }
      if (!matchingReattachMarker) {
        reservedCount += 1;
      }
    }
    const error = attachmentsLeftOutMessage(leftOut, overLimit);
    setThreadError(threadId, error);
    if (error !== null) heldSendRef.current = null;
    // Linked files are text in the message, so images among them keep their place with a chip.
    const imageAttachmentsGetChips =
      caption !== undefined ||
      (!options?.skipImageInlineChip &&
        (imagesJoinText ||
          (options?.insertion && acceptedFiles.length > 0) ||
          order.some((item) => "path" in item)));
    const pendingInsertion =
      options?.insertion ??
      (acceptedImages.length > 0 && imageAttachmentsGetChips
        ? composerEditorRef.current?.captureAttachmentInsertion()
        : undefined);
    // Publish the files with their chips. A keystroke while a file has no chip removes it.
    const insertBatch = (images: ReadonlyArray<Pick<ComposerImageAttachment, "id" | "name">>) => {
      const storedIds = new Set(addComposerDraftFiles(attachmentDraftTarget, acceptedFiles));
      const storedFiles = acceptedFiles.filter((file) => storedIds.has(file.id));
      if (
        typeof attachmentDraftTarget === "string" &&
        attachmentDraftTarget.startsWith("queued-edit:") &&
        supportsAttachmentUploads &&
        canOperateThread
      ) {
        for (const file of storedFiles)
          startAttachmentUpload({ environmentId, image: file, draftTarget: attachmentDraftTarget });
      }
      if (options?.source?._tag === "pasted-text" && storedFiles.length > 0) {
        const attached = storedFiles[0]!;
        toastManager.add({
          type: "info",
          title: `Large paste attached as ${attached.name}`,
          description: `${formatAttachmentSize(attached.sizeBytes)} · Use ${
            isMacPlatform(navigator.platform) ? "⌘⇧V" : "Ctrl+Shift+V"
          } to keep a large paste inline.`,
          data: { hideCopyButton: true },
        });
      }

      const stored = new Map<string, ComposerContextReference>();
      for (const file of storedFiles) stored.set(file.id, fileContextReference(file));
      if (imageAttachmentsGetChips) {
        for (const image of images) stored.set(image.id, imageContextReference(image));
      }
      const paths: string[] = [];
      const references: ComposerInlineReference[] = [];
      for (const item of order) {
        if ("path" in item) {
          if (!item.folder) paths.push(item.path);
          if (!promptInsertionBlocked) references.push({ path: item.path });
        } else {
          const reference = stored.get(item.id);
          if (reference) references.push(reference);
        }
      }
      if (caption) {
        // A question keeps its files beside the answer. Undoing the text takes them back as well.
        pasteCaption(questionAttachmentTarget ? [] : references, () => {
          if (!questionAttachmentTarget) return;
          const ids = new Set(images.map((image) => image.id));
          removePreparingComposerImages(attachmentTargetKey, ids);
          for (const id of ids) removeComposerImageFromDraft(id);
          for (const file of storedFiles) removeComposerFileFromDraft(file.id);
        });
        if (paths.length > 0) reportLinkedFiles(paths);
        return true;
      }
      if (!references.length && !questionAttachmentTarget && showsAttachmentDraft()) {
        options?.insertion?.recordShelfImages(images.map((image) => image.id));
      }
      const draft = getComposerDraft(attachmentDraftTarget);
      const later = new Set<string>();
      for (const file of draft?.files ?? []) {
        if (file.additionOrder !== undefined && file.additionOrder > additionOrder)
          later.add(fileContextReference(file).contextId);
      }
      for (const image of draft?.images ?? []) {
        if (image.additionOrder !== undefined && image.additionOrder > additionOrder)
          later.add(imageContextReference(image).contextId);
      }
      const inserted = insertAttachmentReferences(
        references,
        later,
        options?.selection,
        pendingInsertion,
      );
      if (inserted && !promptInsertionBlocked) {
        if (paths.length) reportLinkedFiles(paths);
      } else if (order.some((item) => "path" in item)) showComposerBusyToast();
      return inserted;
    };
    if (acceptedImages.length === 0) return insertBatch([]);

    const imageName = (file: File) => file.name || "image";
    // The text cannot wait until the pictures are ready, and undo has to take back both. So their
    // chips come with the text, and each picture joins the draft behind its chip.
    if (caption) insertBatch(acceptedImages.map(({ id, file }) => ({ id, name: imageName(file) })));
    const placeholders = acceptedImages.map(({ id, file }) => {
      pendingDraftWork.begin(attachmentTargetKey);
      if (questionAttachmentTarget)
        changeQuestionAttachmentPreparation(questionAttachmentTarget, 1);
      return {
        id,
        name: imageName(file),
        file,
        onFinish: () => {
          pendingDraftWork.end(attachmentTargetKey);
          if (questionAttachmentTarget)
            changeQuestionAttachmentPreparation(questionAttachmentTarget, -1);
        },
      };
    });
    addPreparingComposerImages(attachmentTargetKey, placeholders, options?.clipboardPreviewId);
    if (options?.insertion && !caption) {
      pendingPasteRef.current = {
        insertion: options.insertion,
        targetKey: attachmentTargetKey,
        imageIds: new Set(placeholders.map((image) => image.id)),
      };
    }
    // Removing a preparing picture releases its own claim, not the rest of a mixed paste.
    const mixed = order.length > acceptedImages.length;
    if (mixed) pendingDraftWork.begin(attachmentTargetKey);
    const releaseFiles =
      newFileSlots > 0 && !caption
        ? reserveAttachmentSlots(pendingThreadImportsRef.current, attachmentTargetKey, newFileSlots)
        : undefined;
    const preparedOutcome = await runAsyncFinally(
      async () => {
        const prepared: Array<
          {
            id: string;
            file: File;
          } & ReturnType<typeof compressedImageOriginalFields>
        > = [];
        const errors = new Map<string, string>();
        for (const image of placeholders) {
          const compressed = await prepareImageWhileActive(attachmentTargetKey, image, (file) =>
            prepareImageForAttachment(file, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES),
          );
          if (!compressed) continue;
          if (!compressed.ok) {
            errors.set(
              image.id,
              compressed.reason === "unreadable"
                ? `'${image.name}' could not be read as an image.`
                : `'${image.name}' is too large to attach, even after compression.`,
            );
            continue;
          }
          // The draft dedupes images by their bytes, so read them before publishing.
          await readComposerImageBytes(compressed.file);
          prepared.push({
            id: image.id,
            file: compressed.file,
            ...compressedImageOriginalFields(compressed),
          });
        }
        await earlierImagesJoined(attachmentTargetKey, placeholders);
        pendingInsertion?.dispose();
        const questionDiscarded =
          questionAttachmentTarget !== null &&
          !useQuestionAttachmentPreparation.getState().counts[questionAttachmentTarget];
        const activeIds = removePreparingComposerImages(
          attachmentTargetKey,
          new Set(placeholders.map((image) => image.id)),
        );
        if (questionDiscarded) return false;
        const nextImages = prepared
          .filter((image) => activeIds.has(image.id))
          .map((image) => ({
            type: "image" as const,
            additionOrder,
            id: image.id,
            name: imageName(image.file),
            mimeType: image.file.type,
            sizeBytes: image.file.size,
            previewUrl: URL.createObjectURL(image.file),
            file: image.file,
            ...(image.originalFile ? { originalFile: image.originalFile } : {}),
            ...(image.original ? { original: image.original } : {}),
            ...(image.sentSize ? { sentSize: image.sentSize } : {}),
          }));
        if (caption && !questionAttachmentTarget) {
          publishCaptionedImages(
            nextImages,
            placeholders.map((image) => image.id),
          );
        }
        const storedImageIds = new Set(
          caption && !questionAttachmentTarget
            ? (getComposerDraft(attachmentDraftTarget)?.images ?? []).map((image) => image.id)
            : nextImages.length === 1 && nextImages[0]
              ? addComposerImage(nextImages[0])
              : nextImages.length > 1
                ? addComposerImagesToDraft(nextImages)
                : [],
        );
        const storedImages = nextImages.filter((image) => storedImageIds.has(image.id));
        if (
          storedImages.length > 0 &&
          ((typeof attachmentDraftTarget === "string" &&
            attachmentDraftTarget.startsWith("queued-edit:")) ||
            !showsAttachmentDraft())
        ) {
          void persistQueuedEditImages(attachmentDraftTarget);
        }
        const unusable = [...errors].flatMap(([id, reason]) => (activeIds.has(id) ? [reason] : []));
        if (unusable.length > 0) {
          setThreadError(
            threadId,
            attachmentsLeftOutMessage([...(error ? [error] : []), ...unusable], 0),
          );
          heldSendRef.current = null;
        }
        releaseFiles?.();
        return caption ? true : insertBatch(storedImages);
      },
      () => {
        releaseFiles?.();
        if (mixed) pendingDraftWork.end(attachmentTargetKey);
        pendingInsertion?.dispose();
        removePreparingComposerImages(
          attachmentTargetKey,
          new Set(placeholders.map((image) => image.id)),
        );
      },
    );
    return preparedOutcome;
  };

  /**
   * Pictures whose chips are in the text already. One whose chip was undone meanwhile stays out of
   * the message, and is kept for a redo. A chip whose picture failed goes.
   */
  const publishCaptionedImages = (
    images: ReadonlyArray<ComposerImageAttachment>,
    chipIds: ReadonlyArray<string>,
  ) => {
    const referenced = new Set(
      collectInlineContextIds(getComposerDraft(composerDraftTarget)?.prompt ?? ""),
    );
    const contextIdOf = (id: string) => imageContextReference({ id, name: "" }).contextId;
    const wanted = images.filter((image) => referenced.has(contextIdOf(image.id)));
    for (const image of images) {
      if (wanted.includes(image)) continue;
      URL.revokeObjectURL(image.previewUrl);
      removedAttachmentContextPayloadsRef.current.images.set(contextIdOf(image.id), image);
    }
    // The chip says this picture belongs here, also when the message holds the same one already.
    const stored = new Set(
      addComposerDraftImages(attachmentDraftTarget, wanted, { allowDuplicates: true }),
    );
    for (const id of chipIds) {
      if (!stored.has(id) && referenced.has(contextIdOf(id))) removeComposerImageFromDraft(id);
    }
  };

  /**
   * Chips for freshly attached files land at the caret; when the editor cannot take
   * input (approval, pending questions) they are appended so the file is never invisible.
   * Images skip this when they land with no prose and the editor takes input:
   * the shelf thumbnail is enough.
   */
  const insertAttachmentReferences = (
    references: ReadonlyArray<ComposerInlineReference>,
    later: ReadonlySet<string>,
    selection?: { start: number; end: number },
    pendingInsertion?: ComposerAttachmentInsertion,
  ): boolean => {
    if (references.length === 0) return false;
    // Question answers carry attachments beside the answer, never as chips. Falling back to
    // the thread prompt here would hide the file behind a reference the question never shows.
    if (questionAttachmentTarget) return false;
    return insertAttachmentReferencesForDraft({
      target: composerDraftTarget,
      liveAttachmentTargetKey: attachmentTargetKeyRef.current,
      livePrompt: promptRef.current,
      references,
      later,
      insertReferences: (before) => {
        if (pendingInsertion?.insert(references)) return true;
        if (before !== undefined && !selection) {
          const caret = readComposerSnapshot().expandedCursor;
          const edit = inlineContextReferenceReplacement(
            promptRef.current,
            { start: before, end: before },
            references,
          );
          return applyPromptReplacement(edit.start, edit.end, edit.text, {
            expandedCursorAfterReplace: caret < before ? caret : caret + edit.text.length,
          });
        }
        // A large paste can replace the last chip for a file. Let the editor record
        // that deletion so the attachment leaves the draft and comes back on undo.
        if (selection && selection.start !== selection.end) {
          const insertion = composerEditorRef.current?.captureAttachmentInsertion();
          if (insertion?.insert(references)) return true;
        }
        if (!selection && promptInsertionBlocked) {
          setPrompt(ensureInlineContextReferences(promptRef.current, references));
          return true;
        }
        const start = selection?.start ?? readComposerSnapshot().expandedCursor;
        const edit = inlineContextReferenceReplacement(
          promptRef.current,
          { start, end: selection?.end ?? start },
          references,
        );
        return applyPromptReplacement(edit.start, edit.end, edit.text);
      },
    });
  };

  const attachmentCount = standaloneComposerImages.length + composerFiles.length;
  const editingDraft =
    !activePendingProgress &&
    !isComposerApprovalBlocked &&
    !isEditingQueuedMessage &&
    !isSendBusy &&
    !activePendingIsResponding &&
    !isConnecting &&
    !projectSelectionRequired;
  const [removal, setRemoval] = useState<{
    target: string;
    prompt: string;
    count: number;
    undo: () => boolean;
  } | null>(null);
  if (
    removal &&
    (!editingDraft ||
      removal.target !== attachmentTargetKey ||
      removal.prompt !== prompt ||
      attachmentCount > 0)
  ) {
    setRemoval(null);
  }

  const removeAllAttachments = useStableCallback(() => {
    const editor = composerEditorRef.current;
    if (!editor || !editingDraft || attachmentCount < 2) return;
    if (
      pendingDraftWork.has(attachmentTargetKey) ||
      countPreparingComposerImages(attachmentTargetKey) ||
      uncommittedSnapShotIds.length
    ) {
      toastManager.add({ type: "info", title: "Wait for attachments to finish loading." });
      return;
    }
    const warning = editor.pendingInputWarning();
    if (warning) {
      toastManager.add({ type: "info", title: warning });
      return;
    }
    const undo = editor.removeAttachments({
      imageIds: standaloneComposerImages.map((image) => image.id),
      fileIds: composerFiles.map((file) => file.id),
    });
    if (!undo) return;
    setRemoval({
      target: attachmentTargetKey,
      prompt: editor.readSnapshot().value,
      count: attachmentCount,
      undo,
    });
    editor.focus();
  });

  const removeComposerImage = (imageId: string) => {
    const image = composerImagesRef.current.find((candidate) => candidate.id === imageId);
    const contextId = image ? imageContextReference(image).contextId : "";
    const references = collectComposerContextReferences(promptRef.current).filter(
      (reference) => reference.contextId === contextId,
    );
    // Pasting puts one reference in the text by itself, so a single one is no reason to ask.
    if (references.length <= 1) {
      removeComposerImageFromDraft(imageId);
      return;
    }
    const confirmation = requestConfirmDialog(
      `Remove ${image?.name ?? "this image"} from the message?\nIt is in your text ${references.length} times; removing it also removes every reference.`,
      { variant: "destructive" },
    );
    if (!confirmation) {
      removeComposerImageFromDraft(imageId);
      return;
    }
    void confirmation.then((confirmed) => {
      if (confirmed) removeComposerImageFromDraft(imageId);
    });
  };

  // ------------------------------------------------------------------
  // Callbacks: paste / drag
  // ------------------------------------------------------------------
  const foldPastedText = (
    plainText: string,
    bypassAutoAttachment: boolean,
    selectionOverride?: { start: number; end: number },
  ): boolean => {
    // Editor answers keep pasted text in the answer, regardless of paste size.
    if (isLiteralPendingAnswer) return false;
    const questionCanAttach =
      pendingUserInputs.length === 0 ||
      (supportsQuestionAttachments &&
        activePendingProgress?.activeQuestion?.allowCustomAnswer !== false &&
        !activePendingIsResponding);
    const hasAttachmentSlot = countReservedAttachments() < PROVIDER_SEND_TURN_MAX_ATTACHMENTS;
    const selection = selectionOverride ?? composerEditorRef.current?.readSelectionRange();
    const wouldExceedInputLimit = wouldTextPasteExceedLimit({
      valueLength: promptRef.current.length,
      selection: selection ?? { start: 0, end: 0 },
      textLength: plainText.length,
      maxLength: PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
    });
    const shouldFold =
      pastedTextDisposition({
        text: plainText,
        bypassAutoAttachment,
        wouldExceedInputLimit,
        canAttach: true,
      }) === "attachment";
    if (!shouldFold) {
      return false;
    }

    const canStageAttachment =
      Boolean(activeThreadId) &&
      !isRevertingCheckpointRef.current &&
      questionCanAttach &&
      hasAttachmentSlot;
    if (!canStageAttachment || fileStagingLimit === null) {
      if (!wouldExceedInputLimit) {
        return false;
      }
      toastManager.add({
        type: "error",
        title: "Pasted text is too large for this message",
        description: "Remove some text or an attachment, then paste again.",
        data: { hideCopyButton: true },
      });
      return true;
    }

    if (pastedTextFileNamesRef.current.targetKey !== attachmentTargetKey) {
      pastedTextFileNamesRef.current = { targetKey: attachmentTargetKey, names: new Set() };
    }
    const reservedNames = pastedTextFileNamesRef.current.names;
    for (const file of composerFilesRef.current) reservedNames.add(file.name);
    const foldedFileName = nextPastedTextFileName([...reservedNames]);
    reservedNames.add(foldedFileName);
    const foldedFile = new File([plainText], foldedFileName, {
      type: "text/plain;charset=utf-8",
    });
    if (foldedFile.size > fileStagingLimit) {
      reservedNames.delete(foldedFileName);
      if (!wouldExceedInputLimit) return false;
      toastManager.add({
        type: "error",
        title: "Pasted text is too large to attach",
        description: "Reduce the clipboard contents or save a smaller excerpt as a file.",
        data: { hideCopyButton: true },
      });
      return true;
    }

    void addComposerAttachments([foldedFile], {
      source: { _tag: "pasted-text" },
      ...(selection ? { selection } : {}),
    });
    return true;
  };

  /** Attaches what was pasted, and pastes the text copied with it unless that only names the files. */
  const attachPastedFiles = (
    files: File[],
    bypassAutoAttachment: boolean,
    transfer: DataTransfer,
  ) => {
    // The browser empties the event's clipboard once this handler returns.
    const copied = new Map(
      ["text/plain", "text/html", COMPOSER_CONTEXT_CLIPBOARD_MIME].map(
        (type) => [type, transfer.getData(type)] as const,
      ),
    );
    const clipboardData = { getData: (type: string) => copied.get(type) ?? "" };
    const items = Array.from(transfer.items ?? []).filter((item) => item.kind === "file");
    const folders = new Set(
      files.filter((_, index) => items[index]?.webkitGetAsEntry?.()?.isDirectory),
    );
    const targetKey = attachmentTargetKey;
    const plainText = clipboardData.getData("text/plain");
    const insertion = composerEditorRef.current?.captureAttachmentInsertion();
    const additionOrder = nextAttachmentOrder();
    // One editor transaction for the whole paste, even when Finder supplied only a preview.
    const attach = (
      pasted: Omit<Awaited<ReturnType<typeof resolvePastedComposerFiles>>, "names">,
      names: ReadonlyArray<string>,
      clipboardPreviewId?: string,
    ) => {
      const hasCaption = shouldPreserveTextWithPastedFiles(names, plainText);
      // Text too long for the message becomes a file of its own.
      const isFolded =
        hasCaption &&
        (readPastedComposerContext(clipboardData)?.records.length ?? 0) === 0 &&
        foldPastedText(plainText, bypassAutoAttachment);
      return addComposerAttachments(pasted.files, {
        additionOrder,
        skipImageInlineChip: bypassAutoAttachment,
        folders,
        insertion,
        clipboardError: pasted.error,
        ...(clipboardPreviewId && { clipboardPreviewId }),
        ...(hasCaption && !isFolded && { caption: clipboardData }),
      });
    };
    const readClipboardFiles = window.desktopBridge?.readClipboardFiles;
    // Finder gives Chromium a File even for a directory. The desktop clipboard read
    // skips directories, so use the original selection to keep folders in order.
    if (!readClipboardFiles || folders.size > 0 || !transfer.files.length) {
      void attach(
        { files, error: null },
        files.map((file) => file.name),
      ).finally(insertion?.dispose);
      return;
    }
    const previewFile = files.find((file) => classifyComposerAttachmentFile(file) === "image");
    if (!previewFile) {
      void withPendingDraftWork(targetKey, () =>
        resolvePastedComposerFiles(files, readClipboardFiles, linksLocalFiles()),
      )
        .then((pasted) => attach(pasted, pasted.names))
        .finally(insertion?.dispose);
      return;
    }
    const previewId = randomUUID();
    pendingDraftWork.begin(targetKey);
    if (questionAttachmentTarget) changeQuestionAttachmentPreparation(questionAttachmentTarget, 1);
    addPreparingComposerImages(targetKey, [
      {
        id: previewId,
        name: previewFile.name || "image",
        file: previewFile,
        onFinish: () => {
          pendingDraftWork.end(targetKey);
          if (questionAttachmentTarget)
            changeQuestionAttachmentPreparation(questionAttachmentTarget, -1);
        },
      },
    ]);
    const previewIds = new Set([previewId]);
    let isUndone = false;
    if (insertion) {
      pendingPasteRef.current = {
        insertion,
        targetKey,
        imageIds: previewIds,
        onUndone: () => {
          isUndone = true;
        },
      };
    }
    void resolvePastedComposerFiles(files, readClipboardFiles, linksLocalFiles())
      .then((pasted) => {
        const questionDiscarded =
          questionAttachmentTarget !== null &&
          !useQuestionAttachmentPreparation.getState().counts[questionAttachmentTarget];
        if (isUndone || questionDiscarded) return false;
        // Its picture was taken out of the strip, which leaves the words that came with it.
        if (!isPreparingComposerImage(targetKey, previewId))
          return attach({ files: [], error: null }, pasted.names);
        return attach(pasted, pasted.names, previewId);
      })
      .finally(() => {
        insertion?.dispose();
        removePreparingComposerImages(targetKey, previewIds);
      });
  };

  const onComposerPaste = (event: React.ClipboardEvent<HTMLElement>) => {
    const plainText = event.clipboardData.getData("text/plain");
    const html = event.clipboardData.getData("text/html");
    const bypassAutoAttachment = Date.now() <= pasteAsTextShortcutUntilRef.current;
    pasteAsTextShortcutUntilRef.current = 0;
    if (activeThreadId && clipboardPictureNotReady(event.clipboardData)) {
      event.preventDefault();
      event.stopPropagation();
      void addComposerAttachments([], {
        clipboardError: "The picture is still being copied. Paste again in a moment.",
      });
      return;
    }
    const files =
      event.clipboardData.files.length || bypassAutoAttachment
        ? Array.from(event.clipboardData.files)
        : embeddedClipboardPictures(html);
    // Claimable pastes go through even when agent questions are pending or the
    // composer is at its attachment limit: `addComposerAttachments` surfaces
    // those as a toast and a thread error. An early return here would swallow
    // the paste with no feedback.
    if (
      files.length > 0 &&
      activeThreadId &&
      shouldHandleComposerAttachmentPaste({ files, plainText, html, bypassAutoAttachment })
    ) {
      event.preventDefault();
      event.stopPropagation();
      attachPastedFiles(files, bypassAutoAttachment, event.clipboardData);
      return;
    }

    // Copied T3 chips need the structured importer to bring their records and files along.
    if ((readPastedComposerContext(event.clipboardData)?.records.length ?? 0) > 0) return;
    if (!foldPastedText(plainText, bypassAutoAttachment)) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
  };

  const insertComposerText = (
    text: string,
    position: "cursor" | "end",
    options?: {
      ensureLeadingBoundary?: boolean;
      citationCommentAnchor?: AssistantCitationSourceAnchor;
      clipboardData?: DataTransfer;
    },
  ): boolean => {
    if (
      text.length === 0 ||
      promptInsertionBlocked ||
      (options?.citationCommentAnchor && !composerEditorRef.current)
    ) {
      return false;
    }
    if (options?.clipboardData) {
      text = importPastedComposerText(options.clipboardData, importContextFragment);
    }
    const prompt = promptRef.current;
    const cursor = position === "cursor" ? readComposerSnapshot().expandedCursor : prompt.length;
    const boundary = options?.ensureLeadingBoundary ? leadingBoundary(prompt, cursor) : "";
    const rangeEnd = extendReplacementRangeForTrailingSpace(prompt, cursor, text);
    return applyPromptReplacement(
      cursor,
      rangeEnd,
      `${boundary}${text}`,
      options?.citationCommentAnchor
        ? {
            citationComment: {
              start: cursor + boundary.length,
              sourceAnchor: options.citationCommentAnchor,
              // An existing space after the cursor is consumed and re-emitted, so it stays.
              insertedSpaces: { before: boundary !== "", after: rangeEnd === cursor },
            },
            focusEditorAfterReplace: false,
          }
        : undefined,
    );
  };
  const insertComposerTextStable = useStableCallback(insertComposerText);

  const insertComposerTextAtEnd: ChatComposerHandle["insertTextAtEnd"] = (text, options) => {
    const inserted = insertComposerText(text, "end", options);
    if (inserted && isComposerCollapsedMobile) {
      // The expanded editor is hidden at phone widths, so its scheduled
      // focus cannot expand the composer by itself. Reveal it before the
      // focus frame runs to preserve type-to-focus and external inserts.
      expandMobileComposer();
    }
    return inserted;
  };
  const insertComposerTextAtEndStable = useStableCallback(insertComposerTextAtEnd);

  useQuestComposer({
    focusComposer: () => {
      setIsComposerScrollCollapsed(false);
      if (isComposerCollapsedMobile) expandMobileComposer();
      composerEditorRef.current?.focus();
    },
    insertText: (text) => {
      if (
        isConnecting ||
        isComposerApprovalBlocked ||
        projectSelectionRequired ||
        isChoiceOnlyPendingQuestion ||
        activePendingIsResponding
      )
        return;
      const snapshot = readComposerSnapshotStable();
      const range = composerEditorRef.current?.readSelectionRange() ?? {
        start: snapshot.expandedCursor,
        end: snapshot.expandedCursor,
      };
      applyPromptReplacementStable(range.start, range.end, text);
    },
    send: () => {
      submitComposerStable();
    },
  });

  // Context produced by other panels (diff comments, preview picks) asks the store to place
  // its chip; while this composer is mounted for the draft, that means the caret.
  const insertContextReferencesAtCaret = (
    references: ReadonlyArray<ComposerContextReference>,
  ): boolean =>
    insertComposerText(`${references.map(formatInlineContextReference).join(" ")} `, "cursor", {
      ensureLeadingBoundary: true,
    });
  const insertContextReferencesAtCaretStable = useStableCallback(insertContextReferencesAtCaret);
  const onComposerCommandKeyStable = useStableCallback(onComposerCommandKey);
  const onComposerPasteStable = useStableCallback(onComposerPaste);
  const isPathQueryActiveStable = useStableCallback(
    () => resolveActiveComposerTrigger().trigger?.kind === "path",
  );
  useEffect(() => {
    return setContextInsertionHandler(composerDraftTarget, insertContextReferencesAtCaretStable);
  }, [composerDraftTarget, insertContextReferencesAtCaretStable, setContextInsertionHandler]);

  // File-tree drags land as mentions. Handled in the capture phase so the
  // editor never sees the drop; the load-bearing rules (native stop, "move"
  // effect, no eager focus) live in makeComposerMentionDragHandlers.
  const insertMentionAtEndStable = useStableCallback((text: string) =>
    insertComposerTextAtEnd(text, { ensureLeadingBoundary: true }),
  );
  const composerMentionDragHandlers = makeComposerMentionDragHandlers({
    insertMentionAtEnd: insertMentionAtEndStable,
    setDragActive: setIsDragOverComposer,
    onInsertRejected: showComposerBusyToast,
  });

  // A drop belongs to the thread shown when it starts, even if the composer has been reused.
  const attachDroppedThreadFile = useStableCallback((file: File, additionOrder: number) =>
    addComposerAttachments([file], { additionOrder }),
  );
  const importDroppedThread = useStableCallback(
    async (ref: ScopedThreadRef, isShown: () => boolean) => {
      const targetKey = attachmentTargetKey;
      const additionOrder = nextAttachmentOrder();
      // Reading a chat can take a while. Its message still wants it after the user opened another
      // chat; a question may be answered or closed by then.
      const isActive = questionAttachmentTarget === null ? () => true : isShown;
      pendingDraftWork.begin(targetKey);
      const loadingToast = toastManager.add({
        type: "loading",
        title: "Loading chat context…",
        timeout: 0,
        data: { threadRef: routeThreadRef, hideCopyButton: true },
      });
      await runAsyncFinally(
        async () => {
          try {
            await importComposerThreadAttachment({
              targetKey,
              pendingImports: pendingThreadImportsRef.current,
              countReservedAttachments: countReservedAttachmentsStable,
              load: async () => {
                const result = await loadThreadTranscript({
                  environmentId: ref.environmentId,
                  input: { threadId: ref.threadId },
                });
                if (result._tag !== "Success") {
                  throw squashAtomCommandFailure(result);
                }
                return threadContextAttachment(
                  ref.environmentId,
                  result.value,
                  otherEnvironmentLabel(ref.environmentId) ?? undefined,
                );
              },
              isActive,
              // This render's callback writes to the message the chat was dropped on.
              attach: (file) =>
                isShown()
                  ? attachDroppedThreadFile(file, additionOrder)
                  : addComposerAttachments([file], { additionOrder }),
              onLimitReached: () => {
                if (activeThreadId) {
                  setThreadError(
                    activeThreadId,
                    `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} files per message.`,
                  );
                }
              },
            });
          } catch (error) {
            if (!isActive()) return;
            toastManager.add({
              type: "error",
              title: "Could not read the dropped chat",
              description:
                isEnvironmentRequestInvalidError(error) &&
                error.reason === "thread_transcript_too_large"
                  ? "This chat exceeds the attachment size limit. Try a shorter chat."
                  : "Check that its computer is connected and up to date, then try again.",
            });
          }
        },
        () => {
          toastManager.close(loadingToast);
          pendingDraftWork.end(targetKey);
        },
      );
    },
  );
  useLayoutEffect(() => {
    importDroppedThreadRef.current = importDroppedThread;
  }, [importDroppedThread]);

  useThreadContextDrop(composerFormRef, environmentId, attachmentTargetKey, (refs, isActive) => {
    const records = refs.flatMap((ref) => {
      if (ref.environmentId !== environmentId) {
        void importDroppedThread(
          ref,
          () => isActive() && attachmentTargetKeyRef.current === attachmentTargetKey,
        );
        return [];
      }
      const shell = readThreadShell(ref);
      return shell ? [threadContextRecord(ref, shell.title)] : [];
    });
    if (records.length === 0) return;
    if (questionAttachmentTarget !== null) {
      const canAnswer =
        canOperateThread &&
        !isConnecting &&
        !isComposerApprovalState &&
        !activePendingIsResponding &&
        activePendingProgress?.activeQuestion?.allowCustomAnswer !== false;
      const text = `${records
        .map((record) => formatInlineContextReference(threadContextReference(record)))
        .join(" ")} `;
      const snapshot = readComposerSnapshotStable();
      const cursor = snapshot.expandedCursor;
      const leadingSpace = cursor > 0 && !/\s/.test(snapshot.value[cursor - 1] ?? "");
      const inserted =
        canAnswer &&
        applyPromptReplacementStable(
          cursor,
          extendReplacementRangeForTrailingSpace(snapshot.value, cursor, text),
          leadingSpace ? ` ${text}` : text,
        );
      if (!inserted) {
        toastManager.add({
          type: "error",
          title: "Could not add chat",
          description: "The composer is busy; try again once it is ready.",
        });
        return;
      }
      addComposerDraftThreadContexts(questionAttachmentTarget, records, {
        appendReference: false,
      });
      if (isComposerCollapsedMobile) expandMobileComposerStable();
    } else {
      addComposerDraftThreadContexts(composerDraftTarget, records);
    }
  });

  const onComposerMentionDragLeaveCapture = (event: React.DragEvent<HTMLFormElement>) => {
    if (!dataTransferHasComposerMention(event.dataTransfer.types)) return;
    event.stopPropagation();
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
    setIsDragOverComposer(false);
  };

  // A cancelled drag (Escape) can end without a dragleave on the hovered
  // target, which would leave the drop highlight stuck. dragend always fires
  // on the in-page drag source and bubbles to window, so it is the reset of
  // last resort while the highlight is up.
  useEffect(() => {
    if (!isDragOverComposer) return;
    const onWindowDragEnd = () => {
      setIsDragOverComposer(false);
    };
    window.addEventListener("dragend", onWindowDragEnd);
    return () => window.removeEventListener("dragend", onWindowDragEnd);
  }, [isDragOverComposer]);
  const handleImplementPlanInNewThreadPrimaryAction = () => {
    void onImplementPlanInNewThread();
  };
  const handleImplementPlanInNewThreadPrimaryActionStable = useStableCallback(
    handleImplementPlanInNewThreadPrimaryAction,
  );
  // The phone composer collapses when the editor loses focus. Desktop only
  // rests on a timeline scroll, so losing focus there changes nothing.
  const scheduleComposerCollapseCheck = () => {
    if (!isMobileViewport || mobileComposerExpandInFlightRef.current) {
      return;
    }
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
    }
    composerBlurFrameRef.current = window.requestAnimationFrame(() => {
      composerBlurFrameRef.current = null;
      if (mobileComposerExpandInFlightRef.current) {
        return;
      }
      const composerSurface = composerSurfaceRef.current;
      const composerForm = composerFormRef.current;
      const activeElement = document.activeElement;
      if (isInsideRestingComposerControlScope(activeElement)) {
        return;
      }
      if (
        activeElement instanceof Node &&
        ((composerSurface && composerSurface.contains(activeElement)) ||
          (composerForm && composerForm.contains(activeElement)))
      ) {
        return;
      }
      setIsComposerFocused(false);
    });
  };

  useEffect(() => {
    return () => {
      if (composerBlurFrameRef.current !== null) {
        window.cancelAnimationFrame(composerBlurFrameRef.current);
      }
      if (mobileComposerExpandFrameRef.current !== null) {
        window.cancelAnimationFrame(mobileComposerExpandFrameRef.current);
      }
      if (mobileComposerExpandReleaseFrameRef.current !== null) {
        window.cancelAnimationFrame(mobileComposerExpandReleaseFrameRef.current);
      }
    };
  }, []);

  // ------------------------------------------------------------------
  // Imperative handle
  // ------------------------------------------------------------------
  useImperativeHandle(
    composerRef,
    () => ({
      focus: () => {
        composerEditorRef.current?.focus();
      },
      focusAtEnd: () => {
        composerEditorRef.current?.focusAtEnd();
      },
      focusAt: (cursor: number) => {
        composerEditorRef.current?.focusAt(cursor);
      },
      restoreAfterTimelineReachedEnd,
      collapseForTimelineScrollKey: (key) => {
        const scrollNode = getTimelineScrollableNode();
        if (
          composerScrollCollapseEligibleRef.current &&
          scrollNode &&
          shouldCollapseComposerForScrollKey({
            key,
            scrollTop: scrollNode.scrollTop,
            scrollHeight: scrollNode.scrollHeight,
            clientHeight: scrollNode.clientHeight,
            isAtLogicalEnd: isTimelineAtLogicalEnd(),
          })
        ) {
          setIsComposerScrollCollapsed(true);
        }
      },
      addDroppedFiles: (files: File[]) => {
        void addComposerAttachments(files).then((inserted) => {
          if (!inserted) focusComposer();
        });
      },
      addDroppedFolders: (folders: File[]) => {
        const target = folderDropTarget({
          localEnvironmentDisabled: isLocalEnvironmentDisabled(),
          environmentId,
          primaryEnvironmentId,
        });
        if (target === "remote") {
          toastManager.add({
            type: "error",
            title: "Folders can only be dropped into chats on this computer",
          });
          return;
        }
        let added = false;
        for (const folder of folders) {
          const path = resolveDroppedFolderPath(folder, window.desktopBridge?.getPathForFile);
          if (path === null) {
            toastManager.add({
              type: "error",
              title: `Couldn't get the path of "${folder.name}"`,
              description: "Type the folder path with @ instead.",
              data: { whenNamesHidden: { title: "Could not get the folder path" } },
            });
            continue;
          }
          const inserted = insertComposerTextAtEndStable(`${serializeComposerFileLink(path)} `, {
            ensureLeadingBoundary: true,
          });
          if (!inserted) {
            showComposerBusyToast();
            return;
          }
          added = true;
        }
        // Adding one focuses the box in the next frame. Until then the box holds the text from
        // before, and moving its caret would write that text back.
        if (!added) focusComposer();
      },
      hasPendingAttachments: () =>
        countPreparingComposerImages(attachmentTargetKey) > 0 ||
        pendingDraftWork.has(attachmentTargetKey),
      insertTextAtEnd: insertComposerTextAtEndStable,
      pasteTextAtEnd: (text: string, options) => {
        const bypassAutoAttachment =
          options?.bypassAutoAttachment === true ||
          Date.now() <= pasteAsTextShortcutUntilRef.current;
        pasteAsTextShortcutUntilRef.current = 0;
        const promptLength = promptRef.current.length;
        if (
          !foldPastedText(text, bypassAutoAttachment, {
            start: promptLength,
            end: promptLength,
          })
        ) {
          return false;
        }
        // Not now: the box still holds the text without the new chip and would write it back.
        scheduleReplacementFocus(focusComposer);
        return true;
      },
      citeAssistantText: (citation, sourceAnchor) =>
        insertComposerTextStable(
          formatAssistantCitationForComposer(citation, citation.comment),
          "cursor",
          { ensureLeadingBoundary: true, citationCommentAnchor: sourceAnchor },
        ),
      openModelPicker: openModelPickerStable,
      toggleModelPicker: () => {
        if (isComposerModelPickerOpen) {
          setIsComposerModelPickerOpen(false);
        } else if (autoModelAnchor?.isConnected && autoModelAnchor.disabled) {
          // As with a click: the menu it would open could not choose anything.
        } else if (autoModelAnchor?.isConnected && !composerControlsHidden) {
          // Use the trigger's keyboard path, just like Enter. A controlled open without
          // the triggering event gets the pointer entrance while the user is typing.
          autoModelAnchor.click();
        } else {
          openModelPickerStable();
        }
      },
      openControl: (command) => {
        if (composerBlurFrameRef.current !== null) {
          window.cancelAnimationFrame(composerBlurFrameRef.current);
          composerBlurFrameRef.current = null;
        }
        flushSync(() => {
          setIsComposerScrollCollapsed(false);
          setIsComposerFocused(true);
        });
        const shell = composerFormRef.current?.closest('[data-slot="composer-shell"]');
        const trigger = Array.from(
          shell?.querySelectorAll<HTMLButtonElement>(
            `button[data-composer-shortcut~="${command}"]:not(:disabled)`,
          ) ?? [],
        ).find(
          (element) =>
            !element.closest("[inert]") && element.checkVisibility({ visibilityProperty: true }),
        );
        if (!trigger) return;
        trigger.focus({ preventScroll: true });
        trigger.click();
      },
      compactContext: compactThreadContextStable,
      isModelPickerOpen: () => isComposerModelPickerOpen,
      isCaretAtStart: () => {
        const range = composerEditorRef.current?.readSelectionRange();
        return range !== undefined && range.start === 0 && range.end === 0;
      },
      readSnapshot: () => {
        return readComposerSnapshotStable();
      },
      resetCursorState: (options?: {
        cursor?: number;
        prompt?: string;
        detectTrigger?: boolean;
      }) => {
        const promptForState = options?.prompt ?? promptRef.current;
        const cursor = clampCollapsedComposerCursor(
          promptForState,
          options?.cursor ?? 0,
          isLiteralPendingAnswer,
        );
        setComposerHighlightedItemId(null);
        setComposerCursor(cursor);
        resetComposerTrigger(
          options?.detectTrigger && !isLiteralPendingAnswer
            ? detectComposerTrigger(
                promptForState,
                expandCollapsedComposerCursor(promptForState, cursor),
              )
            : null,
        );
      },
      addTerminalContext: (selection: TerminalContextSelection) => {
        if (activeThreadId === null) return;
        // Answers are plain text, so a terminal excerpt cannot ride along with one. Writing it
        // to the chat draft instead would hide it until the question closes.
        if (activePendingProgress) {
          toastManager.add({
            type: "info",
            title: "Terminal output can't be added to a question answer.",
            description: "Answer or dismiss the question first, then add it to chat.",
          });
          return;
        }
        const snapshot = readComposerSnapshotStable();
        const context = {
          id: randomUUID(),
          threadId: activeThreadId,
          createdAt: new Date().toISOString(),
          ...selection,
        };
        const insertion = insertInlineContextReference(
          snapshot.value,
          snapshot.expandedCursor,
          terminalContextReference(context),
        );
        const nextCollapsedCursor = collapseExpandedComposerCursor(
          insertion.prompt,
          insertion.cursor,
        );
        const inserted = insertComposerDraftTerminalContext(
          composerDraftTarget,
          insertion.prompt,
          context,
          composerTerminalContexts.length,
        );
        if (!inserted) return;
        promptRef.current = insertion.prompt;
        setComposerCursor(nextCollapsedCursor);
        setComposerTrigger(detectComposerTrigger(insertion.prompt, insertion.cursor));
        window.requestAnimationFrame(() => {
          composerEditorRef.current?.focusAt(nextCollapsedCursor);
        });
      },
      markAutoModelSent: () =>
        updateAutoModelDraft(composerDraftTarget, (state) => ({ ...state, sent: true })),
      getSendContext: () => ({
        ...(!getComposerDraft(composerDraftTarget)?.autoModel?.sent &&
        !autoModelSelected &&
        !threadStarted &&
        !threadShellStarted
          ? {
              autoModelFeedback: autoModelOutcome(getComposerDraft(composerDraftTarget)?.autoModel),
            }
          : {}),
        answeringPendingUserInput: activePendingProgress !== null,
        prompt: promptRef.current,
        images: composerImagesRef.current,
        files: composerFilesRef.current,
        terminalContexts: composerTerminalContextsRef.current,
        previewAnnotations: composerPreviewAnnotations,
        reviewComments: composerReviewComments,
        threadContexts: composerThreadContexts,
        selectedPromptEffort,
        selectedModelOptionsForDispatch,
        selectedModelSelection,
        multipleModelSelections:
          routeKind === "draft" && multipleModelSelections !== null
            ? multipleModelSelections.map((selection) =>
                selection.instanceId === selectedModelSelection.instanceId &&
                selection.model === selectedModelSelection.model
                  ? selectedModelSelection
                  : selection,
              )
            : null,
        providerAvailable:
          multipleModelSelections !== null ||
          (!noProviderAvailable && providerSendBlockReason === null),
        selectedProvider,
        selectedModel,
        selectedProviderModels,
        interactionMode,
        interactionModeEnabled: planModeUiEnabled,
      }),
      setMultipleModelSelections,
      validateProviderInput: (providerInput: string) => {
        const validationMessage = getComposerSubmissionValidationMessage({
          prompt: promptRef.current,
          providerInput,
          submissionTarget: "provider-turn",
        });
        providerInputRejectedRef.current = validationMessage !== null;
        setProviderInputSubmissionError(validationMessage);
        return validationMessage === null;
      },
    }),
    [
      activeThreadId,
      threadStarted,
      threadShellStarted,
      addComposerAttachments,
      foldPastedText,
      composerDraftTarget,
      composerCursor,
      activePendingProgress,
      composerTerminalContexts,
      insertComposerDraftTerminalContext,
      insertComposerTextStable,
      insertComposerTextAtEndStable,
      promptRef,
      composerImagesRef,
      composerFilesRef,
      composerTerminalContextsRef,
      composerPreviewAnnotations,
      composerReviewComments,
      focusComposer,
      environmentId,
      primaryEnvironmentId,
      isConnecting,
      isComposerApprovalBlocked,
      isChoiceOnlyPendingQuestion,
      isLiteralPendingAnswer,
      pendingUserInputs.length,
      projectSelectionRequired,
      applyPromptReplacementStable,
      isComposerModelPickerOpen,
      autoModelAnchor,
      composerControlsHidden,
      openModelPickerStable,
      readComposerSnapshotStable,
      resetComposerTrigger,
      setComposerTrigger,
      selectedModel,
      selectedModelOptionsForDispatch,
      selectedModelSelection,
      multipleModelSelections,
      setMultipleModelSelections,
      routeKind,
      noProviderAvailable,
      providerSendBlockReason,
      selectedPromptEffort,
      selectedProvider,
      selectedProviderModels,
      interactionMode,
      planModeUiEnabled,
      compactThreadContextStable,
      restoreAfterTimelineReachedEnd,
      getTimelineScrollableNode,
      isTimelineAtLogicalEnd,
      setIsComposerScrollCollapsed,
    ],
  );

  useLayoutEffect(() => {
    const activeRef = props.activeComposerRef;
    if (!activeRef) return;
    const handle = composerRef.current;
    activeRef.current = handle;
    return () => {
      if (activeRef.current === handle) activeRef.current = null;
    };
  });

  // Render
  // ------------------------------------------------------------------
  return (
    <>
      <form
        ref={composerFormRef}
        onSubmit={(event) => {
          // Dialogs opened from here render in portals, and React still bubbles their forms'
          // submits to this one. Scheduling a message must not also send it now.
          if (event.target !== event.currentTarget) return;
          submitComposerStable(event);
        }}
        onPointerDownCapture={(event) => {
          const target = event.target;
          if (isInsideRestingComposerControlScope(target)) return;
          if (isInsideCollapsedComposerControls(target)) return;
          if (!(target instanceof Element)) return;
          const isInteractive = Boolean(
            target.closest('button, a, input, select, [role="button"], [role="menuitem"]'),
          );
          if (isInteractive) return;

          setIsComposerScrollCollapsed(false);
          if (isComposerResting && !target.closest('[data-testid="composer-editor"]')) {
            // Clicking resting-surface padding would otherwise blur the editor.
            // Treat that padding like the editor without stealing native caret
            // placement from text.
            event.preventDefault();
            setIsComposerFocused(true);
            scheduleComposerFocus();
          }
        }}
        onFocusCapture={(event) => {
          const activeElement = event.target;
          if (
            activeElement instanceof Element &&
            activeElement.closest('[data-testid="composer-editor"]')
          ) {
            onTypingGuardFocus();
          }
          if (composerControlsCollapsed && isInsideRestingComposerControlScope(activeElement)) {
            return;
          }
          if (isInsideCollapsedComposerControls(activeElement)) {
            return;
          }
          // Focus returning from another window or tab lands on the element
          // that already held it, which is not a request to expand a
          // scroll-collapsed composer.
          if (!windowRefocusInFlightRef.current) {
            setIsComposerScrollCollapsed(false);
          }
          if (composerBlurFrameRef.current !== null) {
            window.cancelAnimationFrame(composerBlurFrameRef.current);
            composerBlurFrameRef.current = null;
          }
          setIsComposerFocused(true);
        }}
        onBlurCapture={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest('[data-testid="composer-editor"]')
          ) {
            onTypingGuardBlur();
          }
          scheduleComposerCollapseCheck();
        }}
        onDragEnterCapture={(event) => {
          if (isInsideRestingComposerControlScope(event.target)) return;
          composerMentionDragHandlers.onDragEnter(event);
        }}
        onDragOverCapture={(event) => {
          if (isInsideRestingComposerControlScope(event.target)) return;
          composerMentionDragHandlers.onDragOver(event);
        }}
        onDragLeaveCapture={(event) => {
          if (isInsideRestingComposerControlScope(event.target)) return;
          onComposerMentionDragLeaveCapture(event);
        }}
        onDropCapture={(event) => {
          if (isInsideRestingComposerControlScope(event.target)) return;
          composerMentionDragHandlers.onDrop(event);
        }}
        className="mx-auto w-full min-w-0 max-w-(--chat-content-max-width)"
        data-chat-composer-form="true"
        {...threadContextDropTargetProps()}
      >
        {settings.balanceAccounts ? (
          <PlanTip
            chatKey={composerDraftTargetKey}
            providers={planTipProviders}
            selection={selectedModelSelection}
            anchor={autoModelAnchor}
            surfaceRef={composerSurfaceRef}
            // A chat that already runs is only offered its other account when this one is
            // nearly out: moving it costs a full re-read. Closed once, it stays closed.
            thread={props.accountTipThread}
            settings={props.settings}
            blocked={
              (props.isServerThread && props.accountTipThread === undefined) ||
              !canOperateThread ||
              isComposerModelPickerOpen ||
              isComposerApprovalState ||
              pendingUserInputs.length > 0 ||
              providerCatalogPending ||
              isSendBusy ||
              autoModelSelected ||
              multipleModelSelections !== null
            }
            onSelect={(instanceId, model) => {
              if (getModelDisabledReason(instanceId, model)) return;
              setMultipleModelSelections(null);
              // Taking the tip is the user's own pick of that account: it becomes the plan
              // selected last. Only the account changes; the chat keeps its effort and speed.
              onProviderModelSelect(instanceId, model, {
                focusComposer: false,
                accountPick: true,
                modelPick: { model, modelPickedAt: Date.now() },
                ...(model === selectedModel
                  ? { options: selectedModelSelection.options ?? [] }
                  : {}),
              });
            }}
          />
        ) : null}
        {composerControlsCollapsed && restingControlsHost
          ? createPortal(
              <div
                ref={attachRestingComposerControls}
                data-chat-composer-resting-controls="true"
                aria-hidden={restingControlsVisible ? undefined : true}
                inert={restingControlsVisible ? undefined : true}
                className={cn(
                  "relative flex w-max min-w-0 max-w-full items-center gap-1 font-normal text-muted-foreground [&_button]:text-xs!",
                  !restingControlsVisible && "invisible",
                )}
              >
                {composerControls}
              </div>,
              restingControlsHost,
            )
          : null}
        <ComposerBanner.Dock>
          <ComposerBanner.Column>
            <ComposerBannerStack
              key={activeThreadId}
              className="relative z-0"
              items={bannerStackItems}
              attachedAbove={props.queuedRunsControl}
            />
            {props.pendingAccountMoveNotice}
            <RemoteLinkComposerCards threadRef={routeThreadRef} />
            {!activityStackItem && (shownSyncPhase || inlineTasksBadge) ? (
              <ComposerBanner.Attachment>
                <ComposerBanner.Root data-chat-composer-activity-strip="true">
                  {shownSyncPhase ? (
                    <ComposerActivityRow phase={shownSyncPhase} failed={props.threadSyncFailed} />
                  ) : (
                    inlineTasksBadge
                  )}
                </ComposerBanner.Root>
              </ComposerBanner.Attachment>
            ) : null}
            {composerTopDrawerPresence.present && renderedTopDrawer ? (
              <ComposerBanner.Attachment
                key={composerTopDrawerScopeKey}
                onFocus={() => {
                  topDrawerFocusedRef.current = true;
                }}
                onTransitionEnd={(event) => {
                  if (
                    event.target === event.currentTarget &&
                    event.propertyName === "grid-template-rows"
                  ) {
                    // Chromium can apply starting styles again when an Activity is revealed.
                    setTopDrawerMotion((current) =>
                      current.animateEnter ? { ...current, animateEnter: false } : current,
                    );
                  }
                }}
                className={cn(
                  "grid motion-safe:transition-[grid-template-rows,margin-bottom]",
                  composerTopDrawerOpen
                    ? "grid-rows-[1fr] motion-safe:duration-180 motion-safe:ease-motion"
                    : "pointer-events-none mb-0 grid-rows-[0fr] motion-safe:duration-130 motion-safe:ease-in",
                  composerTopDrawerOpen &&
                    topDrawerMotion.animateEnter &&
                    "motion-safe:starting:mb-0 motion-safe:starting:grid-rows-[0fr]",
                )}
                data-chat-composer-top-drawer-state={composerTopDrawerOpen ? "open" : "closing"}
                inert={topDrawerExiting}
              >
                <div
                  className={cn(
                    "min-h-0 overflow-hidden motion-safe:transition-[opacity,transform]",
                    composerTopDrawerOpen
                      ? "translate-y-0 opacity-100 motion-safe:duration-180 motion-safe:ease-motion"
                      : "translate-y-1 opacity-0 motion-safe:duration-120 motion-safe:ease-in",
                    composerTopDrawerOpen &&
                      topDrawerMotion.animateEnter &&
                      "motion-safe:starting:translate-y-1 motion-safe:starting:opacity-0",
                  )}
                >
                  <ComposerBanner.Root
                    data-chat-composer-top-drawer="true"
                    variant={renderedTopDrawer.activePendingApproval ? "warning" : "info"}
                    density={renderedTopDrawer.activePendingApproval ? "spacious" : "default"}
                  >
                    {renderedTopDrawer.activePendingApproval ? (
                      <ComposerBanner.Row
                        layout="approval"
                        data-chat-composer-collapsed-controls="true"
                      >
                        <ComposerBanner.Icon>
                          <ShieldIcon />
                        </ComposerBanner.Icon>
                        <ComposerBanner.Content>
                          <ComposerPendingApprovalPanel
                            detailId={requestTextId}
                            approval={renderedTopDrawer.activePendingApproval}
                            pendingCount={renderedTopDrawer.pendingApprovals.length}
                          />
                        </ComposerBanner.Content>
                        <ComposerBanner.Actions role="group" aria-labelledby={requestTextId}>
                          <ComposerPendingApprovalActions
                            requestId={renderedTopDrawer.activePendingApproval.requestId}
                            disabled={!canOperateThread || topDrawerExiting}
                            isResponding={respondingRequestIds.includes(
                              renderedTopDrawer.activePendingApproval.requestId,
                            )}
                            options={renderedTopDrawer.activePendingApproval.options}
                            canRespond={
                              renderedTopDrawer.activePendingApproval.responseCapability === "live"
                            }
                            onRespondToApproval={onRespondToApproval}
                          />
                        </ComposerBanner.Actions>
                      </ComposerBanner.Row>
                    ) : !renderedTopDrawer.isComposerCollapsedMobile &&
                      renderedTopDrawer.pendingUserInputs.length > 0 ? (
                      <ComposerPendingUserInputPanel
                        questionTextId={requestTextId}
                        pendingUserInputs={renderedTopDrawer.pendingUserInputs}
                        cwd={gitCwd ?? undefined}
                        threadRef={routeThreadRef}
                        disabled={!canOperateThread || topDrawerExiting}
                        respondingRequestIds={
                          renderedTopDrawer.activePendingIsResponding &&
                          renderedTopDrawer.activePendingUserInput
                            ? [
                                ...respondingRequestIds,
                                renderedTopDrawer.activePendingUserInput.requestId,
                              ]
                            : respondingRequestIds
                        }
                        answers={renderedTopDrawer.activePendingDraftAnswers}
                        questionIndex={renderedTopDrawer.activePendingQuestionIndex}
                        onToggleOption={onSelectActivePendingUserInputOption}
                        onAdvance={onAdvanceActivePendingUserInput}
                        onDismiss={onDismissActivePendingUserInput}
                        menuOpen={composerSuggestionListVisible}
                        onExpandImage={onExpandImage}
                      />
                    ) : !renderedTopDrawer.isComposerCollapsedMobile &&
                      renderedTopDrawer.showPlanFollowUpPrompt &&
                      renderedTopDrawer.activeProposedPlan ? (
                      <ComposerPlanFollowUpBanner
                        key={renderedTopDrawer.activeProposedPlan.id}
                        planTitle={
                          proposedPlanTitle(renderedTopDrawer.activeProposedPlan.planMarkdown) ??
                          null
                        }
                      />
                    ) : renderedTopDrawer.isComposerCollapsedMobile &&
                      renderedTopDrawer.pendingUserInputs.length > 0 ? (
                      <div data-chat-composer-collapsed-controls="true">
                        <ComposerPendingUserInputPanel
                          questionTextId={requestTextId}
                          pendingUserInputs={renderedTopDrawer.pendingUserInputs}
                          cwd={gitCwd ?? undefined}
                          threadRef={routeThreadRef}
                          disabled={!canOperateThread || topDrawerExiting}
                          respondingRequestIds={
                            renderedTopDrawer.activePendingIsResponding &&
                            renderedTopDrawer.activePendingUserInput
                              ? [
                                  ...respondingRequestIds,
                                  renderedTopDrawer.activePendingUserInput.requestId,
                                ]
                              : respondingRequestIds
                          }
                          answers={renderedTopDrawer.activePendingDraftAnswers}
                          questionIndex={renderedTopDrawer.activePendingQuestionIndex}
                          onToggleOption={onSelectActivePendingUserInputOption}
                          onAdvance={onAdvanceActivePendingUserInput}
                          onDismiss={onDismissActivePendingUserInput}
                          onExpandImage={onExpandImage}
                        />
                        {!renderedTopDrawer.isChoiceOnlyPendingQuestion ||
                        renderedTopDrawer.activePendingProgress?.activeQuestion?.multiSelect ? (
                          <ComposerBanner.Body className="ps-9 pe-3 sm:ps-8.5">
                            <div
                              data-chat-composer-mobile-pending-compact="true"
                              className={cn(
                                "flex min-w-0 items-center gap-2 rounded-lg border border-border/55 bg-background/55 p-1.5 pl-3 transition-colors hover:bg-background/80",
                                !renderedTopDrawer.activePendingProgress?.activeQuestion
                                  ?.multiSelect && "p-0",
                              )}
                            >
                              {!renderedTopDrawer.isChoiceOnlyPendingQuestion ? (
                                <button
                                  type="button"
                                  className={cn(
                                    "min-w-0 flex-1 truncate bg-transparent py-1.5 text-left text-sm",
                                    renderedTopDrawer.activePendingProgress?.customAnswer
                                      ? "text-foreground"
                                      : "text-placeholder",
                                    !renderedTopDrawer.activePendingProgress?.activeQuestion
                                      ?.multiSelect && "px-3 py-2",
                                  )}
                                  onPointerDown={(event) => event.preventDefault()}
                                  onClick={expandMobileComposerStable}
                                  aria-label="Write custom answer"
                                >
                                  {renderedTopDrawer.activePendingProgress?.customAnswer ||
                                    "Write custom answer"}
                                </button>
                              ) : null}
                              {renderedTopDrawer.activePendingProgress?.activeQuestion
                                ?.multiSelect ? (
                                <ComposerPrimaryActions
                                  compact
                                  canOperateThread={canOperateThread}
                                  pendingAction={pendingPrimaryAction}
                                  isRunning={false}
                                  canInterrupt={false}
                                  showPlanFollowUpPrompt={false}
                                  promptHasText={false}
                                  isSendBusy={isSendBusy}
                                  sendDisabledReason={sendDisabledReason}
                                  isConnecting={isConnecting}
                                  isEnvironmentUnavailable={
                                    disconnectedSendBlocked ||
                                    noProviderAvailable ||
                                    projectSelectionRequired
                                  }
                                  unavailableReason={sendUnavailableReason}
                                  isPreparingWorktree={false}
                                  hasSendableContent={false}
                                  preserveComposerFocusOnPointerDown
                                  onPreviousPendingQuestion={
                                    onPreviousActivePendingUserInputQuestion
                                  }
                                  onInterrupt={onInterrupt}
                                  onStopReply={onStopReply}
                                  stopHelperSummary={stopHelperSummary}
                                  onImplementPlanInNewThread={
                                    handleImplementPlanInNewThreadPrimaryActionStable
                                  }
                                />
                              ) : null}
                            </div>
                          </ComposerBanner.Body>
                        ) : null}
                      </div>
                    ) : null}
                  </ComposerBanner.Root>
                </div>
              </ComposerBanner.Attachment>
            ) : null}
            {!activityStackItem &&
            isTasksDrawerOpen &&
            !hasBlockingComposerTopDrawer &&
            activeTasksProgress &&
            activeTaskSteps ? (
              <ComposerTasksDrawer
                onCollapse={toggleTasksDrawerStable}
                progress={activeTasksProgress}
                steps={activeTaskSteps}
              />
            ) : null}
            {showTasksTab ? (
              <ComposerBanner.Attachment>
                <ComposerTasksBadge
                  expanded={false}
                  onToggle={toggleTasksDrawerStable}
                  progress={activeTasksProgress}
                  steps={activeTaskSteps}
                />
              </ComposerBanner.Attachment>
            ) : null}
          </ComposerBanner.Column>
          {props.teamBoardPill}
          {!isComposerApprovalBlocked ? (
            <ComposerStashBadge
              count={stashQueue.length}
              menuOpen={isStashMenuOpen}
              pulseKey={stashPulse.key}
              pulsing={stashPulse.active}
              onToggleMenu={toggleStashMenuStable}
            />
          ) : null}
        </ComposerBanner.Dock>
        <DraftConflict draftKey={composerDraftTargetKey} />
        <div className="relative">
          <ComposerSurface.Main
            ref={composerMainSurfaceRef}
            joins={isComposerCollapsedMobile && !showCollapsedMobilePromptRow}
            data-inline-resting-controls={restingControlsHost === null ? "true" : undefined}
            data-model-only-strip={
              restingControlsHost?.closest("[data-composer-model-strip]") ? "true" : undefined
            }
            className={composerProviderState.composerFrameClassName}
          >
            <div
              ref={composerSurfaceRef}
              data-chat-composer-surface="true"
              data-chat-composer-mobile-collapsed={isComposerCollapsedMobile ? "true" : "false"}
              className={cn(
                "rounded-3xl transition-[background-color] duration-200",
                "in-data-[thread-context-over=composer]:bg-accent/45 in-data-[thread-context-over=composer]:ring-1 in-data-[thread-context-over=composer]:ring-inset in-data-[thread-context-over=composer]:ring-primary/70",
                isDragOverComposer ? "bg-accent/45 ring-1 ring-inset ring-primary/70" : null,
                projectSelectionRequired ? "opacity-75" : null,
                composerProviderState.composerSurfaceClassName,
              )}
            >
              {showCollapsedMobilePromptRow ? (
                <div className="flex items-center justify-between gap-2 px-3 py-2">
                  <button
                    type="button"
                    data-chat-composer-transition-prompt="true"
                    className={cn(
                      "min-w-0 flex-1 truncate bg-transparent p-0 text-left text-sm focus:outline-none",
                      (activePendingProgress ? activePendingProgress.customAnswer : prompt.trim())
                        ? "text-foreground"
                        : "text-placeholder",
                    )}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={isChoiceOnlyPendingQuestion ? undefined : expandMobileComposerStable}
                    disabled={isChoiceOnlyPendingQuestion}
                    aria-label="Expand composer"
                  >
                    {activePendingProgress
                      ? isChoiceOnlyPendingQuestion
                        ? "Choose an option above"
                        : activePendingProgress.customAnswer || pendingAnswerPlaceholder
                      : prompt.trim() ||
                        (missingRoute
                          ? "Choose an available model"
                          : showProviderUnavailable
                            ? providerUnavailableCompactPlaceholder
                            : "Ask anything…")}
                  </button>
                  {collapsedComposerImagePreviews}
                  {/* The 36 px button hangs over so the row keeps its height. */}
                  <div
                    data-chat-composer-transition-actions="true"
                    className="-my-0.5 flex shrink-0 items-center"
                  >
                    <ComposerPrimaryActions
                      // Stop state belongs to one thread; the composer stays mounted across threads.
                      key={`${environmentId}:${activeThreadId ?? "new"}`}
                      compact
                      canOperateThread={canOperateThread || (scopesPending && phase !== "running")}
                      pendingAction={null}
                      isRunning={followUpRunning && !isSideChatPrompt && !isForkPrompt}
                      canInterrupt={canInterrupt}
                      waitingForConnection={waitingForConnection}
                      runId={runtimeActiveRunId}
                      canSteer={canSteer && !isCompacting}
                      followUpBehavior={followUpBehavior}
                      showPlanFollowUpPrompt={false}
                      promptHasText={prompt.trim().length > 0}
                      isSendBusy={isSendBusy}
                      sendDisabledReason={sendDisabledReason}
                      isConnecting={isConnecting}
                      isEnvironmentUnavailable={
                        disconnectedSendBlocked || noProviderAvailable || projectSelectionRequired
                      }
                      unavailableReason={sendUnavailableReason}
                      isPreparingWorktree={isPreparingWorktree}
                      hasSendableContent={composerSendState.hasSendableContent}
                      canResume={showResumeAction}
                      preserveComposerFocusOnPointerDown
                      isEditingQueuedMessage={isEditingQueuedMessage}
                      onSubmitMessage={handleSubmitMessageStable}
                      onResume={onResume}
                      onPreviousPendingQuestion={onPreviousActivePendingUserInputQuestion}
                      onInterrupt={onInterrupt}
                      onStopReply={onStopReply}
                      stopHelperSummary={stopHelperSummary}
                      onImplementPlanInNewThread={handleImplementPlanInNewThreadPrimaryActionStable}
                    />
                  </div>
                </div>
              ) : null}

              <div
                ref={setComposerMenuAnchor}
                data-chat-composer-body="true"
                className={cn(
                  "relative px-3 pb-2 sm:px-4",
                  "pt-3.5 sm:pt-4",
                  isComposerApprovalState && "pb-3 sm:pb-4",
                  isComposerCollapsedMobile && "hidden",
                  isComposerResting && "py-2 sm:py-2",
                )}
              >
                {isStashMenuOpen && !composerMenuOpen && !isComposerApprovalBlocked && (
                  <ComposerCommandMenuLayer anchor={composerMenuAnchor}>
                    <ComposerStashMenu
                      entries={stashQueue}
                      stashShortcutLabel={shortcutLabelForCommand(keybindings, "composer.stash", {
                        context: {
                          terminalFocus: false,
                          terminalOpen,
                          modelPickerOpen: false,
                        },
                      })}
                      onRestore={restoreStashEntryStable}
                      onDelete={deleteStashEntryStable}
                      onClose={() => setIsStashMenuOpen(false)}
                    />
                  </ComposerCommandMenuLayer>
                )}

                <div role="status" aria-atomic="true" className="sr-only">
                  {composerSuggestionsVisible && composerMenuItems.length === 0
                    ? isComposerMenuLoading
                      ? composerTriggerKind === "pull-request"
                        ? "Finding pull request…"
                        : "Searching workspace files…"
                      : composerMenuEmptyState
                    : ""}
                </div>
                {workflowPickerOpen && workflowsBeta && !composerSuggestionsVisible ? (
                  <ComposerCommandMenuLayer anchor={composerMenuAnchor}>
                    <ComposerWorkflowPicker
                      environmentId={environmentId}
                      targetKey={workflowTargetKey}
                      anchor={composerMenuAnchor}
                      onPicked={scheduleComposerFocus}
                    />
                  </ComposerCommandMenuLayer>
                ) : null}
                {pendingWorkflow && workflowsBeta && !isComposerCollapsedMobile ? (
                  <div className="mb-2 flex">
                    <ComposerWorkflowChip
                      targetKey={workflowTargetKey}
                      workflow={pendingWorkflow}
                    />
                  </div>
                ) : null}
                {composerSuggestionsVisible && (
                  <ComposerCommandMenuLayer anchor={composerMenuAnchor}>
                    <ComposerCommandMenu
                      listId={composerSuggestionListId}
                      items={composerMenuItems}
                      resolvedTheme={resolvedTheme}
                      isLoading={isComposerMenuLoading}
                      triggerKind={composerTriggerKind}
                      emptyStateText={composerMenuEmptyState}
                      activeItemId={activeComposerMenuItem?.id ?? null}
                      onHighlightedItemChange={onComposerMenuItemHighlightedStable}
                      onSelect={onSelectComposerItemStable}
                    />
                  </ComposerCommandMenuLayer>
                )}

                {removal && !isComposerCollapsedMobile && (
                  <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground">
                    <span role="status">{removal.count} attachments removed</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      aria-label="Undo removing attachments"
                      onClick={() => {
                        setRemoval(null);
                        if (removal.undo()) composerEditorRef.current?.focus();
                      }}
                    >
                      Undo
                    </Button>
                  </div>
                )}
                {!isComposerCollapsedMobile &&
                  !isComposerApprovalBlocked &&
                  pendingUserInputs.length === 0 &&
                  editingQueuedAttachments !== null &&
                  editingQueuedAttachments.length > 0 && (
                    <div className="mb-3 flex flex-wrap gap-2">
                      {editingQueuedAttachments.map(({ attachment, url }) => (
                        <div
                          key={attachment.id}
                          className="relative h-16 w-16 overflow-hidden rounded-lg border border-border/80 bg-background"
                        >
                          {attachment.type === "image" && url ? (
                            <img
                              src={url}
                              alt={fileLabel(attachment.name)}
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center px-1 text-center text-3xs text-secondary-label">
                              {fileLabel(attachment.name)}
                            </div>
                          )}
                          <Button
                            variant="media-close"
                            size="icon-xs"
                            className="absolute right-1 top-1"
                            onClick={() => onRemoveEditingQueuedAttachment(attachment.id)}
                            aria-label={`Remove ${fileLabel(attachment.name)}`}
                          >
                            <XIcon />
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}

                {!isComposerCollapsedMobile &&
                  !isComposerApprovalBlocked &&
                  (uncommittedSnapShotIds.length > 0 ||
                    composerVideos.length > 0 ||
                    preparingImages.length > 0 ||
                    expandedComposerImages.length > 0) && (
                    <div
                      className={cn(
                        "mb-3 flex max-w-full gap-2",
                        pendingSnapShotIds.length > 0 ||
                          expandedComposerImages.some((image) => image.source?.kind === "snap-shot")
                          ? "snap-x snap-proximity overflow-x-auto overscroll-x-contain pb-1 scrollbar-thumb-foreground/18 scrollbar-track-transparent [scrollbar-width:thin] [&::-webkit-scrollbar]:h-2.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:border-3 [&::-webkit-scrollbar-thumb]:border-transparent [&::-webkit-scrollbar-thumb]:bg-foreground/18 [&::-webkit-scrollbar-thumb]:bg-clip-content [&::-webkit-scrollbar-thumb:hover]:bg-foreground/28 [&::-webkit-scrollbar-track]:mx-1 [&::-webkit-scrollbar-track]:bg-transparent"
                          : "flex-wrap",
                      )}
                    >
                      {preparingImages.map((image) => (
                        <div
                          key={image.id}
                          className="relative h-16 w-16 shrink-0 overflow-hidden rounded-xl border border-border/75 bg-background shadow-2xs/10"
                        >
                          <ComposerImageThumbnail
                            file={image.file}
                            alt={fileLabel(image.name)}
                            className="h-full w-full object-cover"
                            fallback={
                              <span className="flex h-full items-center justify-center px-1 text-center text-3xs text-secondary-label">
                                {fileLabel(image.name)}
                              </span>
                            }
                          />
                          <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-background/85 text-center text-3xs">
                            Preparing…
                          </span>
                          <Button
                            variant="media-close"
                            size="icon-xs"
                            className="absolute right-1 top-1"
                            onPointerDown={(event) => event.preventDefault()}
                            onClick={() => {
                              heldSendRef.current = null;
                              removePreparingComposerImages(
                                attachmentTargetKey,
                                new Set([image.id]),
                              );
                            }}
                            aria-label={`Cancel preparing ${fileLabel(image.name)}`}
                          >
                            <XIcon />
                          </Button>
                        </div>
                      ))}
                      {expandedComposerImages
                        .map((image) => {
                          const upload = supportsAttachmentUploads
                            ? uploadsByImageId[image.id]
                            : undefined;
                          const snapShotAnimationPending =
                            image.source?.kind === "snap-shot" &&
                            pendingSnapShotIdSet.has(image.id);
                          const snapShotArrival =
                            image.source?.kind === "snap-shot" &&
                            shouldAnimateSnapShotArrival(image.source.capturedAt);
                          return (
                            <SnapShotAttachmentFrame
                              key={image.id}
                              data-chat-composer-expanded-image="true"
                              aria-hidden={snapShotAnimationPending || undefined}
                              inert={snapShotAnimationPending || undefined}
                              arrival={snapShotArrival}
                              animateArrival={
                                settings.snapShotAnimations &&
                                !snapShotAnimationPending &&
                                snapShotArrival
                              }
                              animationId={snapShotAnimationPending ? image.id : undefined}
                              animationSource={snapShotAnimationPending ? image.source : undefined}
                              className={cn(
                                "group/attachment shrink-0 snap-start bg-background",
                                image.source?.kind === "snap-shot"
                                  ? SNAP_SHOT_ATTACHMENT_FRAME_CLASS
                                  : "relative h-16 w-16 overflow-hidden rounded-xl border border-border/75 shadow-2xs/10 transition-[border-color,transform] duration-120 ease-out motion-reduce:transition-none hover:border-foreground/25",
                                snapShotAnimationPending && "invisible",
                              )}
                            >
                              {image.previewUrl ? (
                                <button
                                  type="button"
                                  className="h-full w-full cursor-zoom-in"
                                  aria-label={`Preview ${fileLabel(image.name)}`}
                                  onClick={(event) => {
                                    const preview = buildExpandedImagePreview(
                                      composerImages,
                                      image.id,
                                    );
                                    if (preview) expandAttachment(event, preview);
                                  }}
                                >
                                  <ComposerImageThumbnail
                                    file={image.file}
                                    alt={fileLabel(image.name)}
                                    className="h-full w-full object-cover"
                                    fallback={
                                      <span className="flex h-full items-center justify-center px-1 text-3xs text-secondary-label">
                                        {fileLabel(image.name)}
                                      </span>
                                    }
                                  />
                                </button>
                              ) : (
                                <div className="flex h-full w-full items-center justify-center px-1 text-center text-3xs text-secondary-label">
                                  {fileLabel(image.name)}
                                </div>
                              )}
                              {image.source?.kind === "snap-shot" ? (
                                <SnapShotAttachmentDetails
                                  source={image.source}
                                  className={cn(
                                    upload?.status === "uploading" && "bottom-4",
                                    upload?.status === "failed" && "bottom-8",
                                  )}
                                />
                              ) : null}
                              {nonPersistedComposerImageIdSet.has(image.id) && (
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <span
                                        role="img"
                                        aria-label="Draft attachment may not persist"
                                        className="absolute left-1 top-1 inline-flex items-center justify-center rounded bg-background/85 p-0.5 text-warning-foreground"
                                      >
                                        <CircleAlertIcon className="size-3" />
                                      </span>
                                    }
                                  />
                                  <TooltipPopup side="top">
                                    Draft attachment could not be saved locally and may be lost on
                                    navigation.
                                  </TooltipPopup>
                                </Tooltip>
                              )}
                              {upload?.status === "uploading" && (
                                <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-background/85 px-1 text-center text-3xs text-foreground">
                                  {formatAttachmentUploadProgress(upload.progress)}
                                </span>
                              )}
                              {upload?.status === "failed" && (
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <Button
                                        variant="overlay"
                                        size="icon-xs"
                                        className="absolute bottom-1 left-1"
                                        onPointerDown={(event) => event.preventDefault()}
                                        onClick={() =>
                                          retryAttachmentUpload({
                                            environmentId,
                                            image,
                                            draftTarget: attachmentDraftTarget,
                                          })
                                        }
                                        disabled={!canOperateThread}
                                        aria-label={`Try uploading ${fileLabel(image.name)} again`}
                                      />
                                    }
                                  >
                                    <RefreshIcon />
                                  </TooltipTrigger>
                                  <TooltipPopup side="top">{upload.reason}</TooltipPopup>
                                </Tooltip>
                              )}
                              {/* Snap-shot frames reveal their remove button on hover or focus. */}
                              <span
                                className={cn(
                                  "absolute right-1 top-1 flex",
                                  "opacity-0 transition-opacity pointer-coarse:opacity-100 group-hover/attachment:opacity-100 group-focus-within/attachment:opacity-100",
                                )}
                              >
                                <Button
                                  variant="media-close"
                                  size="icon-xs"
                                  onPointerDown={(event) => event.preventDefault()}
                                  onClick={() => removeComposerImage(image.id)}
                                  aria-label={`Remove ${fileLabel(image.name)}`}
                                >
                                  <XIcon />
                                </Button>
                              </span>
                            </SnapShotAttachmentFrame>
                          );
                        })
                        .concat(
                          uncommittedSnapShotIds.map((captureId) => (
                            <SnapShotAttachmentFrame
                              key={captureId}
                              aria-hidden="true"
                              animationId={captureId}
                              animationSource={
                                pendingSnapShotAnimations.find(
                                  (capture) => capture.id === captureId,
                                )?.source
                              }
                              className={cn(
                                SNAP_SHOT_ATTACHMENT_FRAME_CLASS,
                                "invisible shrink-0 snap-start bg-background",
                              )}
                            />
                          )),
                        )}
                      {composerVideos.map((file) => {
                        const fileCanUpload =
                          supportsAttachmentUploads &&
                          maxFileAttachmentBytes !== null &&
                          file.sizeBytes <= maxFileAttachmentBytes;
                        const upload = fileCanUpload ? uploadsByImageId[file.id] : undefined;
                        return (
                          <div
                            key={file.id}
                            className="relative h-16 w-16 shrink-0 snap-start overflow-hidden rounded-lg border border-border/80 bg-black"
                          >
                            <button
                              type="button"
                              className="flex h-full w-full cursor-zoom-in flex-col items-center justify-center gap-1 px-1 text-white"
                              aria-label={`Play ${fileLabel(file.name)}`}
                              onClick={(event) => {
                                if (file.file !== null) {
                                  const preview = buildExpandedImagePreview([file], file.id);
                                  if (preview) expandAttachment(event, preview);
                                  return;
                                }
                                if (!file.uploadedAttachmentId) return;
                                onFileOpen({ ...file, id: file.uploadedAttachmentId });
                              }}
                            >
                              {file.file && (
                                <>
                                  <ComposerVideoThumbnail file={file.file} />
                                  <span className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-black/10" />
                                </>
                              )}
                              <PlayIcon className="relative z-10 size-4 fill-current drop-shadow-md" />
                            </button>
                            {upload?.status === "uploading" && (
                              <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-background/85 px-1 text-center text-3xs text-foreground">
                                {formatAttachmentUploadProgress(upload.progress)}
                              </span>
                            )}
                            {upload?.status === "failed" && (
                              <Tooltip>
                                <TooltipTrigger
                                  render={
                                    <Button
                                      variant="overlay"
                                      size="icon-xs"
                                      className="absolute bottom-1 left-1"
                                      onPointerDown={(event) => event.preventDefault()}
                                      onClick={() =>
                                        retryAttachmentUpload({
                                          environmentId,
                                          image: file,
                                          draftTarget: attachmentDraftTarget,
                                        })
                                      }
                                      disabled={!canOperateThread}
                                      aria-label={`Try uploading ${fileLabel(file.name)} again`}
                                    />
                                  }
                                >
                                  <RefreshIcon />
                                </TooltipTrigger>
                                <TooltipPopup side="top">{upload.reason}</TooltipPopup>
                              </Tooltip>
                            )}
                            <Button
                              variant="media-close"
                              size="icon-xs"
                              className="absolute right-1 top-1"
                              onPointerDown={(event) => event.preventDefault()}
                              onClick={() => removeComposerFileFromDraft(file.id)}
                              aria-label={`Remove ${fileLabel(file.name)}`}
                            >
                              <XIcon />
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )}

                {!isComposerCollapsedMobile && !isComposerApprovalBlocked && audioLabel ? (
                  <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-info-foreground">
                    <HeadphonesIcon aria-hidden className="size-3.5" />
                    {audioLabel}
                  </div>
                ) : null}
                {!isComposerCollapsedMobile &&
                  !isComposerApprovalBlocked &&
                  composerOtherFiles.length > 0 && (
                    <div className="mb-3 flex flex-col gap-1">
                      {composerOtherFiles.map((file) => {
                        const fileCanUpload =
                          supportsAttachmentUploads &&
                          maxFileAttachmentBytes !== null &&
                          file.sizeBytes <= maxFileAttachmentBytes;
                        const upload = fileCanUpload ? uploadsByImageId[file.id] : undefined;
                        const needsReattach = composerFileNeedsReattach(file);
                        const canReattachFile =
                          fileStagingLimit !== null && file.sizeBytes <= fileStagingLimit;
                        return (
                          <div
                            key={file.id}
                            className="flex min-w-0 items-center gap-2 py-1 text-sm text-foreground"
                          >
                            <PierreEntryIcon
                              pathValue={file.name}
                              kind="file"
                              theme={resolvedTheme}
                            />
                            <button
                              type="button"
                              disabled={needsReattach}
                              className="min-w-0 flex-1 truncate text-left hover:underline focus-visible:outline-2"
                              onClick={() => setPreviewFileId(file.id)}
                            >
                              {fileLabel(file.name)}
                            </button>
                            <span className="shrink-0 text-xs text-secondary-label">
                              {needsReattach
                                ? canReattachFile
                                  ? "Attach again"
                                  : "Remove to send"
                                : upload?.status === "uploading"
                                  ? formatAttachmentUploadProgress(upload.progress)
                                  : formatAttachmentSize(file.sizeBytes)}
                            </span>
                            {!needsReattach && upload?.status === "failed" ? (
                              <Tooltip>
                                <TooltipTrigger
                                  render={
                                    <Button
                                      variant="ghost"
                                      size="icon-xs"
                                      onPointerDown={(event) => event.preventDefault()}
                                      onClick={() =>
                                        retryAttachmentUpload({
                                          environmentId,
                                          image: file,
                                          draftTarget: attachmentDraftTarget,
                                        })
                                      }
                                      disabled={!canOperateThread}
                                      aria-label={`Try uploading ${fileLabel(file.name)} again`}
                                    />
                                  }
                                >
                                  <RefreshIcon />
                                </TooltipTrigger>
                                <TooltipPopup side="top">{upload.reason}</TooltipPopup>
                              </Tooltip>
                            ) : null}
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              onPointerDown={(event) => event.preventDefault()}
                              onClick={() => removeComposerFileFromDraft(file.id)}
                              aria-label={`Remove ${fileLabel(file.name)}`}
                            >
                              <XIcon />
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )}

                <div
                  data-send-clearing={activeSendClearGhost ? "true" : undefined}
                  className={cn(
                    "relative",
                    isComposerResting && "flex min-w-0 items-center gap-1 pl-8",
                  )}
                  style={
                    isComposerResting && restingActionsWidth !== null
                      ? { paddingRight: `calc(${restingActionsWidth}px + 1rem)` }
                      : undefined
                  }
                >
                  {activeSendClearGhost ? (
                    <div
                      key={activeSendClearGhost.id}
                      aria-hidden="true"
                      data-composer-send-clear-ghost=""
                      className={cn(
                        "pointer-events-none absolute inset-0 z-10 overflow-hidden whitespace-pre-wrap wrap-break-word font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) max-sm:pointer-coarse:text-(length:--font-size-prompt-touch) leading-relaxed text-foreground composer-send-clear-fade",
                        !isLiteralPendingAnswer && "pe-8",
                        isComposerResting && "left-8",
                      )}
                    >
                      {activeSendClearGhost.text}
                    </div>
                  ) : null}
                  {previewFile ? (
                    <Dialog
                      open
                      onOpenChange={(open) => {
                        if (!open) setPreviewFileId(null);
                      }}
                    >
                      <DialogPopup
                        {...composerFloatingLayerProps}
                        className="h-[min(85vh,52rem)] max-w-4xl overflow-hidden"
                        showCloseButton={false}
                      >
                        <DialogTitle className="sr-only">{fileLabel(previewFile.name)}</DialogTitle>
                        <AttachmentFilePreview
                          key={previewFile.id}
                          name={previewFile.name}
                          mimeType={previewFile.mimeType}
                          sizeBytes={previewFile.sizeBytes}
                          file={previewFile.file}
                          origin="Draft"
                          {...(previewFile.uploadedAttachmentId && previewFile.uploadEnvironmentId
                            ? {
                                asset: {
                                  environmentId: previewFile.uploadEnvironmentId,
                                  attachmentId: previewFile.uploadedAttachmentId,
                                },
                              }
                            : {})}
                          onRemove={() => {
                            if (queuedAttachments.files.includes(previewFile))
                              onRemoveEditingQueuedAttachment(previewFile.uploadedAttachmentId!);
                            else removeComposerFileFromDraft(previewFile.id);
                            setPreviewFileId(null);
                          }}
                          onClose={() => setPreviewFileId(null)}
                        />
                      </DialogPopup>
                    </Dialog>
                  ) : null}
                  <ComposerContextActionsContext value={composerContextActions}>
                    <ComposerPromptEditor
                      historyKey={
                        isComposerApprovalBlocked ||
                        (activePendingProgress && !isChoiceOnlyPendingQuestion)
                          ? undefined
                          : composerDraftTargetKey
                      }
                      ownerKey={composerDraftTargetKey}
                      ariaLabel="Message"
                      ariaDescribedBy={
                        activePendingProgress && !activePendingApproval ? requestTextId : undefined
                      }
                      suggestionListId={composerSuggestionListId}
                      activeSuggestionId={
                        composerSuggestionListVisible && activeComposerMenuItem
                          ? composerSuggestionOptionId(
                              composerSuggestionListId,
                              activeComposerMenuItem.id,
                            )
                          : undefined
                      }
                      editorRef={composerEditorRef}
                      richTextEnabled={settings.composerRichTextEnabled}
                      autocorrectEnabled={settings.composerAutocorrectEnabled}
                      literalText={isLiteralPendingAnswer}
                      isPathQueryActive={isPathQueryActiveStable}
                      value={
                        isComposerApprovalBlocked
                          ? ""
                          : activePendingProgress && !isChoiceOnlyPendingQuestion
                            ? activePendingProgress.customAnswer
                            : prompt
                      }
                      cursor={composerCursor}
                      contextRecords={composerContextRecords}
                      buildContextClipboardFragment={buildContextClipboardFragmentStable}
                      importContextFragment={importContextFragmentStable}
                      skills={selectedProviderSkills}
                      containerClassName={cn(isComposerResting && "min-w-0 flex-1")}
                      className={cn(
                        showMobilePendingAnswerActions && "max-sm:pb-12",
                        isComposerResting &&
                          "my-0 max-h-8 min-h-8 overflow-hidden py-0 whitespace-pre! leading-8",
                        isComposerApprovalState && "min-h-10",
                      )}
                      placeholderClassName={cn(
                        isComposerResting &&
                          "flex items-center overflow-hidden whitespace-nowrap leading-8",
                      )}
                      onChange={onPromptChangeStable}
                      onRestoreCursor={setComposerCursor}
                      onVisibleSelectionChange={expandComposerForEditorChangeStable}
                      onCommandKeyDown={onComposerCommandKeyStable}
                      onUndo={undoPendingPasteStable}
                      onAttachmentHistory={onAttachmentHistory}
                      onPageScrollKeyDown={onPageScrollKeyDown}
                      onPageScrollKeyUp={onPageScrollKeyUp}
                      onPageScrollRelease={onPageScrollRelease}
                      onCitationSubmitAndSend={submitCitationAndSendStable}
                      onCitationDraftSave={saveCitationDraftToPromptStable}
                      onPaste={onComposerPasteStable}
                      placeholder={
                        isComposerApprovalBlocked
                          ? "Resolve this request to continue"
                          : hasApprovalRedirect
                            ? canDeclineApprovals
                              ? SAY_INSTEAD_OF_APPROVING
                              : ANSWER_APPROVAL_FIRST
                            : activePendingProgress
                              ? isChoiceOnlyPendingQuestion
                                ? "Choose an option above"
                                : pendingAnswerPlaceholder
                              : showPlanFollowUpPrompt && activeProposedPlan
                                ? "Add feedback to refine the plan, or leave this blank to implement it"
                                : projectSelectionRequired
                                  ? "Choose a project above to start a chat"
                                  : missingRoute
                                    ? "Choose an available model to send a message"
                                    : showProviderUnavailable
                                      ? providerUnavailablePlaceholder
                                      : (connectionPlaceholder ??
                                        (discord
                                          ? `Message #${threadTitle ? privateLabel("Chat", activeThreadId ?? "", threadTitle) : "new chat"}`
                                          : (idlePlaceholder ?? COMPOSER_PLACEHOLDER)))
                      }
                      disabled={
                        isConnecting ||
                        isComposerApprovalBlocked ||
                        projectSelectionRequired ||
                        isChoiceOnlyPendingQuestion ||
                        activePendingIsResponding
                      }
                    />
                  </ComposerContextActionsContext>
                  {isComposerResting ? collapsedComposerImagePreviews : null}
                  {showMobilePendingAnswerActions ? (
                    <div
                      data-chat-composer-mobile-pending-actions="true"
                      className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-end gap-1 [&>*]:pointer-events-auto"
                    >
                      {showComposerAttachAction ? (
                        <div className="mr-auto flex">
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="ghost"
                            aria-label="Attach files"
                            disabled={
                              !canOperateThread || activePendingIsResponding || isConnecting
                            }
                            onPointerDown={(event) => event.preventDefault()}
                            onClick={openAttachmentPickerStable}
                          >
                            <PaperclipIcon />
                          </Button>
                        </div>
                      ) : null}
                      <ComposerPrimaryActions
                        compact
                        canOperateThread={canOperateThread}
                        pendingAction={pendingPrimaryAction}
                        isRunning={false}
                        canInterrupt={false}
                        showPlanFollowUpPrompt={false}
                        promptHasText={false}
                        isSendBusy={isSendBusy}
                        sendDisabledReason={sendDisabledReason}
                        isConnecting={isConnecting}
                        isEnvironmentUnavailable={
                          disconnectedSendBlocked || noProviderAvailable || projectSelectionRequired
                        }
                        unavailableReason={sendUnavailableReason}
                        isPreparingWorktree={false}
                        hasSendableContent={false}
                        preserveComposerFocusOnPointerDown
                        onPreviousPendingQuestion={onPreviousActivePendingUserInputQuestion}
                        onInterrupt={onInterrupt}
                        onStopReply={onStopReply}
                        stopHelperSummary={stopHelperSummary}
                        onImplementPlanInNewThread={
                          handleImplementPlanInNewThreadPrimaryActionStable
                        }
                      />
                    </div>
                  ) : null}
                </div>
              </div>

              <ComposerPromptLengthValidation
                message={providerInputSubmissionError ?? composerSubmissionError}
              />
              {hasApprovalRedirect && canDeclineApprovals && !isComposerCollapsedMobile ? (
                <p className="px-3 pb-1 text-xs text-muted-foreground sm:px-4" role="status">
                  {APPROVAL_REDIRECT_HINT}
                </p>
              ) : null}

              {/* Keep the picker mounted while a narrow composer folds on blur. */}
              {showComposerAttachAction && !isComposerApprovalBlocked ? (
                <input
                  // A picker can return after a question or a queued edit has gone away.
                  key={attachmentTargetKey}
                  ref={attachmentInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(event) => {
                    const files = Array.from(event.currentTarget.files ?? []);
                    event.currentTarget.value = "";
                    // Inserting a chip refocuses the editor after the draft renders;
                    // focusing synchronously here would report the editor's stale text
                    // over the prompt that was just written.
                    void addComposerAttachments(files).then((inserted) => {
                      if (!inserted) focusComposer();
                    });
                  }}
                />
              ) : null}

              {/* Bottom toolbar */}
              {isComposerCollapsedMobile || isComposerApprovalBlocked ? null : (
                <div
                  data-chat-composer-footer="true"
                  data-chat-composer-footer-compact={isComposerFooterCompact ? "true" : "false"}
                  className={cn(
                    "flex min-w-0 flex-nowrap items-center justify-between gap-1 overflow-visible px-3 pb-3 sm:px-4 sm:pb-4",
                    pendingUserInputs.length > 0 && "pt-2",
                    showMobilePendingAnswerActions && "hidden sm:flex",
                    isComposerResting &&
                      "pointer-events-none absolute inset-x-px z-10 h-12 gap-0 py-0 sm:gap-0 sm:py-0",
                    isComposerResting &&
                      (showInlineRestingControls ? "bottom-[calc(2rem+1px)]" : "bottom-px"),
                  )}
                >
                  <div className="pointer-events-auto shrink-0">
                    {
                      <ComposerAddMenu
                        key={composerTargetKey(composerDraftTarget)}
                        showAttachFiles={showComposerAttachAction}
                        showComparison={showModelComparisonAction}
                        onScheduleMessage={openScheduleMessageStable}
                        scheduleUnavailableReason={scheduleUnavailableReason}
                        onManageScheduledMessages={onManageScheduledMessages}
                        comparisonEnabled={multipleModelSelections !== null}
                        comparisonDisabled={modelComparisonDisabled}
                        onAttachFiles={openAttachmentPickerStable}
                        {...(editingDraft && attachmentCount > 1
                          ? { onRemoveAttachments: removeAllAttachments }
                          : {})}
                        {...(canAddSecret ? { onAddSecret: openAddSecretStable } : {})}
                        onComparisonChange={handleComparisonChangeStable}
                        {...(hasEarlierPrompts
                          ? { onShowEarlierPrompts: openEarlierPromptsStable }
                          : {})}
                        existingThread={hasThreadShell}
                        subagentsEnabled={
                          hasThreadShell
                            ? threadSubagentsEnabled !== false
                            : draftSubagentsEnabled !== false
                        }
                        subagentsOffInSettings={subagentsOffBySettings}
                        {...(activeThreadId === null ||
                        activeThreadEnvironmentId === undefined ||
                        !canOperateThread
                          ? {}
                          : {
                              onSubagentsChange: onSubagentsChangeStable,
                            })}
                      />
                    }
                  </div>
                  <div
                    ref={attachExpandedControls}
                    data-chat-composer-controls="left"
                    data-chat-composer-footer-controls="true"
                    onFocusCapture={expandedControlsScroll.onFocusCapture}
                    onScroll={expandedControlsScroll.measure}
                    onWheel={expandedControlsScroll.onWheel}
                    className={cn(
                      "relative -m-1 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
                      expandedControlsScroll.fadeClassName,
                      isComposerResting && "hidden",
                    )}
                  >
                    {composerControlsCollapsed ? null : composerControls}
                  </div>

                  {/* Right side: send / stop button */}
                  <div
                    ref={setRestingActionsElement}
                    data-chat-composer-actions="right"
                    data-chat-composer-transition-actions="true"
                    data-chat-composer-primary-actions-compact={
                      isComposerPrimaryActionsCompact ? "true" : "false"
                    }
                    className="pointer-events-auto flex shrink-0 flex-nowrap items-center justify-end gap-2"
                  >
                    {subagentsOffConfirmOpen ? (
                      <SubagentsOffDialog
                        modelLabel={activeThreadModelDisplayName ?? ""}
                        onCancel={() => setSubagentsOffConfirmOpen(false)}
                        onConfirm={() => {
                          setSubagentsOffConfirmOpen(false);
                          setSubagentsEnabled(false);
                        }}
                      />
                    ) : null}
                    {earlierPrompts !== null ? (
                      <ComposerPromptHistoryDialog
                        entries={earlierPrompts}
                        onClose={closeComposerDialog}
                        onSelect={useEarlierPromptStable}
                      />
                    ) : null}
                    {composerDialog?.kind === "schedule" ? (
                      <ScheduleMessageDialog
                        prompt={prompt}
                        cwd={gitCwd ?? undefined}
                        editingQueuedMessage={isEditingQueuedMessage}
                        threadContexts={composerThreadContexts}
                        computer={privateLabel(
                          "Computer",
                          environmentId,
                          labels.get(environmentId) ?? "the computer",
                        )}
                        disabledReason={
                          scheduleUnavailableReason ??
                          (environmentUnavailable
                            ? `Reconnect ${environmentUnavailable.label} before scheduling this message.`
                            : !canScheduleMessage
                              ? "You do not have permission to schedule messages."
                              : modelComparisonDisabled
                                ? "Wait for the chat to be ready or finish any pending request before scheduling."
                                : schedulingContentReason)
                        }
                        onClose={closeComposerDialog}
                        onSchedule={async (runAt, commandId) => {
                          const warning = composerEditorRef.current?.pendingInputWarning();
                          if (warning) throw new Error(warning);
                          // A clipboard read can be in flight before the draft has a file or chip.
                          if (pendingDraftWork.has(attachmentTargetKey)) {
                            throw new Error("Wait for the attachment to finish before scheduling.");
                          }
                          await onScheduleMessage(runAt, commandId);
                        }}
                        onRepeat={onRepeatMessage}
                      />
                    ) : null}
                    <ComposerFooterPrimaryActions
                      // Stop state belongs to one thread; the composer stays mounted across threads.
                      key={`${environmentId}:${activeThreadId ?? "new"}`}
                      compact={isComposerResting || isComposerPrimaryActionsCompact}
                      canOperateThread={canOperateThread || (scopesPending && phase !== "running")}
                      activeContextWindow={
                        settings.contextWindowMeterEnabled ? activeContextWindow : null
                      }
                      reserveContextWindowMeter={reserveContextWindowMeter}
                      activeThreadModelDisplayName={activeThreadModelDisplayName}
                      pendingAction={pendingPrimaryAction}
                      isRunning={followUpRunning && !isSideChatPrompt && !isForkPrompt}
                      canInterrupt={canInterrupt}
                      waitingForConnection={waitingForConnection}
                      runId={runtimeActiveRunId}
                      canSteer={canSteer && !isCompacting}
                      followUpBehavior={followUpBehavior}
                      alternateShortcutLabel={shortcutLabelForCommand(
                        keybindings,
                        "composer.sendAlternate",
                        {
                          context: {
                            composerFocus: true,
                            draftThreadRoute: routeKind === "draft",
                            turnRunning: true,
                          },
                        },
                      )}
                      showPlanFollowUpPrompt={
                        pendingUserInputs.length === 0 &&
                        !hasApprovalRedirect &&
                        showPlanFollowUpPrompt
                      }
                      promptHasText={prompt.trim().length > 0}
                      isSendBusy={isSendBusy}
                      sendDisabledReason={sendDisabledReason}
                      isConnecting={isConnecting}
                      isEnvironmentUnavailable={
                        disconnectedSendBlocked || noProviderAvailable || projectSelectionRequired
                      }
                      unavailableReason={sendUnavailableReason}
                      isPreparingWorktree={isPreparingWorktree}
                      hasSendableContent={composerSendState.hasSendableContent}
                      canResume={showResumeAction}
                      preserveComposerFocusOnPointerDown={isMobileViewport || isComposerResting}
                      isEditingQueuedMessage={isEditingQueuedMessage}
                      onSubmitMessage={handleSubmitMessageStable}
                      onResume={onResume}
                      onPreviousPendingQuestion={onPreviousActivePendingUserInputQuestion}
                      onInterrupt={onInterrupt}
                      onStopReply={onStopReply}
                      stopHelperSummary={stopHelperSummary}
                      onImplementPlanInNewThread={handleImplementPlanInNewThreadPrimaryActionStable}
                      compactDisabled={
                        compactDisabled || noProviderAvailable || isSendBusy || isConnecting
                      }
                      compactDisabledReason={resolvedCompactDisabledReason}
                      {...(compactCommandAvailable
                        ? { onCompactContext: compactThreadContextStable }
                        : {})}
                    />
                  </div>
                </div>
              )}
              {showInlineRestingControls ? (
                <div className="h-8">
                  <div
                    ref={setInlineRestingControlsHost}
                    className="absolute bottom-2 inset-x-4 min-w-0"
                  >
                    <div
                      ref={restingComposerControlsRef}
                      data-chat-composer-resting-controls="true"
                      aria-hidden={restingControlsVisible ? undefined : true}
                      inert={restingControlsVisible ? undefined : true}
                      className={cn(
                        "relative flex w-max min-w-0 max-w-full items-center gap-1 text-muted-foreground [&_button]:text-xs!",
                        !restingControlsVisible && "invisible",
                      )}
                    >
                      {composerControls}
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          </ComposerSurface.Main>
        </div>
      </form>
      {addingSecret ? (
        <AddSecretDialog
          environmentId={environmentId}
          onSaved={(savedName) => {
            if (composerDraftTargetKeyRef.current !== addingSecret.targetKey) return;
            const current = promptRef.current;
            const placeholder = formatComposerSecretPlaceholder(savedName);
            const at = addingSecret.prompt === current ? addingSecret.at : current.length;
            const before = at > 0 && !/\s/u.test(current[at - 1]!) ? " " : "";
            const after = at < current.length && /\s/u.test(current[at]!) ? "" : " ";
            applyPromptReplacement(at, at, `${before}${placeholder}${after}`);
          }}
          onClose={() => setAddingSecret(null)}
        />
      ) : null}
    </>
  );
});
