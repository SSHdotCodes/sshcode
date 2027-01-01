import { useEnvironmentObjectUrl } from "../../assets/useEnvironmentObjectUrl";
import { Link2Icon, Unlink2Icon } from "lucide-react";
import type { ThreadLinkPeer } from "@t3tools/contracts";
import { usePrivacyLabel, usePrivacyMode } from "~/hooks/usePrivacyMode";
import { useServerConfig } from "../../state/entities";
import { createThreadProjectionCache } from "../../lib/threadProjectionCache";
import { broadcastSentLine } from "@t3tools/client-runtime/broadcast";
import { teamBoardNote } from "@t3tools/client-runtime/work-log/team-board-note";
import { openTeamBoard } from "../../state/teamBoard";
import { BugIcon, MessagesSquareIcon, WorkflowIcon } from "lucide-react";
import { UserMessageBubble } from "./UserMessageBubble";
import { noticeIsDivider } from "@t3tools/client-runtime/state/chat-dividers";
import {
  agentExit,
  providerErrorDetails,
  providerFailureLabel,
  providerFailureText,
} from "@t3tools/client-runtime/state/provider-error-presentation";
import { botInboundNote } from "@t3tools/client-runtime/state/bots";
import { notificationWakeStamp } from "@t3tools/client-runtime/work-log/monitor-notification";
import {
  createHistoryPrefetch,
  type ThreadHistoryWindow,
} from "@t3tools/client-runtime/state/threads";
import { historyGaps, nearbyHistoryGap } from "./timelineHistoryGaps";
import type { BotWakeItem } from "@t3tools/shared/bots";
import { BotInboundNotes } from "../bots/BotInboundNote";
import type { TimelineJumpRequest } from "@t3tools/client-runtime/state/thread-search";
import { DiscordSteerReply } from "../discord/DiscordSteerReply";
import { CasualAssistantSurface } from "../discord/CasualAssistantSurface";
import { flushSync } from "react-dom";
import { CasualWorkStatus } from "../discord/CasualWorkStatus";
import { casualVoiceActive } from "@t3tools/shared/casualVoice";
import { useDiscordProfile } from "../discord/DiscordProfile";
import { discordAvatarIdentity } from "@t3tools/shared/discordProfile";
import { serverEnvironment } from "../../state/server";
import { environmentShell } from "../../state/shell";
import { environmentSummaries } from "../../state/presentation";
import { harnessMascotAgentId } from "@t3tools/shared/harnessMascots";
import { remarkKeepWindowsPaths } from "@t3tools/shared/markdownPipeline";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import "./discordChat.css";
import { useUiMode } from "~/hooks/useTheme";
import { useUser } from "@clerk/react";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import type { HarnessMascotState } from "@t3tools/shared/harnessMascots";
import { HarnessMascot } from "../HarnessMascot";
import { TurnWaitClock } from "../TurnWaitClock";
import { turnWaitLabel } from "@t3tools/shared/chatControls";
import { ThreadFindTimelineContext } from "./ThreadFindProvider";
import {
  MarkdownFindContext,
  MarkdownToggledSectionsContext,
  useFindRevealRef,
} from "./markdownFindContext";
import { useChatCanvas } from "./ChatCanvasContext";
import { WorkingTimer } from "./WorkingTimer";
import {
  ActivityShimmerOverlay,
  LiveStatusRow,
  ToolElapsed,
  LiveToolLabel,
  useLiveStatusClock,
} from "./LiveActivity";
import { LiveProgressTimeWithFinish, useLiveProgressTimeLeft } from "./LiveProgress";
import { WorkLogBlock, WorkLogButton, WorkLogDetails, WorkLogList, WorkLogRow } from "./WorkLog";
import { MiddleTruncate } from "../ui/middle-truncate";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import {
  SCHEDULE_PAUSE_NOTICE_PREFIX,
  type TurnItemId,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import { formatSteerWaitElapsed, type SteerWait } from "./steerWait";
import { ReadOnlySourcePreview } from "../files/AttachmentFilePreview";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  getQuestionAnswerPreview,
  getQuestionAnswerText,
  getQuestionTextPreview,
  hasQuestionAnswer,
} from "@t3tools/client-runtime/work-log/user-input";
import {
  deriveTimelineMinimapItems,
  deriveTimelineMinimapBuckets,
  type TimelineMinimapBucket,
  resolveTimelineMinimapPreview,
  type TimelineMinimapItem,
} from "./timelineMinimapItems";
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  COMPOSER_CONTEXT_KINDS,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  TURN_STOPPED_CODE,
  type AssistantCitation,
  type EnvironmentId,
  type MessageId,
  type OrchestrationV2LiveProgress,
  type OrchestrationV2ProviderTurnGeneration,
  type OrchestrationV2TurnItem,
  type OrchestrationV2ThreadProjection,
  type RunAttemptId,
  type ScopedThreadRef,
  type ServerProvider,
  type ServerProviderSkill,
  type RunId,
  ThreadId,
  type ToolActivityIcon,
} from "@t3tools/contracts";
import { parseScopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import {
  findLatestProjectedSubagent,
  findProjectedSubagent,
} from "@t3tools/client-runtime/state/orchestration-v2-projection";
import {
  agentMessagePreview,
  resolveUserMessagePresentation,
  userMessageDeliveryStatus,
  userMessageIntent,
} from "@t3tools/client-runtime/user-message";
import { Link } from "@tanstack/react-router";
import { canForkProjectedAssistantItem } from "@t3tools/client-runtime/state/thread-workflows";
import { notificationChildThreadId } from "@t3tools/client-runtime/state/thread-execution";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import {
  latestThoughtParagraph,
  liveThoughtLine,
  resolveWorkEntryToolPresentation,
  resolveViewedImageAsset,
  runningToolStatusLabel,
  workEntryViewedImagePath,
} from "@t3tools/client-runtime/work-log/presentation";
import { resolveWorkGroupScrollAnchor } from "@t3tools/client-runtime/work-log/scroll-anchor";
import {
  turnItemHasDetail,
  turnItemNeedsDetailFetch,
} from "@t3tools/client-runtime/work-log/item-detail";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import {
  formatSubagentDisplayTitle,
  SUBAGENT_GROUP_MIN_SIZE,
  subagentChatsNeedingYou,
  subagentGroupKeepsShown,
  subagentGroupName,
  subagentGroupState,
  subagentAwayLabel,
  summarizeSubagentGroup,
  type SubagentGroupState,
} from "@t3tools/client-runtime/state/subagent-display";
import { resultRefsAt } from "@t3tools/client-runtime/state/subagent-results";
import { everySecond } from "~/lib/everySecond";
import { observeResize } from "~/lib/observeResize";

const NOOP_USE_ARTIFACT_TEMPLATE = () => {};
const NOOP_OPEN_ATTACHMENT = (_attachment: ChatFileAttachment) => {};

import { resolveChatListAnchoredEndSpace } from "@t3tools/shared/chatList";
import { toolActivityFaviconUrl } from "@t3tools/shared/favicon";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import { formatGenerationRate, generationRateDetails } from "@t3tools/shared/generationRate";
import { getProjectFaviconCacheKey } from "@t3tools/shared/projectFavicon";
import { claudeSkillInvocation, isJavaScriptReplTool } from "@t3tools/shared/toolActivity";
import { observeVisibleAnimation } from "../../lib/visibleAnimation";
import { ThreadVisitContext } from "../../hooks/useThreadVisitWatermark";
import { reportChatShown } from "../../lib/chatSwitchTiming";
import {
  createContext,
  Fragment,
  memo,
  use,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  LegendList,
  type LegendListRef,
  type LegendListState,
  type MaintainScrollAtEndOptions,
} from "@legendapp/list/react";
import { InlineDiff } from "./lazyPanels";
import {
  type TimelineEntry,
  type WorkLogEntry,
  createMessageAttachmentPreviewProjector,
  selectMessageImageResources,
  workEntryDisplayIndicatesToolFailure,
  workEntrySignalsSevereFailure,
  workLogEntryIsToolLike,
} from "../../session-logic";
import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import {
  type ChatAttachment,
  type ChatMessage,
  type ChatFileAttachment,
  type ChatImageAttachment,
  isFileAttachment,
  isImageAttachment,
  isVideoAttachment,
  type TurnDiffSummary,
} from "../../types";
import { getRenderablePatch } from "../../lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "../../lib/syntaxHighlighting";
import ChatMarkdown, { ChatMarkdownAssetImage } from "../ChatMarkdown";
import { XPostEmbeds } from "./XPostEmbeds";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Root, RootContent } from "mdast";
import { AppMark } from "../AppMark";
import { ThreadContextChip } from "../ThreadContextChip";
import {
  BotIcon,
  BotMessageSquareIcon,
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CircleAlertIcon,
  CircleStopIcon,
  DownloadIcon,
  EyeIcon,
  GitForkIcon,
  GlobeIcon,
  PinIcon,
  HashIcon,
  MessageCircleIcon,
  MessageCircleReplyIcon,
  MousePointerClickIcon,
  PaintbrushIcon,
  Redo2Icon,
  Minimize2Icon,
  SearchIcon,
  SmartphoneIcon,
  SquarePenIcon,
  TerminalIcon,
  Undo2Icon,
  HammerIcon,
  WrenchIcon,
  Code2Icon,
  XIcon,
  ZapIcon,
  RotateCcwIcon,
} from "lucide-react";
import { ChevronDown, ChevronRight, Link as LinkIconNode } from "lucide";
import type {
  ComposerContextId,
  ComposerContextRecord,
  KnownComposerContextRecord,
} from "@t3tools/contracts";
import { Button, InlineButton } from "../ui/button";
import { LinkedEditRow } from "./LinkedEditRow";
import { SchedulePauseRow } from "./SchedulePauseRow";
import { MorphIcon } from "~/components/MorphIcon";
import { useAssetUrlRefresh, useAssetUrls, useAssetUrlState } from "../../assets/assetUrls";
import { MessageImageActions } from "../media/MessageImage";
import type { MediaActionSource } from "../media/MediaActions";
import { showAttachmentMenu } from "./attachmentMenu";
import { fileDragProps } from "~/lib/fileDrag";
import { imageAttachmentOriginalResource } from "@t3tools/client-runtime/image-attachment-size";
import { MediaVideoPlayer } from "../media/MediaVideoPlayer";
import { isEditableFocused } from "~/lib/editableFocus";
import { isLongTimelineJump, isTimelineScrollTarget } from "./timelineScrollTarget";
import { getVirtualizedScrollFadeClassName } from "../ui/scroll-area";
import {
  buildAttachmentVideoAsset,
  buildAttachmentVideoPreview,
  buildExpandedImagePreview,
  ExpandedImagePreview,
} from "./ExpandedImagePreview";
import { buildQuestionImagePreview, questionImageResource } from "./QuestionImages";
import {
  SNAP_SHOT_ATTACHMENT_FRAME_CLASS,
  SnapShotAttachmentDetails,
} from "./SnapShotAttachmentDetails";
import { ProposedPlanCard } from "./ProposedPlanCard";
import {
  AgentCard,
  AgentCardSkeleton,
  CardReplyGlyph,
  type AgentCardSendPayload,
} from "./AgentCard";
import { cardReplyUserBubbleText } from "@t3tools/shared/cards";
import { HtmlRenderFrame } from "./HtmlRenderFrame";
import { McpAppFrame } from "./McpAppFrame";
import { ChangedFilesCard } from "./ChangedFilesTree";
import { useFileContextMenuHandler } from "../../fileContextMenu";
import { workStatusLines } from "@t3tools/client-runtime/state/session-boxes";
import { useNowMinuteMs, useTodayStartMs } from "../../hooks/useNowMinute";
import {
  useChildThreadInputs,
  useLinkedThreadShell,
  useProject,
  useThreadShell,
  useThreadProjectionPart,
  useThreadTurnWait,
} from "../../state/entities";
import {
  CHAT_TIMELINE_ANCHOR_OFFSET,
  readTimelineViewState,
  rememberTimelineDisclosures,
  rememberTimelinePosition,
  timelineContentOverflowsViewport,
} from "./timelineScrollAnchoring";
import { MessageCopyButton } from "./MessageCopyButton";
import { ContinueOnModelButton } from "./ContinueOnModelButton";
import { useStore } from "zustand";
import { shouldAnimateTimelineRowArrival, useTimelineArrivals } from "./timelineArrivals";
import { useKeepLineThroughFontChange } from "./useKeepLineThroughFontChange";
import { useKeptChatPaneHidden } from "./KeptChatPane";
import { ReplaceProviderCredentialButton } from "./ReplaceProviderCredentialButton";
import { expiredPlanNotice } from "./expiredPlanNotice";
import { canContinueOnAnotherModel, canTryAgain, type ContinueCandidate } from "./continueOnModel";
import { promptLinkFor } from "../promptLinks/copyPromptLink";
import { PierreEntryIcon } from "./PierreEntryIcon";
import { WorkspaceEntryIcon, WorkspaceEntryTooltip } from "./WorkspaceEntryIcon";
import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";
import {
  captureAssistantTextSelection,
  createAssistantTextSelector,
  resolveAssistantCitationRange,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import {
  AssistantCitationSource,
  type AssistantCitationRequest,
  type AssistantCitationTarget,
} from "./AssistantCitationSource";
import { useAssistantCitationTarget } from "./useAssistantCitationTarget";
import {
  decorateMessagesTimelineRows,
  completedTimelineRunDuration,
  stableTimelineRuns,
  type TimelineMessageRun,
  agentActivityRunId,
  discordMessageTimestamp,
  computeStableMessagesTimelineRows,
  deriveMessagesTimelineRowsWithState,
  liveWorkEntryLabel,
  resolveAssistantMessageCopyState,
  resolveTimelineIsAtEnd,
  resolveTimelineMinimapHasPersistentGutter,
  resolveTimelineMinimapCurrentIndex,
  resolveTimelineMinimapHeightStyle,
  resolveTimelineMinimapHitStripWidth,
  resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapInteractiveWidth,
  resolveTimelineMinimapNavigationInteractive,
  resolveTimelineMinimapPreviousIndex,
  shouldShowTimelineMinimap,
  timelineMinimapHasPrevious,
  resolveWorkGroupScrollIndex,
  newestAnsweredRequestId,
  openingBriefMessageId,
  shouldCollapseUserMessage,
  shouldFollowWorkGroupAppend,
  singleToolCallLabel,
  timelineJumpStep,
  timelineTurnFoldRunIdsByEntryId,
  timelineFindTarget,
  timelineMessageLengthBucket,
  openingTimelineRowHeight,
  timelineSelectionSpanRowIds,
  threadReadLabelPrefix,
  threadReadTargetId,
  threadReadTargetTitle,
  toolGroupAction,
  privateWorkFileLabel,
  workEntryDisplayLabel,
  workEntryFileLabel,
  workEntryReadOutput,
  workEntryIsVisibleInGroup,
  workGroupViewedImagePaths,
  workGroupOutputImages,
  workGroupImageNotices,
  worktreeSetupAgentStarted,
  type StableMessagesTimelineRowsState,
  type MessagesTimelineRow,
  type TimelineLatestRun,
  type WorkGroupScrollAnchor,
  unfinishedAnswerLabel,
} from "./MessagesTimeline.logic";
import { type ThreadFindMatch } from "./threadFind";
import { useThreadFindNavigation } from "./useThreadFindNavigation";
import {
  useTimelinePromptNavigation,
  type TimelinePromptNavigation,
} from "./useTimelinePromptNavigation";
import { readThreadFindPosition, readThreadFindSelection } from "./threadFindPosition";
import type { ThreadFindPositionReader } from "./threadFind";
import { TerminalContextInlineChip } from "./TerminalContextInlineChip";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger, TooltipScrollDismissArea } from "../ui/tooltip";
import { WorktreeSetupCard } from "./WorktreeSetupCard";
import {
  ContextChipPopover as UserMessageContextPopover,
  ContextChipShell,
  FileChip,
  ImageChipButton,
  PULL_REQUEST_CHIP_KINDS,
  PullRequestChip,
  UnresolvedChip,
} from "../contextChipParts";
import {
  asKnownContextRecord,
  isPullRequestSummaryContext,
  pullRequestContextDisplayState,
  pullRequestContextKindLabel,
  resolveUserMessageContext,
  reviewCommentContextLabel,
  selectedMessageContextFragment,
} from "~/lib/composerContextRecords";
import {
  chippedAttachmentIds,
  formatComposerContextReference,
} from "@t3tools/shared/composerContextReferences";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { chatMarkdownClipboardPayload } from "../../markdown-clipboard";
import { ContextChip, ContextChipLabel, type ContextChipKind } from "../ContextChip";
import { createContextPresentationRegistry } from "../contextPresentationRegistry";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import { useClientSettings } from "~/hooks/useSettings";
import type { ChatMarkdownContextReference } from "../ChatMarkdown";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { useAttachmentUploadStore } from "~/lib/attachmentUploadQueue";
import { formatAttachmentUploadProgress, sentFilesProgress } from "~/lib/attachmentUploadState";
import { WebsiteLetterTile } from "../WebsiteLetterTile";
import { useUiStateStore } from "~/uiStateStore";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import {
  formatChatTimestampTooltip,
  formatDayAwareTimestamp,
  formatTimestamp,
  formatUpcomingTimestamp,
} from "../../timestampFormat";
import { FetchedToolOutput, V2ItemInspector } from "./V2ItemInspector";
import { useV2ItemSupport } from "../../state/v2ItemSupport";
import { Collapsible, CollapsibleTrigger, CollapsiblePanel } from "../ui/collapsible";
import {
  isV2LifecycleItem,
  SubagentElapsed,
  SubagentNotificationLink,
  SubagentReports,
  CreatedChatTimelineLink,
  ModelSwitchRow,
  V2LifecycleRow,
  type HandoffTimelineRun,
} from "./V2LifecycleRow";
import { IMAGE_GENERATOR_NATIVE_TYPE, SubagentTeamRing } from "./SubagentCard";
import { SecretRequestCard } from "./SecretRequestCard";
import { ToolOutputDisclosureContext, ToolOutputText } from "./ToolOutputText";
import {
  useKeepEndThroughWidthChange,
  useKeepEndWhenWorkEnds,
} from "./useKeepEndThroughWidthChange";
import { usePersistentDisclosure } from "./usePersistentDisclosure";

import { SkillChipIcon, SkillInlineText } from "./SkillInlineText";
import * as DateTime from "effect/DateTime";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import { forwardWheelToTimeline } from "./timelineMinimapWheel";
import {
  buildReviewCommentRenderablePatch,
  formatReviewCommentFence,
  type ReviewCommentContext,
} from "../../reviewCommentContext";

/** Save/Copy/Share from the timeline use the full-size original when one was kept. */
function timelineImageActionsSource(
  image: {
    readonly id: ChatImageAttachment["id"];
    readonly name: string;
    readonly previewUrl?: string | undefined;
    readonly original?: ChatImageAttachment["original"];
    readonly sentSize?: ChatImageAttachment["sentSize"];
  },
  environmentId: EnvironmentId,
): MediaActionSource {
  const src = image.previewUrl ?? "";
  const originalResource = imageAttachmentOriginalResource(image);
  return {
    kind: "image",
    name: image.name,
    src,
    environmentId,
    ...(image.original && originalResource
      ? {
          original: {
            ...image.original,
            src: null,
            asset: { environmentId, resource: originalResource },
            ...(image.sentSize ? { sentSize: image.sentSize } : {}),
          },
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Context — shared state consumed by every row component via Context.
// Propagates through LegendList's memo boundaries for shared callbacks and
// non-row-scoped state. `nowIso` is intentionally excluded — self-ticking
// components (LiveElapsed) handle it.
// ---------------------------------------------------------------------------

interface TimelineAutoModelNote {
  readonly messageId: MessageId;
  readonly text: string;
}

interface TimelineRowSharedState {
  searchJump: { readonly rowId: string } | null;
  discord: boolean;
  botChat: boolean;
  casualVoice: boolean;
  onCiteAssistantText: MessagesTimelineProps["onCiteAssistantText"];
  citationRequest: AssistantCitationTarget | null;
  listRef: React.RefObject<LegendListRef | null>;
  mediaJump?: TimelineJumpRequest | null;
  onMediaJumpHandled?: ((sequence: number) => void) | undefined;
  timestampFormat: TimestampFormat;
  routeThreadKey: string;
  teamBoardThreadRef: ScopedThreadRef | null;
  threadRef: ScopedThreadRef | null;
  markdownCwd: string | undefined;
  resolvedTheme: "light" | "dark";
  workspaceRoot: string | undefined;
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  /** Provider snapshots for resolving handoff endpoints to icons + model names. */
  providerStatuses: ReadonlyArray<ServerProvider>;
  /** Projection runs, for recovering handoff models on legacy items. */
  runs: ReadonlyArray<TimelineMessageRun>;
  activeThreadEnvironmentId: EnvironmentId;
  onRevertToTurnCount: (targetTurnCount: number, messageId: MessageId) => void;
  onUseArtifactTemplate: (template: CodexArtifactTemplate) => void;
  /** Sends text an MCP App asked to post, after the user approved it. */
  onSendAppMessage: ((text: string) => Promise<void>) | undefined;
  /** Sends a reply from an interactive native card (steers if running). */
  onSendCardReply: ((payload: AgentCardSendPayload) => Promise<void>) | undefined;
  /** Opens an answered question again, to send another answer. */
  onChangeAnswer: ((requestId: string) => void) | undefined;
  /** Its row always shows "Change"; an older answer's row shows it on hover. */
  newestAnswerId: string | null;
  /**
   * An MCP App row entering or leaving full screen. The row stays rendered
   * and the list stops following new output meanwhile, so the app is not
   * virtualized away while the reader is using it.
   */
  onAppFullscreenChange: (rowId: string, fullscreen: boolean) => void;
  onRunShellCommand: ((command: string) => void) | undefined;
  /** A steer the agent hasn't read yet, waiting on running tool calls. */
  steerWait: SteerWait | null;
  onSendSteerNow: ((toolItemIds: ReadonlyArray<TurnItemId>) => Promise<void>) | null;
  /** What Auto picked, under the message it picked for. */
  autoModelNote: TimelineAutoModelNote | null;
  /** The message a chat started by an agent opens on, once the start of the chat is loaded. */
  briefMessageId: MessageId | null;
  /** The lead of a subagent's chat; the header already names it. */
  parentThreadId: ThreadId | null;
  findActive: boolean;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  displayThreadKey?: string;
  onOpenTurnDiff: (runId: RunId, filePath?: string) => void;
  onOpenThread: (
    threadId: OrchestrationV2TurnItem["threadId"],
    results?: ReadonlyArray<ScopedThreadRef>,
  ) => void;
  onForkFromRun: (input: {
    readonly sourceThreadId: ThreadId;
    readonly runId: RunId;
  }) => Promise<void>;
  /** Messages pinned in this chat; their pin buttons show filled. */
  pinnedMessageIds: ReadonlySet<MessageId>;
  /** Pins or unpins an agent message; null hides the pin buttons. */
  onToggleMessagePin: ((messageId: MessageId, pinned: boolean, text: string) => void) | null;
  onRollbackCheckpoint: (input: {
    readonly checkpointId: string;
    readonly scopeId: string;
  }) => void;
  onToggleTurnFold: (runId: RunId, collapsed: boolean) => void;
  onToggleAttemptFold: (attemptId: RunAttemptId, collapsed: boolean) => void;
  onFileOpen: (attachment: ChatFileAttachment) => void;
  onFileDownload: (attachment: ChatFileAttachment) => void;
  openPullRequest: (event: MouseEvent<HTMLElement>, url: string) => void;
  onToggleWorkGroup: (groupId: string, anchorKey: string) => void;
  /** Holds the chat's place while a row opens or closes. A closing row keeps `control` where it was. */
  onToggleWorkEntry: (anchorKey: string, collapsed: boolean, control?: Element) => void;
  onCancelWorktreeSetup: (() => void) | null;
  retryableWorkspacePreparationRunIds: ReadonlySet<RunId>;
  onRetryWorkspacePreparation: ((runId: RunId) => void) | null;
  continueOnModel: TimelineContinueOnModel | null;
  onWorktreeSetupWorkLocally: (() => void) | null;
  onOpenWorktreeSetupTerminal: ((terminalId: string) => void) | null;
  workGroupViewState: WorkGroupViewState;
}

interface TimelineRowActivityState {
  mascotState: HarnessMascotState;
  liveStatusElapsedMs: ReturnType<typeof useLiveStatusClock>;
  serverClockOffsetMs: number;
  isWorking: boolean;
  /** The message that starts this turn has not reached the computer yet, so nothing works on it. */
  isSending: boolean;
  sendingAttachments: ReadonlyArray<ChatAttachment>;
  isCompacting: boolean;
  isRevertingCheckpoint: boolean;
  activeTurnInProgress: boolean;
  /** The agent waits on an approval or an answer from the user. */
  awaitingUser: boolean;
  isPreparingWorktree: boolean;
  latestRunId: RunId | null;
  latestRunFailed: boolean;
  /**
   * A worktree setup whose script is still running after the agent took
   * over. The working header shows it as a chip with a popover; the stage
   * list itself has already left the timeline.
   */
  backgroundWorktreeSetup: WorktreeSetupSnapshot | null;
}

const NO_PINNED_MESSAGES: ReadonlySet<MessageId> = new Set();
const NO_ATTACHMENTS: ReadonlyArray<ChatAttachment> = [];
const TimelineRowCtx = createContext<TimelineRowSharedState>(null!);
const TimelineRowActivityCtx = createContext<TimelineRowActivityState>(null!);
const TimelineArrivalsCtx = createContext<ReturnType<typeof useTimelineArrivals>>(null!);

/**
 * Tells the rows which of them just arrived. Every new row changes that twice, when it comes and
 * when its animation ends, so it is kept out of the timeline itself, which stays as it is.
 */
function TimelineArrivals(props: {
  scopeKey: string | null;
  rows: ReadonlyArray<MessagesTimelineRow>;
  children: ReactNode;
}) {
  const arrivals = useTimelineArrivals(props.scopeKey, props.rows);
  return <TimelineArrivalsCtx value={arrivals}>{props.children}</TimelineArrivalsCtx>;
}

type BotWakeNotes = ReadonlyMap<string, ReadonlyArray<BotWakeItem>>;
const NO_BOT_WAKE_NOTES: BotWakeNotes = new Map();
// Only wake rows read the notes, so a new note does not redraw every row of a bot's chat.
const BotWakeNotesCtx = createContext<BotWakeNotes>(NO_BOT_WAKE_NOTES);

function TimelineRowProviders(props: {
  shared: TimelineRowSharedState;
  botWakeNotes: BotWakeNotes;
  children: ReactNode;
}) {
  return (
    <TimelineRowCtx value={props.shared}>
      <MarkdownToggledSectionsContext value={props.shared.workGroupViewState.expandedEntries}>
        <BotWakeNotesCtx value={props.botWakeNotes}>{props.children}</BotWakeNotesCtx>
      </MarkdownToggledSectionsContext>
    </TimelineRowCtx>
  );
}

interface TimelineGenerationState {
  readonly byRunId: ReadonlyMap<RunId, OrchestrationV2ProviderTurnGeneration>;
  /** The running run's rate, for the working header. */
  readonly running: OrchestrationV2ProviderTurnGeneration | undefined;
  /** Token use High: the chat's live progress, whose time left replaces the rate. */
  readonly liveProgress?: OrchestrationV2LiveProgress | undefined;
}

// Its own context: rates change with every model reply, and only the rows that show one rerender.
const TimelineGenerationCtx = createContext<TimelineGenerationState>({
  byRunId: new Map(),
  running: undefined,
});
const EMPTY_GENERATIONS: ReadonlyMap<RunId, OrchestrationV2ProviderTurnGeneration> = new Map();

interface WorkGroupViewState {
  scrollPositions: Map<string, WorkGroupScrollAnchor>;
  expandedEntries: Set<string>;
}

const WorkGroupViewCtx = createContext<{
  state: WorkGroupViewState;
  onToggleEntry: (collapsed: boolean) => void;
} | null>(null);
const TIMELINE_LIST_HEADER = <div className="h-3 sm:h-4" />;
const TIMELINE_LIST_FADE_HEADER = (
  <div className="h-[var(--workspace-titlebar-scroll-fade-height)]" />
);
function TimelineListFooter({
  composerInset,
  children,
}: {
  readonly composerInset: number;
  readonly children?: ReactNode;
}) {
  return (
    <div>
      {children}
      <div aria-hidden style={{ height: composerInset }} />
      <div aria-hidden className="h-3 sm:h-4" />
    </div>
  );
}

const EMPTY_TIMELINE_SKILLS: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">> = [];
const TIMELINE_MAINTAIN_SCROLL_AT_END = {
  animated: false,
  on: {
    dataChange: true,
    // Composer inset changes must not move already-visible messages. New
    // rows and row growth still keep live-follow pinned through the other
    // triggers below.
    footerLayout: false,
    itemLayout: true,
    layout: true,
  },
} as const satisfies MaintainScrollAtEndOptions;
const EMPTY_TIMELINE_RUNS: ReadonlyArray<HandoffTimelineRun> = [];
const EMPTY_RUN_IDS: ReadonlySet<RunId> = new Set();

export interface TimelineContinueOnModel {
  readonly runId: RunId;
  readonly candidates: ReadonlyArray<ContinueCandidate>;
  readonly busy: boolean;
  readonly canTryAgain?: boolean;
  readonly onContinue: (candidate: ContinueCandidate) => void;
  /** Goes on with the chat's own model. */
  readonly onTryAgain: () => void;
}
// Streamed text lands a paragraph at a time. A smooth scroll to the end
// turns each landing into a short glide instead of a jump. Thread switches
// and layout settles keep the instant variant so nothing visibly travels.
const TIMELINE_MAINTAIN_SCROLL_AT_END_SMOOTH = {
  ...TIMELINE_MAINTAIN_SCROLL_AT_END,
  animated: true,
} as const satisfies MaintainScrollAtEndOptions;

/** How long after a chat is shown the messages it missed may still come in. */
const TIMELINE_CATCH_UP_MS = 1_000;

// ---------------------------------------------------------------------------
// Props (public API)
// ---------------------------------------------------------------------------

export interface MessagesTimelineHistoryControls {
  readonly unavailableEntryId?: string | undefined;
  readonly hasMoreHistory: boolean;
  readonly historyCursor: string | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly windows?: readonly ThreadHistoryWindow[] | undefined;
  readonly onLoadEarlier: (throughEntryId?: string, cursor?: string) => void;
}

interface MessagesTimelineProps {
  mascotState?: HarnessMascotState;
  citationRequest?: AssistantCitationRequest | null;
  citationHistoryLoading?: boolean;
  onCiteAssistantText?: (
    citation: AssistantCitation,
    sourceAnchor: AssistantCitationSourceAnchor,
  ) => boolean;
  /** Opens a side question about text selected in an answer. */
  onAskAboutAssistantText?: ((text: string) => void) | undefined;
  isWorking: boolean;
  /** Nothing works yet: the message that starts the turn has not reached the computer. */
  isSending?: boolean;
  /** The files of the messages that have not reached the computer. */
  sendingAttachments?: ReadonlyArray<ChatAttachment>;
  /** The live work belongs to a runless root turn (a provider-native subagent). */
  runlessWorkActive?: boolean;
  activeTurnInProgress: boolean;
  activeTurnStartedAt?: string | null;
  /** Each run's output speed, from its provider turns' `generation`. */
  generationByRunId?: ReadonlyMap<RunId, OrchestrationV2ProviderTurnGeneration>;
  /** Token use High: the chat's live progress, for time left in the working header. */
  liveProgress?: OrchestrationV2LiveProgress | undefined;
  worktreeSetup?: WorktreeSetupSnapshot | null;
  onCancelWorktreeSetup?: () => void;
  /** Runs whose failed workspace preparation can be retried, keyed by run id. */
  retryableWorkspacePreparationRunIds?: ReadonlySet<RunId>;
  onRetryWorkspacePreparation?: (runId: RunId) => void;
  /** The latest failed run's "Continue on <model>" choices, when its provider stopped it. */
  continueOnModel?: TimelineContinueOnModel | null;
  onWorktreeSetupWorkLocally?: () => void;
  onOpenWorktreeSetupTerminal?: (terminalId: string) => void;
  isPreparingWorktree?: boolean;
  isCompacting?: boolean;
  /** The agent waits on an approval or an answer from the user. */
  awaitingUser?: boolean;
  /** Thread state shown after the last message, such as a settled or snoozed line. */
  footer?: ReactNode;
  historyStart?: ReactNode;

  listRef: React.RefObject<LegendListRef | null>;
  /** The list has mounted, which it does only once the chat has something to show. */
  onListMount?: () => void;
  mediaJump?: TimelineJumpRequest | null;
  onMediaJumpHandled?: ((sequence: number) => void) | undefined;
  timelineEntries: ReadonlyArray<TimelineEntry>;
  promptNavigationRef?: React.RefObject<TimelinePromptNavigation | null>;
  latestRun: TimelineLatestRun | null;
  runningRunId?: RunId | null;
  turnDiffSummaries: ReadonlyArray<TurnDiffSummary>;
  /** The board a team board note opens: the lead's, also from a subagent's chat. */
  teamBoardThreadRef?: ScopedThreadRef | null;
  routeThreadKey: string;
  displayThreadKey?: string;
  /** The rows are a held snapshot of the previous thread while the next one loads. */
  paintOnly?: boolean;
  /** Suppresses live arrival fades while initial history is still syncing. */
  suppressArrivals?: boolean;
  onOpenTurnDiff: (runId: RunId, filePath?: string) => void;
  onOpenThread: (
    threadId: OrchestrationV2TurnItem["threadId"],
    results?: ReadonlyArray<ScopedThreadRef>,
  ) => void;
  parentThreadLink?: {
    readonly threadId: ThreadId;
    readonly title: string;
  } | null;
  onForkFromRun: (input: {
    readonly sourceThreadId: ThreadId;
    readonly runId: RunId;
  }) => Promise<void>;
  /** Messages pinned in this chat; their pin buttons show filled. */
  pinnedMessageIds?: ReadonlySet<MessageId>;
  /** Pins or unpins an agent message; absent hides the pin buttons. */
  onToggleMessagePin?: (messageId: MessageId, pinned: boolean, text: string) => void;
  onRollbackCheckpoint: (input: {
    readonly checkpointId: string;
    readonly scopeId: string;
  }) => void;
  supportsConversationRollback: boolean;
  onRevertToTurnCount: (targetTurnCount: number, messageId: MessageId) => void;
  onUseArtifactTemplate?: (template: CodexArtifactTemplate) => void;
  onSendAppMessage?: (text: string) => Promise<void>;
  onSendCardReply?: (payload: AgentCardSendPayload) => Promise<void>;
  onChangeAnswer?: (requestId: string) => void;
  onRunShellCommand?: (command: string) => void;
  steerWait?: SteerWait | null;
  onSendSteerNow?: (toolItemIds: ReadonlyArray<TurnItemId>) => Promise<void>;
  /** Set for a chat that started on Auto once its first message is loaded. */
  autoModelNote?: TimelineAutoModelNote | null;
  isRevertingCheckpoint: boolean;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  onFileOpen?: (attachment: ChatFileAttachment) => void;
  onFileDownload?: (attachment: ChatFileAttachment) => void;
  activeThreadEnvironmentId: EnvironmentId;
  markdownCwd: string | undefined;
  resolvedTheme: "light" | "dark";
  timestampFormat: TimestampFormat;
  workspaceRoot: string | undefined;
  skills?: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  providerStatuses: ReadonlyArray<ServerProvider>;
  runs: ReadonlyArray<TimelineMessageRun>;
  anchorMessageId: MessageId | null;
  onAnchorReady: (messageId: MessageId, anchorIndex: number) => void;
  onAnchorSizeChanged: (messageId: MessageId, size: number) => void;
  contentInsetEndAdjustment: number;
  onIsAtEndChange: (isAtEnd: boolean) => void;
  /**
   * Whether the timeline should keep pinning to the live edge as content
   * grows. Off while the user is reading history; LegendList's own
   * maintainScrollAtEnd would otherwise re-pin regardless of ChatView's
   * scroll-mode refs whenever the user drifts near the bottom.
   */
  liveFollowEnabled: boolean;
  /**
   * Whether the real rows extend past the viewport above the composer.
   * Reported after scrolls, row size changes, and viewport resizes.
   */
  onContentOverflowChange?: (overflows: boolean) => void;
  onToolOutputCollapsedAtEnd?: () => void;
  onManualNavigation: () => void;
  findOpen?: boolean;
  cancelPositionRestoreRef?: React.RefObject<(() => void) | null> | undefined;
  hideEmptyPlaceholder?: boolean;
  topFadeEnabled?: boolean;
  /** Height kept clear above the first row, for a banner that lies over the timeline. */
  topRoom?: number;
  /** A bot's home chat: turns fold into one plain-words row and notes from chats read as notes. */
  botChat?: boolean;
  /** A bot's wake notes by the run each started (`botWakeNotesByRun`). */
  botWakeNotes?: BotWakeNotes | undefined;
  historyControls?: MessagesTimelineHistoryControls | undefined;
  findSelectionReaderRef?: React.RefObject<
    (() => ReturnType<typeof readThreadFindSelection>) | null
  >;
  findPositionReaderRef?: React.RefObject<ThreadFindPositionReader | null>;
  findExpanded?: boolean;
  findQuery?: string;
  activeFindMatch?: ThreadFindMatch | null;
  findNavigationId?: number;
}

/** Whether a details block in a row is still opening or closing. */
function detailsAreMoving(list: LegendListRef | null): boolean {
  const viewport: unknown = list?.getScrollableNode();
  return (
    viewport instanceof HTMLElement &&
    [...viewport.querySelectorAll('[data-slot="collapsible-panel"]')].some((panel) =>
      panel.getAnimations().some((animation) => animation.playState === "running"),
    )
  );
}

// ---------------------------------------------------------------------------
// MessagesTimeline — list owner
// ---------------------------------------------------------------------------

export function MessagesTimeline(props: MessagesTimelineProps) {
  const find = useContext(ThreadFindTimelineContext);
  const findOpen = find?.findOpen ?? props.findOpen;
  const { onManualNavigation } = props;
  useEffect(() => {
    if (findOpen) onManualNavigation();
  }, [findOpen, onManualNavigation]);
  return (
    <ConversationTimeline
      {...props}
      {...find}
      liveFollowEnabled={!findOpen && props.liveFollowEnabled}
    />
  );
}

const ConversationTimeline = memo(function ConversationTimeline({
  mascotState = "working",
  citationRequest = null,
  citationHistoryLoading = false,
  onCiteAssistantText,
  onAskAboutAssistantText,
  isWorking,
  isSending = false,
  sendingAttachments = NO_ATTACHMENTS,
  runlessWorkActive = false,
  activeTurnInProgress,
  activeTurnStartedAt = null,
  generationByRunId = EMPTY_GENERATIONS,
  liveProgress,
  worktreeSetup = null,
  footer = null,
  historyStart = null,
  onCancelWorktreeSetup,
  retryableWorkspacePreparationRunIds = EMPTY_RUN_IDS,
  onRetryWorkspacePreparation,
  continueOnModel = null,
  onWorktreeSetupWorkLocally,
  onOpenWorktreeSetupTerminal,
  isPreparingWorktree = false,
  isCompacting = false,
  awaitingUser = false,
  listRef,
  onListMount,
  mediaJump = null,
  onMediaJumpHandled,
  promptNavigationRef,
  timelineEntries,
  findExpanded = false,
  findQuery = "",
  activeFindMatch = null,
  findNavigationId = 0,
  findPositionReaderRef,
  findSelectionReaderRef,
  latestRun,
  runningRunId = null,
  turnDiffSummaries,
  teamBoardThreadRef = null,
  routeThreadKey,
  displayThreadKey,
  paintOnly = false,
  suppressArrivals = false,
  onOpenTurnDiff,
  onOpenThread,
  parentThreadLink = null,
  onForkFromRun,
  pinnedMessageIds = NO_PINNED_MESSAGES,
  onToggleMessagePin,
  onRollbackCheckpoint,
  supportsConversationRollback,
  onRevertToTurnCount,
  onUseArtifactTemplate = NOOP_USE_ARTIFACT_TEMPLATE,
  onSendAppMessage,
  onSendCardReply,
  onChangeAnswer,
  onRunShellCommand,
  steerWait = null,
  onSendSteerNow,
  autoModelNote = null,
  isRevertingCheckpoint,
  onImageExpand,
  onFileOpen = NOOP_OPEN_ATTACHMENT,
  onFileDownload = NOOP_OPEN_ATTACHMENT,
  activeThreadEnvironmentId,
  markdownCwd,
  resolvedTheme,
  timestampFormat,
  workspaceRoot,
  skills = EMPTY_TIMELINE_SKILLS,
  providerStatuses,
  runs: runsProp,
  anchorMessageId,
  onAnchorReady,
  onAnchorSizeChanged,
  contentInsetEndAdjustment,
  onIsAtEndChange,
  onContentOverflowChange,
  liveFollowEnabled,
  onToolOutputCollapsedAtEnd,
  onManualNavigation,
  cancelPositionRestoreRef,
  hideEmptyPlaceholder = false,
  topFadeEnabled = false,
  topRoom = 0,
  botChat = false,
  botWakeNotes = NO_BOT_WAKE_NOTES,
  historyControls,
}: MessagesTimelineProps) {
  const [uiMode] = useUiMode();
  const discord = uiMode === "discord";
  const casualVoiceEnabled = useClientSettings((settings) => settings.casualVoice);
  const casualVoice = casualVoiceActive(casualVoiceEnabled);
  const listIdentityKey = displayThreadKey ?? routeThreadKey;
  const presentationNow = useMemo(() => presentationTime(listIdentityKey), [listIdentityKey]);
  // A chat can stay open past midnight.
  const todayStartMs = useTodayStartMs();
  // LegendList keys its WeakMap size cache by keyExtractor; a per-mount instance lets
  // unmounted timelines and their detached DOM be collected.
  const [keyExtractor] = useState(createTimelineKeyExtractor);
  const rememberedView = useMemo(() => readTimelineViewState(listIdentityKey), [listIdentityKey]);
  const rememberedPosition = rememberedView?.position;
  const rememberedDisclosures = rememberedView?.disclosures;
  const [expandedRunIds, setExpandedRunIds] = useState<ReadonlySet<RunId>>(
    () => rememberedDisclosures?.runs ?? new Set(),
  );
  const [expandedWorkGroupIds, setExpandedWorkGroupIds] = useState<ReadonlySet<string>>(
    () => rememberedDisclosures?.workGroups ?? new Set(),
  );
  const [expandedAttemptIds, setExpandedAttemptIds] = useState<ReadonlySet<RunAttemptId>>(
    () => rememberedDisclosures?.attempts ?? new Set(),
  );
  const [positionedThreadKey, setPositionedThreadKey] = useState<string | null>(() =>
    rememberedPosition?.atEnd === false ? null : listIdentityKey,
  );
  const restoringThreadPosition = positionedThreadKey !== listIdentityKey;
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [previousListIdentity, setPreviousListIdentity] = useState(listIdentityKey);
  const previousLatestRunRef = useRef({ listIdentityKey, latestRun });
  // The list stays mounted across thread switches. Until its first end pins on the
  // new thread are done it draws only what is on screen.
  const [settlingListIdentity, setSettlingListIdentity] = useState<string | null>(listIdentityKey);
  // The rows the list opened with, once its opening scroll to the end is done.
  const [openedRowsKey, setOpenedRowsKey] = useState<string | null>(null);
  const [listReady, setListReady] = useState(false);
  let paintedExpandedRunIds = expandedRunIds;
  let paintedExpandedWorkGroupIds = expandedWorkGroupIds;
  let paintedExpandedAttemptIds = expandedAttemptIds;
  if (previousListIdentity !== listIdentityKey) {
    setPreviousListIdentity(listIdentityKey);
    setPositionedThreadKey(null);
    setSettlingListIdentity(listIdentityKey);
    setOpenedRowsKey(null);
    paintedExpandedRunIds = rememberedDisclosures?.runs ?? new Set();
    paintedExpandedWorkGroupIds = rememberedDisclosures?.workGroups ?? new Set();
    paintedExpandedAttemptIds = rememberedDisclosures?.attempts ?? new Set();
    setExpandedRunIds(paintedExpandedRunIds);
    setExpandedWorkGroupIds(paintedExpandedWorkGroupIds);
    setExpandedAttemptIds(paintedExpandedAttemptIds);
  }
  const citationThreadRef = useMemo(() => parseScopedThreadKey(routeThreadKey), [routeThreadKey]);
  const openPullRequest = useOpenPrLink(citationThreadRef ?? undefined);
  const expandCitedRun = useCallback((runId: RunId) => {
    setExpandedRunIds((current) => (current.has(runId) ? current : new Set([...current, runId])));
  }, []);
  // Nested tool state shares the bounded thread-position cache.
  const workGroupViewState = useMemo<WorkGroupViewState>(
    () => rememberedDisclosures?.workGroupState ?? emptyWorkGroupViewState(listIdentityKey),
    [listIdentityKey, rememberedDisclosures],
  );
  useLayoutEffect(() => {
    if (paintOnly) return;
    rememberTimelineDisclosures(listIdentityKey, {
      runs: paintedExpandedRunIds,
      workGroups: paintedExpandedWorkGroupIds,
      attempts: paintedExpandedAttemptIds,
      workGroupState: workGroupViewState,
    });
  }, [
    listIdentityKey,
    paintOnly,
    paintedExpandedRunIds,
    paintedExpandedWorkGroupIds,
    paintedExpandedAttemptIds,
    workGroupViewState,
  ]);
  const [disclosureSettling, setDisclosureSettling] = useState<"opening" | "closing" | null>(null);
  const disclosureAnchorKeyRef = useRef<string | null>(null);
  const disclosureSettleFrameRef = useRef<number | null>(null);
  const disclosureSettleSecondFrameRef = useRef<number | null>(null);
  const normalizedFindQuery = findQuery.trim();
  const findActive = findExpanded;

  useEffect(() => {
    return () => {
      if (disclosureSettleFrameRef.current !== null) {
        cancelAnimationFrame(disclosureSettleFrameRef.current);
      }
      if (disclosureSettleSecondFrameRef.current !== null) {
        cancelAnimationFrame(disclosureSettleSecondFrameRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (settlingListIdentity === null || !listReady) return;
    // Two frames covers the fresh-data layout pass and the initial end pin.
    let second: number | null = null;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        setSettlingListIdentity((current) => (current === settlingListIdentity ? null : current));
      });
    });
    return () => {
      cancelAnimationFrame(first);
      if (second !== null) cancelAnimationFrame(second);
    };
  }, [listReady, settlingListIdentity]);

  // A kept chat keeps its list, and what it missed lands a moment after it is shown again. Its
  // effects start anew on each reveal, so every showing goes straight to the end at first.
  const [caughtUpListIdentity, setCaughtUpListIdentity] = useState<string | null>(null);
  useEffect(() => {
    if (!listReady) return;
    const timer = window.setTimeout(
      () => setCaughtUpListIdentity(listIdentityKey),
      TIMELINE_CATCH_UP_MS,
    );
    return () => {
      window.clearTimeout(timer);
      setCaughtUpListIdentity(null);
    };
  }, [listIdentityKey, listReady]);

  // The toggled row holds its place while rows re-measure, even at the end:
  // jumping to the new end would scroll the clicked row out of view.
  const disclosureCollapsedRef = useRef(false);
  const closingRowRef = useRef<{
    until: number;
    control?: { element: Element; top: number };
  } | null>(null);
  // The list holds the first row it last saw whole on screen. Closing a tall row from the button
  // at its end can leave it none, or one from before the last scroll, and the row slips out of view.
  // Returns true while the list has yet to measure the closed row and may still move the view.
  const holdClosingControl = useCallback(() => {
    const closing = closingRowRef.current;
    if (!closing) return false;
    const list = listRef.current;
    const viewport: unknown = list?.getScrollableNode();
    if (!list || !(viewport instanceof HTMLElement)) return false;
    const state = list.getState();
    const rowKey = disclosureAnchorKeyRef.current;
    const index = rowKey === null ? undefined : state.indexByKey?.(rowKey);
    const row = index === undefined ? undefined : state.elementAtIndex(index);
    if (
      index !== undefined &&
      row &&
      performance.now() < closing.until &&
      Math.abs(state.sizeAtIndex(index) - row.getBoundingClientRect().height) > 1
    ) {
      return true;
    }
    closingRowRef.current = null;
    const held = closing.control;
    if (!held?.element.isConnected || performance.now() > closing.until) return false;
    // Where the list is already moving to, which the page may show a frame later.
    const target = Math.min(
      state.scroll ?? viewport.scrollTop,
      viewport.scrollHeight - viewport.clientHeight,
    );
    const top = held.element.getBoundingClientRect().top + viewport.scrollTop - target;
    if (Math.abs(top - held.top) > 1) {
      void list.scrollToOffset({ offset: Math.max(0, target + top - held.top), animated: false });
    }
    return false;
  }, [listRef]);

  // Settles two frames after the last toggle, or after the last row resize
  // while a toggle is settling, since tool output can render a few frames late.
  const scheduleDisclosureSettle = useCallback(() => {
    if (disclosureSettleFrameRef.current !== null) {
      cancelAnimationFrame(disclosureSettleFrameRef.current);
    }
    if (disclosureSettleSecondFrameRef.current !== null) {
      cancelAnimationFrame(disclosureSettleSecondFrameRef.current);
    }
    const settleSoon = () => {
      disclosureSettleFrameRef.current = requestAnimationFrame(() => {
        holdClosingControl();
        disclosureSettleSecondFrameRef.current = requestAnimationFrame(() => {
          if (holdClosingControl() || detailsAreMoving(listRef.current)) {
            settleSoon();
            return;
          }
          disclosureAnchorKeyRef.current = null;
          setDisclosureSettling(null);
          disclosureSettleFrameRef.current = null;
          disclosureSettleSecondFrameRef.current = null;
          // Wait for row measurement and the disclosure click's blur check.
          // Closing output can reveal the end without a scroll event.
          if (
            disclosureCollapsedRef.current &&
            resolveTimelineIsAtEnd(listRef.current?.getState()) === true
          ) {
            onToolOutputCollapsedAtEnd?.();
          }
          // Opening a row taller than the screen is reading it, not following the end.
          const state = listRef.current?.getState();
          if (
            !disclosureCollapsedRef.current &&
            state &&
            state.contentLength - state.scroll - state.scrollLength > state.scrollLength
          ) {
            onManualNavigation();
          }
        });
      });
    };
    settleSoon();
  }, [holdClosingControl, listRef, onManualNavigation, onToolOutputCollapsedAtEnd]);

  const suspendEndScrollMaintenanceForDisclosure = useCallback(
    (anchorKey: string, collapsed = false, control?: Element) => {
      const viewport: unknown = listRef.current?.getScrollableNode();
      // Even without a control to hold, the end check needs the folded row's
      // new size. The list can still have its old height after two frames.
      // Capture can supply the control before the row's own click handler.
      if (!collapsed) {
        closingRowRef.current = null;
      } else if (!closingRowRef.current || anchorKey !== disclosureAnchorKeyRef.current) {
        closingRowRef.current = { until: performance.now() + 200 };
      }
      // A control in a tool group's own list moves with that list.
      if (
        control &&
        closingRowRef.current &&
        viewport instanceof HTMLElement &&
        isTimelineScrollTarget(control, viewport, -1)
      ) {
        const { top } = control.getBoundingClientRect();
        // A screen reader can press one that is out of view.
        if (top >= 0 && top < viewport.getBoundingClientRect().bottom) {
          closingRowRef.current.control = { element: control, top };
        }
      }
      disclosureAnchorKeyRef.current = anchorKey;
      disclosureCollapsedRef.current = collapsed;
      setDisclosureSettling(collapsed ? "closing" : "opening");
      scheduleDisclosureSettle();
    },
    [listRef, scheduleDisclosureSettle],
  );

  const shouldRestoreVisibleContentPosition = useCallback((row: MessagesTimelineRow) => {
    const disclosureAnchorKey = disclosureAnchorKeyRef.current;
    return disclosureAnchorKey === null || row.id === disclosureAnchorKey;
  }, []);

  const onToggleTurnFold = useCallback(
    (runId: RunId, collapsed: boolean) => {
      suspendEndScrollMaintenanceForDisclosure(`turn-fold:${runId}`, collapsed);
      setExpandedRunIds((existing) => {
        const next = new Set(existing);
        if (next.has(runId)) {
          next.delete(runId);
        } else {
          next.add(runId);
        }
        return next;
      });
    },
    [suspendEndScrollMaintenanceForDisclosure],
  );
  const onToggleWorkGroup = useCallback(
    (groupId: string, anchorKey: string) => {
      suspendEndScrollMaintenanceForDisclosure(anchorKey, expandedWorkGroupIds.has(groupId));
      setExpandedWorkGroupIds((existing) => {
        const next = new Set(existing);
        if (next.has(groupId)) {
          next.delete(groupId);
        } else {
          next.add(groupId);
        }
        return next;
      });
    },
    [expandedWorkGroupIds, suspendEndScrollMaintenanceForDisclosure],
  );
  const onToggleAttemptFold = useCallback(
    (attemptId: RunAttemptId, collapsed: boolean) => {
      suspendEndScrollMaintenanceForDisclosure(`attempt-fold:${attemptId}`, collapsed);
      setExpandedAttemptIds((existing) => {
        const next = new Set(existing);
        if (next.has(attemptId)) {
          next.delete(attemptId);
        } else {
          next.add(attemptId);
        }
        return next;
      });
    },
    [suspendEndScrollMaintenanceForDisclosure],
  );

  // An in-session interrupt leaves its turn expanded so the user keeps their
  // place; the next turn (or a reload, since this is local state) folds it.
  // A turn opened by hand stays open: a wake or a schedule can start the next
  // one while its steps are being read.
  const openedByInterruptRef = useRef<RunId | null>(null);
  useEffect(() => {
    const last = previousLatestRunRef.current;
    previousLatestRunRef.current = { listIdentityKey, latestRun };
    if (last.listIdentityKey !== listIdentityKey) {
      openedByInterruptRef.current = null;
      return;
    }
    const previous = last.latestRun;
    if (!latestRun || previous?.runId === undefined) {
      return;
    }
    if (latestRun.runId === previous.runId) {
      if (
        previous.status === "running" &&
        latestRun.status === "interrupted" &&
        !expandedRunIds.has(latestRun.runId)
      ) {
        openedByInterruptRef.current = latestRun.runId;
        setExpandedRunIds((existing) => new Set(existing).add(latestRun.runId));
      }
      return;
    }
    const openedByInterrupt = openedByInterruptRef.current;
    openedByInterruptRef.current = null;
    if (openedByInterrupt !== previous.runId) return;
    setExpandedRunIds((existing) => {
      if (!existing.has(previous.runId)) {
        return existing;
      }
      const next = new Set(existing);
      next.delete(previous.runId);
      return next;
    });
  }, [expandedRunIds, listIdentityKey, latestRun]);

  const runs = useStableHandoffRuns(runsProp);

  const [workingMascotSlot, setWorkingMascotSlot] = useState<{
    readonly threadKey: string;
    readonly nextRowId: string | null;
    readonly index: number;
  } | null>(null);
  // The "Done" / "Stopped" row closes over 200 ms before it is removed, so the reply
  // below it slides up instead of jumping. Derived during render: an effect would let
  // the row unmount for a frame first.
  const mascotReaction = mascotState === "done" || mascotState === "failed" ? mascotState : null;
  const [lastMascotReaction, setLastMascotReaction] = useState(mascotReaction);
  const [leavingMascotReaction, setLeavingMascotReaction] = useState<"done" | "failed" | null>(
    null,
  );
  if (lastMascotReaction !== mascotReaction) {
    setLastMascotReaction(mascotReaction);
    setLeavingMascotReaction(mascotReaction === null ? lastMascotReaction : null);
  }
  useEffect(() => {
    if (leavingMascotReaction === null) return;
    const timer = window.setTimeout(() => setLeavingMascotReaction(null), 220);
    return () => window.clearTimeout(timer);
  }, [leavingMascotReaction]);
  const rowProjection = useMemo(
    () =>
      projectThreadTimelineRows(
        listIdentityKey,
        {
          timelineEntries,
          latestRun,
          runs,
          runningRunId,
          expandedRunIds: paintedExpandedRunIds,
          expandedAttemptIds: paintedExpandedAttemptIds,
          expandedWorkGroupIds,
          isWorking,
          runlessWorkActive,
          activeTurnStartedAt,
          turnDiffSummaries,
          supportsConversationRollback,
          worktreeSetup,
          botChat,
          historyWindows: historyControls?.windows,
        },
        workspaceRoot,
      ),
    [
      listIdentityKey,
      workspaceRoot,
      timelineEntries,
      latestRun,
      runs,
      runningRunId,
      paintedExpandedRunIds,
      paintedExpandedAttemptIds,
      expandedWorkGroupIds,
      isWorking,
      runlessWorkActive,
      activeTurnStartedAt,
      turnDiffSummaries,
      supportsConversationRollback,
      worktreeSetup,
      botChat,
      historyControls?.windows,
    ],
  );
  const findTarget = useMemo(
    () =>
      activeFindMatch ? timelineFindTarget(rowProjection, activeFindMatch.entryId) : undefined,
    [rowProjection, activeFindMatch],
  );
  // Expand during render so navigation sees the revealed row on the first commit.
  if (findActive && findTarget?.runId && !paintedExpandedRunIds.has(findTarget.runId)) {
    const runId = findTarget.runId;
    setExpandedRunIds((current) => new Set(current).add(runId));
  }
  if (findTarget?.attemptId && !paintedExpandedAttemptIds.has(findTarget.attemptId)) {
    const attemptId = findTarget.attemptId;
    setExpandedAttemptIds((current) => new Set(current).add(attemptId));
  }

  const projectedRows = rowProjection.rows;
  const workingIndex = useMemo(
    () => projectedRows.findIndex((row) => row.kind === "working"),
    [projectedRows],
  );
  const nextRowAfterWorkingId =
    workingIndex >= 0 ? (projectedRows[workingIndex + 1]?.id ?? null) : null;
  if (
    workingIndex >= 0 &&
    (workingMascotSlot?.threadKey !== listIdentityKey ||
      workingMascotSlot.index !== workingIndex ||
      workingMascotSlot.nextRowId !== nextRowAfterWorkingId)
  ) {
    setWorkingMascotSlot({
      threadKey: listIdentityKey,
      nextRowId: nextRowAfterWorkingId,
      index: workingIndex,
    });
  }
  const rawRows = useMemo(() => {
    // A steer can sit below the working header. Keep the live tail visible
    // there even while the provider hasn't emitted its next item.
    if (
      !isWorking &&
      workingIndex < 0 &&
      (mascotReaction !== null || leavingMascotReaction !== null) &&
      workingMascotSlot?.threadKey === listIdentityKey
    ) {
      const anchorIndex = projectedRows.findIndex((row) => row.id === workingMascotSlot.nextRowId);
      const index =
        anchorIndex >= 0 ? anchorIndex : Math.min(workingMascotSlot.index, projectedRows.length);
      return projectedRows.toSpliced(index, 0, {
        kind: "working",
        id: "working-indicator-row",
        createdAt: null,
        ...(mascotReaction === null && leavingMascotReaction !== null
          ? { leaving: leavingMascotReaction }
          : {}),
      });
    }
    return projectedRows;
  }, [
    isWorking,
    leavingMascotReaction,
    listIdentityKey,
    mascotReaction,
    projectedRows,
    workingIndex,
    workingMascotSlot,
  ]);
  const providerByRunId = useMemo(
    () => new Map(runs.map((run) => [run.id, run.providerInstanceId])),
    [runs],
  );
  const visitWatermark = useContext(ThreadVisitContext);
  const earlierControls = useMemo(() => {
    if (!historyControls?.windows) return historyControls;
    const cursor = historyControls.windows[0]?.cursor;
    return cursor
      ? {
          ...historyControls,
          historyCursor: cursor,
          onLoadEarlier: () => historyControls.onLoadEarlier(undefined, cursor),
        }
      : undefined;
  }, [historyControls]);
  const hasMoreHistory = earlierControls?.hasMoreHistory ?? false;
  const decoratedRows = useMemo(
    () =>
      decorateMessagesTimelineRows(
        rawRows,
        {
          now: new Date(Math.max(presentationNow.getTime(), todayStartMs)),
          lastVisitedAt: visitWatermark?.lastVisitedAt ?? null,
          openedAt: visitWatermark?.openedAt ?? presentationNow.toISOString(),
          discord,
          casualVoice,
          hasMoreHistory,
          historyWindows: historyControls?.windows,
          timelineEntries,
          runs,
          preserveWorkingRow:
            worktreeSetup?.phase === "running" && worktreeSetupAgentStarted(worktreeSetup),
          providerByRunId,
        },
        rowProjection,
      ),
    [
      rowProjection,
      rawRows,
      presentationNow,
      todayStartMs,
      visitWatermark,
      discord,
      casualVoice,
      hasMoreHistory,
      historyControls?.windows,
      runs,
      providerByRunId,
      worktreeSetup,
      timelineEntries,
    ],
  );
  const rows = useStableRows(decoratedRows, listIdentityKey);
  const gaps = useMemo(
    () => historyGaps(rows, historyControls?.windows),
    [rows, historyControls?.windows],
  );
  const paneHidden = useKeptChatPaneHidden();
  const withArrivals = (content: ReactNode) => (
    <TimelineArrivals
      scopeKey={paintOnly || suppressArrivals || paneHidden ? null : listIdentityKey}
      rows={rows}
    >
      {content}
    </TimelineArrivals>
  );
  const completedMediaJump = useRef<string | null>(null);
  const [handledMediaJumpKey, setHandledMediaJumpKey] = useState<string | null>(null);
  const [searchJumpHighlight, setSearchJumpHighlight] = useState<{
    readonly rowId: string;
    readonly listKey: string;
  } | null>(null);
  useEffect(() => {
    if (!searchJumpHighlight) return;
    const timer = window.setTimeout(() => setSearchJumpHighlight(null), 2200);
    return () => window.clearTimeout(timer);
  }, [searchJumpHighlight]);
  const [settlingGapJump, setSettlingGapJump] = useState(false);
  const cancelJumpSettle = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelJumpSettle.current?.(), []);
  const scrollToTimelineRow = useCallback(
    (
      list: LegendListRef,
      target: {
        readonly rowIndex: number;
        readonly rowKey: string;
        readonly animated: boolean;
      },
    ) => {
      const viewOffset = CHAT_TIMELINE_ANCHOR_OFFSET;
      cancelJumpSettle.current?.();
      const inWindows = gaps.length > 0;
      if (inWindows) setSettlingGapJump(true);
      let cancelled = false;
      let frame: number | null = null;
      const viewport = list.getScrollableNode();
      const cancel = () => {
        cancelled = true;
        if (inWindows) setSettlingGapJump(false);
        if (frame !== null) cancelAnimationFrame(frame);
        viewport?.removeEventListener("wheel", cancel);
        viewport?.removeEventListener("touchmove", cancel);
        viewport?.removeEventListener("pointerdown", cancel);
        if (cancelJumpSettle.current === cancel) cancelJumpSettle.current = null;
      };
      cancelJumpSettle.current = cancel;
      viewport?.addEventListener("wheel", cancel, { passive: true });
      viewport?.addEventListener("touchmove", cancel, { passive: true });
      viewport?.addEventListener("pointerdown", cancel, { passive: true });
      void Promise.resolve(
        list.scrollToIndex({
          index: target.rowIndex,
          animated: target.animated && !isLongTimelineJump(list.getState(), target.rowIndex, gaps),
          viewOffset,
        }),
      ).then(() => {
        // A far row is first reached on estimated heights and can land well off
        // target; aim again until it is measured and holds still, as position
        // restore does. The user's own scrolling ends this.
        let frames = 0;
        let stableFrames = 0;
        let reaims = 0;
        const reconcile = () => {
          if (cancelled) return;
          frames = frames + 1;
          if (frames > 120) return cancel();
          const state = list.getState();
          const index = state.indexByKey(target.rowKey) ?? target.rowIndex;
          const element = state.elementAtIndex(index);
          const scroller = list.getScrollableNode();
          if (!scroller) {
            frame = requestAnimationFrame(reconcile);
            return;
          }
          if (!element) {
            // Unmounted target means estimated heights landed outside overscan;
            // re-aim using the newly measured heights until the row mounts.
            if (reaims < 12) {
              reaims = reaims + 1;
              void Promise.resolve(list.scrollToIndex({ index, animated: false, viewOffset })).then(
                () => {
                  if (!cancelled) frame = requestAnimationFrame(reconcile);
                },
              );
              return;
            }
            frame = requestAnimationFrame(reconcile);
            return;
          }
          const offset = Math.max(
            0,
            Math.min(
              scroller.scrollTop +
                element.getBoundingClientRect().top -
                scroller.getBoundingClientRect().top -
                viewOffset,
              scroller.scrollHeight - scroller.clientHeight,
            ),
          );
          if (Math.abs(scroller.scrollTop - offset) > 1) {
            stableFrames = 0;
            void Promise.resolve(list.scrollToOffset({ offset, animated: false })).then(() => {
              if (!cancelled) frame = requestAnimationFrame(reconcile);
            });
            return;
          }
          stableFrames = stableFrames + 1;
          if (stableFrames >= 2) cancel();
          else frame = requestAnimationFrame(reconcile);
        };
        if (!cancelled) frame = requestAnimationFrame(reconcile);
      });
    },
    [gaps],
  );
  const scrollToMinimapItem = useCallback(
    (item: TimelineMinimapItem) => {
      const list = listRef.current;
      if (!list) return;
      scrollToTimelineRow(list, {
        rowIndex: item.rowIndex,
        rowKey: item.id,
        animated: false,
      });
    },
    [listRef, scrollToTimelineRow],
  );
  const pendingMediaJumpKey = mediaJump ? `${listIdentityKey}:${mediaJump.sequence}` : null;
  const mediaJumpTarget = useMemo(() => {
    if (!mediaJump || pendingMediaJumpKey === handledMediaJumpKey) return null;
    return timelineJumpStep({
      entries: timelineEntries,
      rows,
      item: mediaJump.item,
      foldRunIds: () =>
        timelineTurnFoldRunIdsByEntryId({
          timelineEntries,
          latestRun,
          runs,
          runningRunId,
          isWorking,
          runlessWorkActive,
          botChat,
        }),
    });
  }, [
    handledMediaJumpKey,
    mediaJump,
    pendingMediaJumpKey,
    rows,
    timelineEntries,
    latestRun,
    runs,
    runningRunId,
    isWorking,
    runlessWorkActive,
    botChat,
  ]);
  if (mediaJumpTarget?.kind === "expand-run" && !expandedRunIds.has(mediaJumpTarget.runId)) {
    setExpandedRunIds((current) => new Set(current).add(mediaJumpTarget.runId));
  } else if (
    mediaJumpTarget?.kind === "expand-attempt" &&
    !expandedAttemptIds.has(mediaJumpTarget.attemptId)
  ) {
    setExpandedAttemptIds((current) => new Set(current).add(mediaJumpTarget.attemptId));
  } else if (
    mediaJumpTarget?.kind === "expand-work" &&
    !expandedWorkGroupIds.has(mediaJumpTarget.groupId)
  ) {
    setExpandedWorkGroupIds((current) => new Set(current).add(mediaJumpTarget.groupId));
  }
  useEffect(() => {
    if (
      // Before the first layout the list can clamp a history jump to the top
      // and never finish the animated scroll. Keep the request until onLoad.
      !listReady ||
      !mediaJump ||
      pendingMediaJumpKey === null ||
      completedMediaJump.current === pendingMediaJumpKey ||
      mediaJumpTarget?.kind !== "scroll"
    ) {
      return;
    }
    const list = listRef.current;
    if (!list) return;
    completedMediaJump.current = pendingMediaJumpKey;
    const { rowIndex, rowId: rowKey } = mediaJumpTarget;
    const shouldHighlight = mediaJump.highlight;
    queueMicrotask(() => {
      setHandledMediaJumpKey(pendingMediaJumpKey);
      if (shouldHighlight) {
        setSearchJumpHighlight({
          rowId: rowKey,
          listKey: listIdentityKey,
        });
      }
    });
    onManualNavigation();
    scrollToTimelineRow(list, {
      rowIndex,
      rowKey,
      animated: true,
    });
    onMediaJumpHandled?.(mediaJump.sequence);
  }, [
    listReady,
    mediaJump,
    mediaJumpTarget,
    pendingMediaJumpKey,
    listRef,
    onManualNavigation,
    scrollToTimelineRow,
    listIdentityKey,
    onMediaJumpHandled,
  ]);
  // Run status/timestamps churn on every stream event; the shared row context
  // must not change with them or every timeline row re-renders per event.
  const minimapItems = useMemo(() => deriveTimelineMinimapItems(rows), [rows]);
  const {
    announcement: promptJumpAnnouncement,
    select: selectPrompt,
    selectedIndex: selectedPromptIndex,
  } = useTimelinePromptNavigation({
    navigationRef: promptNavigationRef,
    listRef,
    items: minimapItems,
    threadKey: listIdentityKey,
    pageKey: timelineEntries[0]?.id ?? "empty",
    onManualNavigation,
    scrollToRow: scrollToMinimapItem,
    historyControls: earlierControls,
  });
  const restoreRowIndex =
    restoringThreadPosition && rememberedPosition?.atEnd === false
      ? rows.findIndex((row) => row.id === rememberedPosition.rowId)
      : -1;
  // Let the list measure around the saved row on its first render. A second
  // scrollToIndex would replace that initial layout with an estimated offset.
  const [openingPosition] = useState(() =>
    restoreRowIndex >= 0 && rememberedPosition?.atEnd === false && citationRequest === null
      ? {
          key: listIdentityKey,
          target: {
            index: restoreRowIndex,
            viewPosition: 0,
            viewOffset: -rememberedPosition.offsetWithinRow,
          },
        }
      : null,
  );
  const initialScrollIndex =
    restoringThreadPosition && openingPosition?.key === listIdentityKey
      ? openingPosition.target
      : undefined;
  const restoringAlwaysRender = useMemo(
    () =>
      restoringThreadPosition && restoreRowIndex >= 0 ? { indices: [restoreRowIndex] } : undefined,
    [restoreRowIndex, restoringThreadPosition],
  );
  if (restoringThreadPosition && rows.length > 0 && citationRequest !== null) {
    setPositionedThreadKey(listIdentityKey);
  }
  useLayoutEffect(() => {
    if (!restoringThreadPosition || rows.length === 0 || citationRequest !== null) return;
    const list = listRef.current;
    if (!list) return;
    let cancelled = false;
    let settleFrame: number | null = null;
    const viewport: HTMLElement | null = list.getScrollableNode();
    const cancelRestoration = () => {
      if (cancelled) return;
      cancelled = true;
      if (settleFrame !== null) cancelAnimationFrame(settleFrame);
      // Supersede any pending estimated-index scroll before the browser applies the gesture.
      if (viewport) void list.scrollToOffset({ offset: viewport.scrollTop, animated: false });
      setPositionedThreadKey(listIdentityKey);
    };
    const cancelForNavigation = () => {
      cancelRestoration();
      onManualNavigation();
    };
    const onScrollKey = (event: globalThis.KeyboardEvent) => {
      if (
        ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key) &&
        !(
          event.target instanceof Element &&
          event.target.closest("input, textarea, [contenteditable=true]")
        )
      )
        cancelForNavigation();
    };
    viewport?.addEventListener("wheel", cancelForNavigation, { passive: true });
    viewport?.addEventListener("touchmove", cancelForNavigation, { passive: true });
    viewport?.addEventListener("pointerdown", cancelForNavigation, { passive: true });
    viewport?.ownerDocument.addEventListener("keydown", onScrollKey);
    const position = rememberedPosition;
    const index = restoreRowIndex;
    if (position?.atEnd === false) onManualNavigation();
    if (cancelPositionRestoreRef) cancelPositionRestoreRef.current = cancelRestoration;
    let scrolling;
    if (position?.atEnd !== false) {
      scrolling = list.scrollToEnd({ animated: false });
    } else if (index < 0) {
      scrolling = list.scrollToOffset({ offset: position.scrollOffset, animated: false });
    } else if (initialScrollIndex?.index !== index) {
      scrolling = list.scrollToIndex({
        index,
        animated: false,
        viewPosition: 0,
        viewOffset: -position.offsetWithinRow,
      });
    }
    void Promise.resolve(scrolling).then(() => {
      if (cancelled) return;
      if (position?.atEnd !== false || index < 0) {
        setPositionedThreadKey(listIdentityKey);
        return;
      }
      // Index scrolling starts from estimates. Keep the saved row mounted
      // until its measured position and the DOM agree for two layout frames.
      let stableFrames = 0;
      let waitedFrames = 0;
      const reconcile = () => {
        if (cancelled) return;
        const state = list.getState();
        const rowIndex = state.indexByKey(position.rowId);
        const row = rowIndex === undefined ? undefined : state.elementAtIndex(rowIndex);
        const element = list.getScrollableNode();
        if (!row || !element) {
          // A list without a height yet, as in a pane that is still opening, mounts no rows.
          waitedFrames = waitedFrames + 1;
          if (waitedFrames > 120) setPositionedThreadKey(listIdentityKey);
          else settleFrame = requestAnimationFrame(reconcile);
          return;
        }
        const offset = Math.max(
          0,
          Math.min(
            element.scrollTop +
              row.getBoundingClientRect().top -
              element.getBoundingClientRect().top +
              position.offsetWithinRow,
            element.scrollHeight - element.clientHeight,
          ),
        );
        if (Math.abs(element.scrollTop - offset) > 1) {
          stableFrames = 0;
          void list.scrollToOffset({ offset, animated: false }).then(() => {
            if (!cancelled) settleFrame = requestAnimationFrame(reconcile);
          });
          return;
        }
        stableFrames = stableFrames + 1;
        if (stableFrames >= 2) {
          setPositionedThreadKey(listIdentityKey);
        } else {
          settleFrame = requestAnimationFrame(reconcile);
        }
      };
      settleFrame = requestAnimationFrame(reconcile);
    });
    return () => {
      cancelled = true;
      if (cancelPositionRestoreRef?.current === cancelRestoration) {
        cancelPositionRestoreRef.current = null;
      }
      if (settleFrame !== null) cancelAnimationFrame(settleFrame);
      viewport?.removeEventListener("wheel", cancelForNavigation);
      viewport?.removeEventListener("touchmove", cancelForNavigation);
      viewport?.removeEventListener("pointerdown", cancelForNavigation);
      viewport?.ownerDocument.removeEventListener("keydown", onScrollKey);
    };
  }, [
    citationRequest,
    cancelPositionRestoreRef,
    initialScrollIndex,
    listIdentityKey,
    listRef,
    onManualNavigation,
    rememberedPosition,
    restoreRowIndex,
    restoringThreadPosition,
    rows,
  ]);

  const [timelineViewportElement, setTimelineViewportElement] = useState<HTMLDivElement | null>(
    null,
  );
  // Re-measure the minimap gutter when the chat column changes width without a viewport resize.
  const chatWidth = useClientSettings((settings) => settings.chatWidth);
  const {
    target: readyCitationRequest,
    positioning: citationPositioning,
    onListLoad: onCitationListLoad,
    alwaysRender: citationAlwaysRender,
  } = useAssistantCitationTarget({
    request: citationRequest,
    entries: timelineEntries,
    rows,
    listRef,
    viewport: timelineViewportElement,
    historyLoading: citationHistoryLoading,
    history: historyControls,
    onExpandTurn: expandCitedRun,
    onManualNavigation,
  });
  const rowsKey = rows.length === 0 ? null : `${rows.length}:${rows.at(-1)?.id}`;
  // An emptied list opens at its end again.
  if (rowsKey === null && openedRowsKey !== null) setOpenedRowsKey(null);
  // Ends a chat switch timing: first when the list has laid out its rows, then
  // again on each reveal of a kept view, whose layout effects mount anew.
  const shownBeforeRef = useRef(false);
  useLayoutEffect(() => {
    if (!listReady || paintOnly) return;
    reportChatShown(listIdentityKey, shownBeforeRef.current);
    shownBeforeRef.current = true;
  }, [listReady, listIdentityKey, paintOnly]);
  const [minimapHasPersistentGutter, setMinimapHasPersistentGutter] = useState(false);
  const [fullscreenAppRowId, setFullscreenAppRowId] = useState<string | null>(null);
  // Only the row that holds the pin can release it.
  const onAppFullscreenChange = useCallback((rowId: string, fullscreen: boolean) => {
    setFullscreenAppRowId((current) => (fullscreen ? rowId : current === rowId ? null : current));
  }, []);
  const selectedRowIds = useSelectedTimelineRowIds(timelineViewportElement);
  const selectedSpanRowIds = useMemo(
    () => timelineSelectionSpanRowIds(rows, selectedRowIds),
    [rows, selectedRowIds],
  );
  // Every pin holds at once, so navigating to a citation or restoring a
  // position never drops a full-screen app's row or a text selection. Those
  // are pinned by key, which stays right as earlier rows load in.
  const alwaysRender = useMemo(() => {
    const indices = restoringAlwaysRender?.indices ?? [];
    const keys = [
      ...(citationAlwaysRender?.keys ?? []),
      ...(fullscreenAppRowId === null ? [] : [fullscreenAppRowId]),
      ...selectedSpanRowIds,
    ];
    if (indices.length === 0 && keys.length === 0) return undefined;
    return {
      ...(indices.length === 0 ? {} : { indices }),
      ...(keys.length === 0 ? {} : { keys }),
    };
  }, [citationAlwaysRender, restoringAlwaysRender, fullscreenAppRowId, selectedSpanRowIds]);
  const [minimapHitStripWidth, setMinimapHitStripWidth] = useState(0);
  const [minimapCurrentIndex, setMinimapCurrentIndex] = useState<number | null>(null);
  const [minimapHasPrevious, setMinimapHasPrevious] = useState(false);
  // Only the yes or no: the height itself changes with every line an answer grows by.
  const [spansScreens, setSpansScreens] = useState(false);
  const handleAnchorReady = useCallback(
    (info: { anchorIndex: number | undefined }) => {
      if (anchorMessageId !== null && info.anchorIndex !== undefined) {
        onAnchorReady(anchorMessageId, info.anchorIndex);
      }
    },
    [anchorMessageId, onAnchorReady],
  );
  const handleAnchorSizeChanged = useCallback(
    (size: number) => {
      if (anchorMessageId !== null) {
        onAnchorSizeChanged(anchorMessageId, size);
      }
    },
    [anchorMessageId, onAnchorSizeChanged],
  );
  const anchoredEndSpace = useMemo(() => {
    const config = resolveChatListAnchoredEndSpace(
      rows,
      // The first loaded message is not the chat's first while an earlier page waits.
      hasMoreHistory ? null : anchorMessageId,
      (row) => (row.kind === "message" && row.message.role === "user" ? row.message.id : null),
      { anchorOffset: CHAT_TIMELINE_ANCHOR_OFFSET },
    );
    return config
      ? { ...config, onReady: handleAnchorReady, onSizeChanged: handleAnchorSizeChanged }
      : undefined;
  }, [anchorMessageId, handleAnchorReady, handleAnchorSizeChanged, hasMoreHistory, rows]);
  const maintainVisibleContentPosition = useMemo(
    () => ({
      data: true,
      // The list keeps the first row that is wholly in view still. With the top of an opened row
      // above the view that is the row below it, so what was just opened would push the chat up.
      size: disclosureSettling !== "opening",
      shouldRestorePosition: shouldRestoreVisibleContentPosition,
    }),
    [disclosureSettling, shouldRestoreVisibleContentPosition],
  );
  const trailingGap = gaps.find((gap) => gap.rowId === null);
  const trailingControls = trailingGap ? historyControls : undefined;
  const timelineListFooter = useMemo(
    () => (
      <TimelineListFooter composerInset={anchoredEndSpace ? 0 : contentInsetEndAdjustment}>
        {trailingGap && trailingControls ? (
          <TimelineHistoryControl {...trailingControls} gap={trailingGap} />
        ) : null}
        {footer}
      </TimelineListFooter>
    ),
    [anchoredEndSpace, contentInsetEndAdjustment, footer, trailingGap, trailingControls],
  );

  const keepsEnd = !(
    citationPositioning ||
    (restoringThreadPosition && rememberedPosition?.atEnd === false) ||
    anchoredEndSpace ||
    !liveFollowEnabled ||
    fullscreenAppRowId !== null ||
    disclosureSettling !== null
  );
  const initialScrollAtEnd =
    !findActive &&
    citationRequest === null &&
    rememberedPosition?.atEnd !== false &&
    (openedRowsKey === null || openedRowsKey === rowsKey);
  const opensAtEnd = initialScrollAtEnd && keepsEnd && !mediaJump && !paintOnly;
  const drawingFirstScreen = opensAtEnd && settlingListIdentity !== null;
  const handleListLoad = useCallback(() => {
    onCitationListLoad();
    if (opensAtEnd) {
      const list = listRef.current;
      const state = list?.getState();
      // A late row measurement can shorten the estimate after the browser already
      // clamped the opening scroll. Only an offset beyond the measured end is stale.
      if (state && state.scroll > Math.max(0, state.contentLength - state.scrollLength) + 1) {
        void list?.scrollToEnd({ animated: false });
      }
    }
    setListReady(true);
    setOpenedRowsKey(rowsKey);
  }, [listRef, onCitationListLoad, opensAtEnd, rowsKey]);
  useKeepEndThroughWidthChange({
    viewport: timelineViewportElement,
    listRef,
    // While the agent works the list follows across any distance.
    following: keepsEnd && !isWorking,
  });
  useKeepEndWhenWorkEnds({ listRef, following: keepsEnd, working: isWorking });
  const restoringReadingLine = useKeepLineThroughFontChange({
    listRef,
    following: liveFollowEnabled,
    fontSize: useClientSettings((settings) => settings.fontSizeInterface),
  });

  const measureContentOverflow = useCallback(
    () =>
      timelineContentOverflowsViewport(listRef.current?.getState?.(), {
        composerInset: contentInsetEndAdjustment,
        anchorOffset: CHAT_TIMELINE_ANCHOR_OFFSET,
      }),
    [contentInsetEndAdjustment, listRef],
  );
  // LegendList lays rows out from layout effects, so a read on the next frame
  // sees the settled positions. One frame is shared across bursts of size
  // changes.
  const contentOverflowFrameRef = useRef<number | null>(null);
  const cancelContentOverflowFrame = useCallback(() => {
    if (contentOverflowFrameRef.current !== null) {
      cancelAnimationFrame(contentOverflowFrameRef.current);
      contentOverflowFrameRef.current = null;
    }
  }, []);
  const reportContentOverflow = useCallback(() => {
    if (!onContentOverflowChange || contentOverflowFrameRef.current !== null) return;
    contentOverflowFrameRef.current = requestAnimationFrame(() => {
      contentOverflowFrameRef.current = null;
      onContentOverflowChange(measureContentOverflow());
    });
  }, [measureContentOverflow, onContentOverflowChange]);
  const handleItemSizeChanged = useCallback(() => {
    if (disclosureAnchorKeyRef.current !== null) scheduleDisclosureSettle();
    reportContentOverflow();
  }, [reportContentOverflow, scheduleDisclosureSettle]);
  useEffect(() => cancelContentOverflowFrame, [cancelContentOverflowFrame]);
  // The list's own layout effects have already run here, so estimated row
  // positions are in place. Reporting before the first paint lets a thread
  // open in its final composer layout instead of correcting it a frame later.
  // A frame scheduled with the previous inset would overwrite this read, so
  // it is dropped first.
  const lastOverflowRowCountRef = useRef(rows.length);
  useLayoutEffect(() => {
    lastOverflowRowCountRef.current = rows.length;
    cancelContentOverflowFrame();
    onContentOverflowChange?.(measureContentOverflow());
  }, [cancelContentOverflowFrame, measureContentOverflow, onContentOverflowChange, rows.length]);

  const [prefetchEarlier] = useState(createHistoryPrefetch);
  const historyGestureUntil = useRef(0);
  // LegendList must not compensate for a programmatic Find jump. Once the
  // reader scrolls, keep their row pinned across prepends as usual.
  const [readingAfterFind, setReadingAfterFind] = useState<number | null>(null);
  if (readingAfterFind !== null && (!findActive || readingAfterFind !== findNavigationId))
    setReadingAfterFind(null);
  const gapGestureTop = useRef<number | null>(null);
  const requestedGap = useRef<{
    key: string;
    windows: MessagesTimelineHistoryControls["windows"];
  } | null>(null);
  // Allow retrying a gap once an offline or transient error clears.
  useEffect(() => {
    if (historyControls?.error) requestedGap.current = null;
  }, [historyControls?.error]);
  const canReadEarlier =
    !paintOnly &&
    (!findActive || gaps.length > 0) &&
    !citationPositioning &&
    !mediaJump &&
    !restoringThreadPosition;
  const readGap = useCallback(
    (state: LegendListState, direction: 1 | -1) => {
      if (!historyControls || historyControls.loading || historyControls.error || !gaps.length)
        return;
      const request = nearbyHistoryGap(
        gaps,
        (index) =>
          index === state.data?.length ? state.contentLength : state.positionAtIndex(index),
        state.scroll,
        state.scrollLength,
        direction,
        historyControls.unavailableEntryId,
      );
      if (!request) return;
      const key = request.throughEntryId ?? request.cursor;
      if (
        requestedGap.current?.key === key &&
        requestedGap.current.windows === historyControls.windows
      )
        return;
      requestedGap.current = { key, windows: historyControls.windows };
      gapGestureTop.current = null;
      historyControls.onLoadEarlier(request.throughEntryId, request.cursor);
    },
    [historyControls, gaps],
  );
  const noteHistoryGesture = useCallback(
    (event: React.SyntheticEvent) => {
      if (!canReadEarlier || !historyControls?.hasMoreHistory) return;
      const input = event.nativeEvent;
      const scrollNode = listRef.current?.getScrollableNode() ?? null;
      let upward = false;
      if (input instanceof WheelEvent) {
        if (
          input.ctrlKey ||
          !scrollNode ||
          !isTimelineScrollTarget(input.target, scrollNode, input.deltaY)
        )
          return;
        upward = input.deltaY < 0;
      } else if (input instanceof KeyboardEvent) {
        if (
          input.altKey ||
          input.ctrlKey ||
          input.metaKey ||
          input.shiftKey ||
          input.isComposing ||
          isEditableFocused(input.target) ||
          !["PageUp", "Home", "ArrowUp", "PageDown", "ArrowDown", "End"].includes(input.key)
        )
          return;
        upward = ["PageUp", "Home", "ArrowUp"].includes(input.key);
        if (
          scrollNode &&
          input.target instanceof Node &&
          scrollNode.contains(input.target) &&
          !isTimelineScrollTarget(input.target, scrollNode, upward ? -1 : 1)
        )
          return;
      } else if (input instanceof PointerEvent && input.target !== scrollNode) {
        return;
      }
      historyGestureUntil.current = performance.now() + 1200;
      const state = listRef.current?.getState();
      if (!state || state.data !== rows) return;
      if (gaps.length) {
        if (findActive && readingAfterFind === null) setReadingAfterFind(findNavigationId);
        gapGestureTop.current = state.scroll;
        if (input instanceof WheelEvent || input instanceof KeyboardEvent)
          readGap(state, upward ? -1 : 1);
      }
      // A single flick can reach the top before React turns off follow, and
      // an upward wheel at the top of a short page produces no scroll event.
      if (
        prefetchEarlier(
          listIdentityKey,
          earlierControls,
          state.scroll ?? 0,
          state.scrollLength ?? 0,
          upward,
          upward,
        )
      )
        earlierControls?.onLoadEarlier();
    },
    [
      canReadEarlier,
      findActive,
      findNavigationId,
      readingAfterFind,
      historyControls,
      earlierControls,
      gaps,
      readGap,
      listRef,
      rows,
      prefetchEarlier,
      listIdentityKey,
    ],
  );
  const pastPrompt = useCallback(
    (item: TimelineMinimapItem) => {
      const list = listRef.current;
      if (!list) return false;
      const state = list.getState();
      const top = resolveTimelineRowTop(state, item.rowIndex);
      const offset = top === null ? null : top - state.scroll;
      if (offset !== null && Math.abs(offset) >= 400) return offset < 0;
      // A mounted row includes the list header and any virtualizer adjustment.
      const element = state.elementAtIndex?.(item.rowIndex);
      const viewport = list.getScrollableNode();
      const actual =
        element && viewport
          ? element.getBoundingClientRect().top - viewport.getBoundingClientRect().top
          : offset;
      return actual !== null && actual < CHAT_TIMELINE_ANCHOR_OFFSET - 2;
    },
    [listRef],
  );
  const handleScroll = useCallback(() => {
    const state = listRef.current?.getState?.();
    if (restoringThreadPosition || state?.data !== rows) return;
    const isAtEnd = resolveTimelineIsAtEnd(state);
    // The list can still be comparing the new offset to the previous height.
    if (isAtEnd && restoringReadingLine.current) return;
    const userScroll = performance.now() < historyGestureUntil.current && canReadEarlier;
    if (
      state &&
      userScroll &&
      gaps.length &&
      gapGestureTop.current !== null &&
      gapGestureTop.current !== state.scroll
    ) {
      const direction = state.scroll > gapGestureTop.current ? 1 : -1;
      gapGestureTop.current = state.scroll;
      readGap(state, direction);
    }
    if (
      state &&
      prefetchEarlier(
        listIdentityKey,
        earlierControls,
        state.scroll ?? 0,
        state.scrollLength ?? 0,
        userScroll && isAtEnd === false,
      )
    )
      earlierControls?.onLoadEarlier();
    if (state?.data?.length && isAtEnd !== undefined && !paintOnly) {
      // Following restores to the end, even while smooth scrolling catches up.
      // Reading row bounds here would force layout as each chunk arrives.
      if (isAtEnd || (liveFollowEnabled && !anchoredEndSpace)) {
        rememberTimelinePosition(listIdentityKey, { atEnd: true });
      } else {
        const position = resolveWorkGroupScrollAnchor(state);
        const index = position && state.indexByKey(position.rowId);
        const row = index === undefined ? undefined : state.elementAtIndex(index);
        const element = listRef.current?.getScrollableNode();
        if (position && row && element) {
          rememberTimelinePosition(listIdentityKey, {
            rowId: position.rowId,
            // DOM geometry includes the header and the virtualizer's layout adjustment.
            offsetWithinRow: element.getBoundingClientRect().top - row.getBoundingClientRect().top,
            scrollOffset: element.scrollTop,
            atEnd: false,
          });
        }
      }
    }
    if (isAtEnd !== undefined && !citationPositioning) {
      onIsAtEndChange(isAtEnd);
    }
    reportContentOverflow();
    if (!state || minimapItems.length === 0) {
      return;
    }

    const scrollTop = state.scroll ?? 0;
    const scrollLength = state.scrollLength ?? 0;
    const scrollBottom = scrollTop + scrollLength;

    const visibleIndex = resolveTimelineMinimapCurrentIndex({
      scrollTop,
      scrollBottom,
      itemCount: minimapItems.length,
      topAt: (index) => resolveTimelineRowTop(state, minimapItems[index]!.rowIndex),
      heightAt: (index) => resolveTimelineRowHeight(state, minimapItems[index]!.rowIndex),
    });
    const nextCurrentIndex =
      selectedPromptIndex !== null &&
      selectedPromptIndex > (visibleIndex ?? -1) &&
      scrollBottom >= (state.contentLength ?? Infinity) - 1
        ? selectedPromptIndex
        : visibleIndex;
    // While the answer grows, only check whether Previous is enabled. Pick its target on click.
    const hasPrevious = timelineMinimapHasPrevious(nextCurrentIndex, () =>
      pastPrompt(minimapItems[0]!),
    );
    setMinimapCurrentIndex((current) =>
      current === nextCurrentIndex ? current : nextCurrentIndex,
    );
    setMinimapHasPrevious(hasPrevious);
    setSpansScreens(scrollLength > 0 && (state.contentLength ?? 0) > scrollLength * 2);
  }, [
    citationPositioning,
    rows,
    listIdentityKey,
    prefetchEarlier,
    earlierControls,
    gaps,
    readGap,
    canReadEarlier,
    liveFollowEnabled,
    anchoredEndSpace,
    paintOnly,
    restoringThreadPosition,
    restoringReadingLine,
    listRef,
    minimapItems,
    selectedPromptIndex,
    pastPrompt,
    onIsAtEndChange,
    reportContentOverflow,
  ]);

  useEffect(() => {
    const frame = requestAnimationFrame(handleScroll);
    return () => cancelAnimationFrame(frame);
  }, [handleScroll]);

  const savedLiveFollowEnabledRef = useRef(liveFollowEnabled);
  useLayoutEffect(() => {
    const wasFollowing = savedLiveFollowEnabledRef.current;
    savedLiveFollowEnabledRef.current = liveFollowEnabled;
    if (wasFollowing && !liveFollowEnabled) handleScroll();
  }, [handleScroll, liveFollowEnabled]);

  const lastMinimapLayoutKeyRef = useRef<string | null>(null);
  const minimapLayoutKey = `${rows.length}:${chatWidth}`;
  useEffect(() => {
    if (!timelineViewportElement) {
      return;
    }
    lastMinimapLayoutKeyRef.current = minimapLayoutKey;

    const measure = () => {
      const viewportWidth = timelineViewportElement.getBoundingClientRect().width;
      // Without a mounted row, treat the column as full width so the strip stays inert.
      const contentWidth =
        timelineViewportElement
          .querySelector<HTMLElement>("[data-timeline-root]")
          ?.getBoundingClientRect().width ?? viewportWidth;
      const nextHasPersistentGutter = resolveTimelineMinimapHasPersistentGutter(
        viewportWidth,
        contentWidth,
      );
      setMinimapHasPersistentGutter((current) =>
        current === nextHasPersistentGutter ? current : nextHasPersistentGutter,
      );
      setMinimapHitStripWidth(resolveTimelineMinimapHitStripWidth(viewportWidth, contentWidth));
      reportContentOverflow();
    };

    const frame = requestAnimationFrame(measure);

    const stopObserving = observeResize(timelineViewportElement, measure);

    return () => {
      cancelAnimationFrame(frame);
      stopObserving();
    };
  }, [timelineViewportElement, minimapLayoutKey, reportContentOverflow]);

  const searchJump = searchJumpHighlight?.listKey === listIdentityKey ? searchJumpHighlight : null;
  const parentThreadId = parentThreadLink?.threadId ?? null;
  const briefMessageId = earlierControls?.hasMoreHistory
    ? null
    : openingBriefMessageId(timelineEntries);
  const newestAnswerId =
    onChangeAnswer === undefined ? null : newestAnsweredRequestId(timelineEntries);
  const sharedState = useMemo<TimelineRowSharedState>(
    () => ({
      searchJump,
      discord,
      botChat,
      casualVoice,
      onCiteAssistantText,
      citationRequest: readyCitationRequest,
      listRef,
      timestampFormat,
      routeThreadKey,
      // Keep Markdown callbacks memoized during unrelated activity updates.
      threadRef: citationThreadRef,
      teamBoardThreadRef: teamBoardThreadRef ?? citationThreadRef,
      markdownCwd,
      resolvedTheme,
      workspaceRoot,
      skills,
      providerStatuses,
      runs,
      activeThreadEnvironmentId,
      onRevertToTurnCount,
      onRunShellCommand,
      findActive,
      onImageExpand,
      onFileOpen,
      onUseArtifactTemplate,
      onSendAppMessage,
      onSendCardReply,
      onChangeAnswer,
      newestAnswerId,
      onAppFullscreenChange,
      onFileDownload,
      openPullRequest,
      onOpenTurnDiff,
      onOpenThread,
      onForkFromRun,
      pinnedMessageIds,
      onToggleMessagePin: onToggleMessagePin ?? null,
      onRollbackCheckpoint,
      onToggleTurnFold,
      onToggleAttemptFold,
      onToggleWorkGroup,
      onToggleWorkEntry: suspendEndScrollMaintenanceForDisclosure,
      steerWait,
      onSendSteerNow: onSendSteerNow ?? null,
      autoModelNote,
      briefMessageId,
      parentThreadId,
      onCancelWorktreeSetup: onCancelWorktreeSetup ?? null,
      retryableWorkspacePreparationRunIds,
      onRetryWorkspacePreparation: onRetryWorkspacePreparation ?? null,
      continueOnModel,
      onWorktreeSetupWorkLocally: onWorktreeSetupWorkLocally ?? null,
      onOpenWorktreeSetupTerminal: onOpenWorktreeSetupTerminal ?? null,
      workGroupViewState,
    }),
    [
      searchJump,
      discord,
      botChat,
      casualVoice,
      onCiteAssistantText,
      readyCitationRequest,
      listRef,
      timestampFormat,
      routeThreadKey,
      citationThreadRef,
      teamBoardThreadRef,
      markdownCwd,
      resolvedTheme,
      workspaceRoot,
      skills,
      providerStatuses,
      runs,
      activeThreadEnvironmentId,
      onRevertToTurnCount,
      onRunShellCommand,
      findActive,
      onImageExpand,
      onFileOpen,
      onUseArtifactTemplate,
      onSendAppMessage,
      onSendCardReply,
      onChangeAnswer,
      newestAnswerId,
      onAppFullscreenChange,
      onFileDownload,
      openPullRequest,
      onOpenTurnDiff,
      onOpenThread,
      onForkFromRun,
      pinnedMessageIds,
      onToggleMessagePin,
      onRollbackCheckpoint,
      onToggleTurnFold,
      onToggleAttemptFold,
      onToggleWorkGroup,
      suspendEndScrollMaintenanceForDisclosure,
      steerWait,
      onSendSteerNow,
      autoModelNote,
      briefMessageId,
      parentThreadId,
      onCancelWorktreeSetup,
      retryableWorkspacePreparationRunIds,
      onRetryWorkspacePreparation,
      continueOnModel,
      onWorktreeSetupWorkLocally,
      onOpenWorktreeSetupTerminal,
      workGroupViewState,
    ],
  );
  const compactionAwaitingRow =
    isCompacting && !rows.some((row) => row.kind === "context-compaction" && row.active);
  const backgroundWorktreeSetup =
    worktreeSetup !== null &&
    worktreeSetup.phase === "running" &&
    worktreeSetupAgentStarted(worktreeSetup) &&
    latestRun?.startedAt != null
      ? worktreeSetup
      : null;
  const generationState = useMemo<TimelineGenerationState>(
    () => ({
      byRunId: generationByRunId,
      running: runningRunId === null ? undefined : generationByRunId.get(runningRunId),
      liveProgress,
    }),
    [generationByRunId, liveProgress, runningRunId],
  );
  const phase = useMemo(
    () =>
      isWorking && !isPreparingWorktree && !isCompacting
        ? liveStatusPhase(
            rows,
            timelineEntries,
            listIdentityKey,
            runningRunId ?? latestRun?.runId ?? null,
            activeTurnStartedAt,
          )
        : null,
    [
      isWorking,
      isPreparingWorktree,
      isCompacting,
      rows,
      timelineEntries,
      listIdentityKey,
      runningRunId,
      latestRun?.runId,
      activeTurnStartedAt,
    ],
  );
  const serverClockOffsetMs = useAtomValue(
    environmentShell.stateValueAtom(activeThreadEnvironmentId),
    (shell) => shell.serverClockOffsetMs ?? 0,
  );
  const liveStatusElapsedMs = useLiveStatusClock(
    phase?.key ?? null,
    phase?.since === undefined ? undefined : phase.since - serverClockOffsetMs,
  );
  const activityState = useMemo<TimelineRowActivityState>(
    () => ({
      mascotState,
      liveStatusElapsedMs,
      serverClockOffsetMs,
      isWorking,
      isSending,
      sendingAttachments,
      isCompacting: compactionAwaitingRow,
      isRevertingCheckpoint,
      backgroundWorktreeSetup,
      activeTurnInProgress,
      awaitingUser,
      isPreparingWorktree,
      latestRunId: latestRun?.runId ?? null,
      latestRunFailed: latestRun?.status === "failed",
    }),
    [
      mascotState,
      liveStatusElapsedMs,
      serverClockOffsetMs,
      awaitingUser,
      compactionAwaitingRow,
      backgroundWorktreeSetup,
      activeTurnInProgress,
      isPreparingWorktree,
      isRevertingCheckpoint,
      isSending,
      sendingAttachments,
      isWorking,
      latestRun?.runId,
      latestRun?.status,
    ],
  );
  const canvas = useChatCanvas();
  // At the first line the list cannot scroll any farther to clear the Find bar.
  // Keep the space between keystrokes, when the next match is still on its way.
  const [foundAtStart, setFoundAtStart] = useState(false);
  const clearFindBar =
    findActive &&
    !earlierControls &&
    !historyStart &&
    (foundAtStart || (activeFindMatch !== null && rows[0]?.id === activeFindMatch.entryId));
  if (clearFindBar !== foundAtStart) setFoundAtStart(clearFindBar);
  const findInset = clearFindBar ? (canvas?.detailsCardTopInset ?? 0) : 0;
  const listHeader = useMemo(
    () => (
      <>
        {findInset > 0 ? (
          <div style={{ height: findInset }} />
        ) : (
          <>
            {topRoom > 0 ? <div style={{ height: topRoom }} /> : null}
            {topFadeEnabled ? TIMELINE_LIST_FADE_HEADER : TIMELINE_LIST_HEADER}
          </>
        )}
        {earlierControls ? <TimelineHistoryControl {...earlierControls} /> : null}
        {!earlierControls?.hasMoreHistory ? historyStart : null}
      </>
    ),
    [findInset, earlierControls, historyStart, topFadeEnabled, topRoom],
  );

  const registerTimeline = canvas?.registerTimeline;
  const setTimelineList = useCallback(
    (list: LegendListRef | null) => {
      listRef.current = list;
      registerTimeline?.(list?.getScrollableNode() ?? null);
      if (list !== null) onListMount?.();
    },
    [listRef, onListMount, registerTimeline],
  );

  useLayoutEffect(() => {
    if (!findSelectionReaderRef || !timelineViewportElement) return;
    findSelectionReaderRef.current = () => readThreadFindSelection(timelineViewportElement);
    return () => {
      findSelectionReaderRef.current = null;
    };
  }, [findSelectionReaderRef, timelineViewportElement]);

  useLayoutEffect(() => {
    if (!findPositionReaderRef || !timelineViewportElement) return;
    const read: ThreadFindPositionReader = (query) => {
      return readThreadFindPosition(
        timelineViewportElement,
        query,
        (rowId) => {
          const rowIndex = rows.findIndex((row) => row.id === rowId);
          for (const row of rows.slice(Math.max(0, rowIndex))) {
            if (row.kind === "message" || row.kind === "proposed-plan") return row.id;
            if (row.kind === "assistant-meta") return row.message.id;
            // Only attempt folds hide searchable prose. Cards identify their own matches.
            if (row.kind !== "attempt-fold") continue;
            const entry = timelineEntries.find(
              (entry) =>
                entry.attempt?.id === row.attemptId &&
                ((entry.kind === "message" &&
                  entry.message.role === "assistant" &&
                  entry.message.runId === row.runId) ||
                  (entry.kind === "proposed-plan" && entry.proposedPlan.runId === row.runId)),
            );
            if (entry && (entry.kind === "message" || entry.kind === "proposed-plan"))
              return entry.id;
          }
          return undefined;
        },
        contentInsetEndAdjustment,
      );
    };
    findPositionReaderRef.current = read;
    return () => {
      if (findPositionReaderRef.current === read) findPositionReaderRef.current = null;
    };
  }, [
    contentInsetEndAdjustment,
    findPositionReaderRef,
    rows,
    timelineEntries,
    timelineViewportElement,
  ]);

  useThreadFindNavigation({
    listReady,
    historyControls,
    entries: timelineEntries,
    container: timelineViewportElement,
    query: normalizedFindQuery,
    match: activeFindMatch,
    navigationId: findNavigationId,
    rowIndex: activeFindMatch
      ? rows.findIndex(
          (row) =>
            row.id === activeFindMatch.entryId ||
            (row.kind === "event" &&
              row.subagents?.some(({ item }) => item.id === activeFindMatch.entryId)),
        )
      : -1,
    listRef,
    contentInsetEndAdjustment,
  });

  // Refresh mounted containers when activity rows are replaced or removed on Stop.
  const listExtraData = gaps.length
    ? `${listIdentityKey}:${rows.length}:${historyControls?.loading ? 1 : 0}:${historyControls?.error ?? ""}:${historyControls?.unavailableEntryId ?? ""}`
    : `${listIdentityKey}:${rows.length}`;
  const gapControls = gaps.length ? historyControls : undefined;
  const renderItem = useCallback(
    ({ item }: { item: MessagesTimelineRow }) => {
      const gap = gapControls && gaps.find((candidate) => candidate.rowId === item.id);
      return (
        <>
          {gap && gapControls ? <TimelineHistoryControl {...gapControls} gap={gap} /> : null}
          <div className="messages-timeline-row-frame">
            <div className="chat-content-lane overflow-x-clip" data-timeline-root="true">
              <TimelineRowContent row={item} />
            </div>
          </div>
        </>
      );
    },
    [gapControls, gaps],
  );

  const forwardMinimapWheel = useCallback(
    (event: WheelEvent) => {
      const scrollNode = listRef.current?.getScrollableNode();
      if (scrollNode) forwardWheelToTimeline(event, scrollNode);
    },
    [listRef],
  );

  if (
    rows.length === 0 &&
    !isWorking &&
    parentThreadLink === null &&
    historyControls === undefined &&
    // A status line (settled, snoozed) still needs the list, whose footer renders it.
    footer === null &&
    historyStart === null
  ) {
    if (listReady) setListReady(false);
    if (hideEmptyPlaceholder) {
      // Occupy the pane with the theme surface so a thread switch cannot
      // punch a hole through to the window chrome (white in light mode).
      return withArrivals(
        <div className="h-full min-h-0 bg-background" data-timeline-loading="true" />,
      );
    }
    if (discord) {
      return withArrivals(
        <DiscordChannelWelcome
          threadRef={citationThreadRef}
          paddingBottom={contentInsetEndAdjustment}
        />,
      );
    }
    return withArrivals(
      <div
        className="flex h-full flex-col items-center justify-center gap-2 ps-(--chat-lane-inset-start) pe-(--chat-lane-inset-end)"
        style={{ paddingBottom: contentInsetEndAdjustment }}
      >
        <HarnessMascot state="idle" size={72} />
        <p data-empty-chat-hint className="text-sm text-muted-foreground">
          Send a message to start this chat.
        </p>
      </div>,
    );
  }

  return withArrivals(
    <MarkdownFindContext value={findActive}>
      <TimelineRowProviders shared={sharedState} botWakeNotes={botWakeNotes}>
        <TimelineRowActivityCtx value={activityState}>
          <TimelineGenerationCtx value={generationState}>
            <TooltipScrollDismissArea
              ref={setTimelineViewportElement}
              onWheelCapture={noteHistoryGesture}
              onTouchMoveCapture={noteHistoryGesture}
              onPointerDownCapture={noteHistoryGesture}
              onKeyDownCapture={noteHistoryGesture}
              onFocusCapture={(event) => {
                // Tab can scroll a row into view before the list receives a scroll
                // event. Let it stay there when newly mounted rows are measured.
                if (!liveFollowEnabled || !event.target.matches(":focus-visible")) return;
                const viewport = listRef.current?.getScrollableNode();
                if (
                  viewport?.contains(event.target) &&
                  viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop > 1
                ) {
                  onManualNavigation();
                }
              }}
              onCopy={copyTimelineSelection}
              className="relative h-full min-h-0"
              data-assistant-citation-viewport="true"
            >
              <span
                className="sr-only"
                role="status"
                aria-live="polite"
                aria-atomic="true"
                data-thread-find-ignore
              >
                {/* A fresh node also announces a repeated jump to the same prompt. */}
                {promptJumpAnnouncement ? (
                  <span key={promptJumpAnnouncement.sequence}>{promptJumpAnnouncement.text}</span>
                ) : null}
              </span>
              {onCiteAssistantText && citationThreadRef ? (
                <AssistantSelectionToolbar
                  viewport={timelineViewportElement}
                  threadRef={citationThreadRef}
                  onCite={onCiteAssistantText}
                  onAskAbout={onAskAboutAssistantText}
                />
              ) : null}
              <TimelineList
                ref={setTimelineList}
                data={rows}
                extraData={listExtraData}
                keyExtractor={keyExtractor}
                getItemType={getItemType}
                renderItem={renderItem}
                {...(initialScrollIndex ? { initialScrollIndex } : {})}
                // Off from the first new row on. The list would otherwise run its opening
                // scroll again for that row, which delays the first message sent in a chat.
                initialScrollAtEnd={initialScrollAtEnd}
                // Restore the usual scroll buffer on the next list update. Forcing
                // a data refresh here re-estimates rows and briefly moves the last reply.
                drawDistance={drawingFirstScreen ? 16 : 250}
                dataVersion={readyCitationRequest?.key ?? listIdentityKey}
                {...(alwaysRender ? { alwaysRender } : {})}
                onLoad={handleListLoad}
                {...(anchoredEndSpace ? { anchoredEndSpace } : {})}
                contentInsetEndAdjustment={anchoredEndSpace ? contentInsetEndAdjustment : 0}
                maintainScrollAtEnd={
                  !keepsEnd
                    ? false
                    : isWorking && !prefersReducedMotion && caughtUpListIdentity === listIdentityKey
                      ? TIMELINE_MAINTAIN_SCROLL_AT_END_SMOOTH
                      : TIMELINE_MAINTAIN_SCROLL_AT_END
                }
                maintainVisibleContentPosition={
                  (findActive && readingAfterFind === null) ||
                  (gaps.length > 0 && (mediaJump !== null || settlingGapJump)) ||
                  citationPositioning ||
                  (restoringThreadPosition && rememberedPosition?.atEnd === false)
                    ? false
                    : maintainVisibleContentPosition
                }
                // In viewports. While following, a fast answer can grow several screens ahead of
                // the smooth scroll. Scrolling away turns `liveFollowEnabled` off.
                maintainScrollAtEndThreshold={liveFollowEnabled && isWorking ? 1_000 : 1}
                onScroll={handleScroll}
                onItemSizeChanged={handleItemSizeChanged}
                className={cn(
                  "messages-timeline-scroll scrollbar-gutter-both h-full min-h-0 overflow-x-hidden overscroll-y-contain [overflow-anchor:none]",
                  topFadeEnabled && "topbar-scroll-fade",
                )}
                ListHeaderComponent={listHeader}
                ListFooterComponent={timelineListFooter}
              />
              <TimelineMinimap
                items={minimapItems}
                hasPersistentGutter={minimapHasPersistentGutter}
                hitStripWidth={minimapHitStripWidth}
                currentIndex={minimapCurrentIndex}
                hasPrevious={minimapHasPrevious}
                pastPrompt={pastPrompt}
                spansScreens={spansScreens}
                onWheel={forwardMinimapWheel}
                onSelect={selectPrompt}
              />
            </TooltipScrollDismissArea>
          </TimelineGenerationCtx>
        </TimelineRowActivityCtx>
      </TimelineRowProviders>
    </MarkdownFindContext>,
  );
});

function TimelineHistoryControl(
  props: MessagesTimelineHistoryControls & { gap?: ReturnType<typeof historyGaps>[number] },
) {
  if (!props.hasMoreHistory && props.error === null) {
    return null;
  }
  return (
    <div className="messages-timeline-row-frame">
      <div className="chat-content-lane flex flex-col gap-1.5 pb-2">
        {props.hasMoreHistory ? (
          <button
            type="button"
            disabled={props.loading}
            aria-label={props.gap ? "Load more turns" : "Load earlier turns"}
            onClick={() => {
              if (props.gap && props.gap.nextEntryId === props.unavailableEntryId)
                props.onLoadEarlier(undefined, props.gap.cursor);
              else props.onLoadEarlier(props.gap?.nextEntryId);
            }}
            className="w-full py-1.5 text-xs text-muted-foreground hover:text-foreground disabled:cursor-default"
          >
            {props.gap
              ? props.loading
                ? "Loading more turns…"
                : "Load more turns"
              : props.loading
                ? "Loading earlier turns…"
                : "Load earlier turns"}
          </button>
        ) : null}
        {props.error !== null ? (
          <p role="status" className="text-center text-muted-foreground text-xs">
            {props.error}
          </p>
        ) : null}
      </div>
    </div>
  );
}

// LegendList recycles a row's container once it leaves the draw buffer, which
// moves a native selection's ends onto other rows. Reports the selected rows
// so they stay mounted until the selection is cleared.
function useSelectedTimelineRowIds(viewport: HTMLElement | null) {
  const [rowIds, setRowIds] = useState<ReadonlyArray<string>>([]);
  useEffect(() => {
    if (!viewport) return;
    const update = () => {
      const selection = document.getSelection();
      const range =
        selection && !selection.isCollapsed && selection.rangeCount > 0
          ? selection.getRangeAt(0)
          : null;
      const next: string[] = [];
      if (range?.intersectsNode(viewport)) {
        for (const row of viewport.querySelectorAll<HTMLElement>("[data-timeline-row-id]")) {
          const rowId = row.dataset.timelineRowId;
          if (rowId && range.intersectsNode(row)) next.push(rowId);
        }
      }
      setRowIds((current) =>
        current.length === next.length && current.every((id, i) => id === next[i]) ? current : next,
      );
    };
    document.addEventListener("selectionchange", update);
    return () => {
      document.removeEventListener("selectionchange", update);
      setRowIds([]);
    };
  }, [viewport]);
  return rowIds;
}

/**
 * A message copies its own selection as Markdown. This does the same for one that starts beside a
 * message, such as a drag from the gap above an answer, which starts in the row before it.
 */
function copyTimelineSelection(event: React.ClipboardEvent<HTMLElement>) {
  if (event.defaultPrevented) return;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  const messages = event.currentTarget.querySelectorAll(".chat-markdown");
  if (![...messages].some((message) => range.intersectsNode(message))) return;
  const payload = chatMarkdownClipboardPayload(selection);
  if (!payload) return;
  event.preventDefault();
  event.clipboardData.setData("text/plain", payload.text);
  event.clipboardData.setData("text/html", payload.html);
}

/**
 * The time a thread's rows are dated against, read once per thread: the timeline stays mounted
 * across switches. It takes the key so the React Compiler re-reads the clock on a switch; it
 * keeps only the dependencies a memo reads, and `new Date()` reads none.
 */
function presentationTime(_threadKey: string): Date {
  return new Date();
}

/** A thread's fresh nested disclosure state. Takes the key for the same reason as `presentationTime`. */
function emptyWorkGroupViewState(_threadKey: string): WorkGroupViewState {
  return { scrollPositions: new Map(), expandedEntries: new Set() };
}

function createTimelineKeyExtractor() {
  return (item: MessagesTimelineRow) => item.id;
}

// Calculate only on list mount. A streaming answer must not change the estimate.
function TimelineList(props: Parameters<typeof LegendList<MessagesTimelineRow>>[0]) {
  const [estimatedItemSize] = useState(() => openingTimelineRowHeight(props.data ?? []));
  return <LegendList {...props} estimatedItemSize={estimatedItemSize} />;
}

function getItemType(item: MessagesTimelineRow) {
  return item.kind === "message"
    ? `message:${item.message.role}:${timelineMessageLengthBucket(item.message.text)}`
    : item.kind;
}

interface TimelinePositionState {
  readonly contentLength?: number;
  readonly scroll?: number;
  readonly scrollLength?: number;
  readonly positionAtIndex?: (index: number) => number | undefined;
  readonly sizeAtIndex?: (index: number) => number | undefined;
}

function resolveTimelineRowTop(state: TimelinePositionState, rowIndex: number) {
  const top = state.positionAtIndex?.(rowIndex);
  return typeof top === "number" && Number.isFinite(top) ? top : null;
}

function resolveTimelineRowHeight(state: TimelinePositionState, rowIndex: number) {
  const height = state.sizeAtIndex?.(rowIndex);
  return typeof height === "number" && Number.isFinite(height) ? height : null;
}

function timelineMinimapEventTargetsPreview(target: EventTarget): boolean {
  return target instanceof Element && target.closest("[data-minimap-preview]") !== null;
}

// Calls `onRelease` once no mouse button is held. A release outside the window
// can skip `mouseup`, so the next button-free `mousemove` also counts. Returns a
// function that stops listening.
function onMouseButtonsReleased(onRelease: () => void): () => void {
  const check = (event: globalThis.MouseEvent) => {
    if (event.buttons !== 0) return;
    stop();
    onRelease();
  };
  const stop = () => {
    window.removeEventListener("mouseup", check);
    window.removeEventListener("mousemove", check);
  };
  window.addEventListener("mouseup", check);
  window.addEventListener("mousemove", check);
  return stop;
}

function TimelineMinimap({
  hasPersistentGutter,
  hitStripWidth,
  currentIndex,
  hasPrevious,
  pastPrompt,
  spansScreens,
  items,
  onWheel,
  onSelect,
}: {
  hasPersistentGutter: boolean;
  hitStripWidth: number;
  currentIndex: number | null;
  hasPrevious: boolean;
  pastPrompt: (item: TimelineMinimapItem) => boolean;
  spansScreens: boolean;
  items: ReadonlyArray<TimelineMinimapItem>;
  onWheel: (event: WheelEvent) => void;
  onSelect: (item: TimelineMinimapItem) => void;
}) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [railHeight, setRailHeight] = useState(0);
  const railRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    return observeResize(node, ([entry]) => {
      if (entry) setRailHeight(entry.contentRect.height);
    });
  }, []);
  // Geometry depends on count and available pixels, never streamed preview text.
  const buckets = useMemo(
    () => deriveTimelineMinimapBuckets(items.length, railHeight),
    [items.length, railHeight],
  );
  const wheelTargetRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      node.addEventListener("wheel", onWheel, { passive: false });
      return () => node.removeEventListener("wheel", onWheel);
    },
    [onWheel],
  );

  // A held drag that started on the minimap (the strip or its turn buttons) is a
  // scrub; one that started anywhere else is a text selection. While a selection
  // crosses the minimap, the minimap lets the pointer through so the selection
  // keeps following the text underneath, until the button is released.
  const pressedOnStripRef = useRef(false);
  const [passThrough, setPassThrough] = useState(false);

  useEffect(() => {
    if (!passThrough) return;
    return onMouseButtonsReleased(() => setPassThrough(false));
  }, [passThrough]);

  const resolvedActiveIndex =
    activeIndex !== null && activeIndex < buckets.length ? activeIndex : null;
  const activeBucket = resolvedActiveIndex === null ? null : (buckets[resolvedActiveIndex] ?? null);
  const activeItem = useMemo(
    () =>
      resolveTimelineMinimapPreview(
        activeBucket === null ? null : (items[activeBucket.firstIndex] ?? null),
      ),
    [items, activeBucket],
  );
  const navigationInteractive =
    resolveTimelineMinimapNavigationInteractive(hitStripWidth) && !passThrough;
  const activeTopPercent = activeBucket?.topPercent ?? 0;
  const activePromptCount = activeBucket ? activeBucket.lastIndex - activeBucket.firstIndex + 1 : 0;
  const activeTooltipTranslate =
    resolvedActiveIndex === null
      ? "-50%"
      : resolvedActiveIndex === 0
        ? "0%"
        : resolvedActiveIndex === buckets.length - 1
          ? "-100%"
          : "-50%";
  const resolvedCurrentIndex =
    currentIndex !== null && currentIndex >= 0 && currentIndex < items.length ? currentIndex : null;
  const currentBucketIndex = buckets.findIndex(
    (bucket) =>
      resolvedCurrentIndex !== null &&
      bucket.firstIndex <= resolvedCurrentIndex &&
      bucket.lastIndex >= resolvedCurrentIndex,
  );
  const nextItem = resolvedCurrentIndex === null ? null : (items[resolvedCurrentIndex + 1] ?? null);

  const resolveActiveIndexFromPointer = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      return resolveTimelineMinimapIndexFromPointer({
        itemCount: buckets.length,
        railTop: rect.top,
        railHeight: rect.height,
        pointerY: event.clientY,
      });
    },
    [buckets.length],
  );

  const updateActiveIndexFromPointer = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      const nextIndex = resolveActiveIndexFromPointer(event);
      setActiveIndex(nextIndex);
    },
    [resolveActiveIndexFromPointer],
  );

  const moveActiveIndex = useCallback(
    (delta: number) => {
      setActiveIndex((current) => {
        const base = current ?? 0;
        return Math.max(0, Math.min(buckets.length - 1, base + delta));
      });
    },
    [buckets.length],
  );

  if (
    !shouldShowTimelineMinimap({
      itemCount: items.length,
      hitStripWidth,
      spansScreens,
    })
  ) {
    return null;
  }

  return (
    <div
      className={cn(
        "group/minimap pointer-events-none absolute inset-y-0 left-0 z-40 hidden w-18 lg:[@media(pointer:fine)]:block",
        hasPersistentGutter
          ? "opacity-100"
          : "opacity-0 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100",
      )}
      data-testid="timeline-minimap"
      data-persistent-gutter={hasPersistentGutter ? "true" : "false"}
      ref={wheelTargetRef}
    >
      <div className="relative h-full w-full select-none">
        <div
          className={cn(
            "absolute top-1/2 left-3 -translate-y-1/2",
            // The strip is width-capped to the side gutter so it never overlays
            // the centered content column; with no usable gutter it goes inert.
            hitStripWidth > 0 && !passThrough ? "pointer-events-auto" : "pointer-events-none",
          )}
          onMouseDown={() => {
            if (pressedOnStripRef.current) return;
            pressedOnStripRef.current = true;
            onMouseButtonsReleased(() => {
              pressedOnStripRef.current = false;
            });
          }}
          onMouseMove={(event) => {
            if (event.buttons !== 0 && !pressedOnStripRef.current) setPassThrough(true);
          }}
          ref={railRef}
          style={{
            height: resolveTimelineMinimapHeightStyle(items.length),
            width: resolveTimelineMinimapInteractiveWidth(hitStripWidth, activeItem !== null),
          }}
        >
          <TimelineMinimapNavigationButton
            direction="previous"
            disabled={resolvedCurrentIndex === null || !hasPrevious}
            interactive={navigationInteractive}
            onClick={() => {
              if (resolvedCurrentIndex === null) return;
              const previousIndex = resolveTimelineMinimapPreviousIndex({
                currentIndex: resolvedCurrentIndex,
                scrolledPastCurrentPrompt: pastPrompt(items[resolvedCurrentIndex]!),
              });
              if (previousIndex !== null) onSelect(items[previousIndex]!);
            }}
          />
          <button
            aria-label={
              activePromptCount > 1
                ? `Jump to first of ${activePromptCount} prompts: ${activeItem?.userText ?? "User message"}`
                : `Jump to message: ${activeItem?.userText ?? "User message"}`
            }
            className="absolute inset-y-0 left-0 w-full cursor-pointer bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
            onBlur={() => setActiveIndex(null)}
            onClick={(event) => {
              if (timelineMinimapEventTargetsPreview(event.target)) {
                return;
              }
              const nextIndex = resolveActiveIndexFromPointer(event);
              const bucket = nextIndex === null ? null : buckets[nextIndex];
              const selectedItem = bucket ? items[bucket.firstIndex] : null;
              if (selectedItem) {
                onSelect(selectedItem);
              }
              event.currentTarget.blur();
            }}
            onFocus={() => setActiveIndex((current) => current ?? Math.max(0, currentBucketIndex))}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                moveActiveIndex(1);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                moveActiveIndex(-1);
              } else if (event.key === "Home") {
                event.preventDefault();
                setActiveIndex(0);
              } else if (event.key === "End") {
                event.preventDefault();
                setActiveIndex(buckets.length - 1);
              } else if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                if (activeItem) {
                  onSelect(activeItem);
                }
              }
            }}
            onMouseLeave={() => setActiveIndex(null)}
            onMouseMove={(event) => {
              if (event.buttons !== 0 && !pressedOnStripRef.current) return;
              updateActiveIndexFromPointer(event);
            }}
            onMouseDown={(event) => {
              if (timelineMinimapEventTargetsPreview(event.target)) {
                return;
              }
              event.preventDefault();
            }}
            type="button"
          >
            <TimelineMinimapStrips
              buckets={buckets}
              activeIndex={resolvedActiveIndex}
              currentIndex={currentBucketIndex}
            />
            {activeItem ? (
              <span
                className="pointer-events-auto absolute left-8 w-80 cursor-text select-text"
                data-minimap-preview
                onMouseMove={(event) => event.stopPropagation()}
                style={{
                  top: `${activeTopPercent}%`,
                  transform: `translateY(${activeTooltipTranslate})`,
                }}
              >
                <span className="dropdown-glass block rounded-xl p-3 text-left text-popover-foreground shadow-xl shadow-black/25">
                  {activePromptCount > 1 ? (
                    <span className="mb-1 block text-muted-foreground text-xs">
                      {activePromptCount} prompts · Jump to first
                    </span>
                  ) : null}
                  <span className="block max-w-full overflow-hidden text-ellipsis whitespace-nowrap text-sm font-medium leading-5">
                    {activeItem.userText ?? "User message"}
                  </span>
                  {activeItem.assistantText ? (
                    <span
                      className="mt-1 max-h-[3.75rem] overflow-hidden text-muted-foreground text-sm leading-5"
                      style={{
                        display: "-webkit-box",
                        WebkitBoxOrient: "vertical",
                        WebkitLineClamp: 3,
                      }}
                    >
                      {activeItem.assistantText}
                    </span>
                  ) : null}
                </span>
              </span>
            ) : null}
          </button>
          <TimelineMinimapNavigationButton
            direction="next"
            disabled={nextItem === null}
            interactive={navigationInteractive}
            onClick={() => {
              if (nextItem) onSelect(nextItem);
            }}
          />
        </div>
      </div>
    </div>
  );
}

// Preview text can stream without rebuilding any ticks.
const TimelineMinimapStrips = memo(function TimelineMinimapStrips({
  buckets,
  activeIndex,
  currentIndex,
}: {
  buckets: ReadonlyArray<TimelineMinimapBucket>;
  activeIndex: number | null;
  currentIndex: number;
}) {
  return (
    <>
      {buckets.map((bucket, index) => {
        const current = index === currentIndex;
        const nearby = currentIndex >= 0 && Math.abs(index - currentIndex) === 1;
        return (
          <span
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute left-0 h-px w-4 origin-left -translate-y-1/2 rounded-full transition-[transform,opacity] duration-150 group-hover/minimap:opacity-100 group-focus-within/minimap:opacity-100",
              current ? "bg-foreground/65" : "bg-muted-foreground/35",
              index === activeIndex
                ? "scale-x-100 opacity-100"
                : current
                  ? "scale-x-75 opacity-100"
                  : nearby
                    ? "scale-x-50 opacity-60"
                    : "scale-x-[0.375] opacity-20",
            )}
            data-current={current ? "true" : "false"}
            data-minimap-strip
            key={bucket.firstIndex}
            style={{ top: `${bucket.topPercent}%` }}
          />
        );
      })}
    </>
  );
});

function TimelineMinimapNavigationButton({
  direction,
  disabled,
  interactive,
  onClick,
}: {
  direction: "previous" | "next";
  disabled: boolean;
  interactive: boolean;
  onClick: () => void;
}) {
  const previous = direction === "previous";
  const label = previous ? "Previous turn" : "Next turn";
  const Icon = previous ? ChevronUpIcon : ChevronDownIcon;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={cn(
              "absolute left-1 z-10 inline-flex -translate-x-1/2 opacity-0 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100",
              interactive ? "pointer-events-auto" : "pointer-events-none",
              previous ? "bottom-[calc(100%+2px)]" : "top-[calc(100%+2px)]",
            )}
          />
        }
      >
        <Button
          aria-label={label}
          aria-disabled={disabled}
          tabIndex={disabled ? -1 : undefined}
          onClick={disabled ? undefined : onClick}
          size="icon-micro"
          type="button"
          variant="ghost-muted"
        >
          <Icon className="size-4 text-foreground/90" />
        </Button>
      </TooltipTrigger>
      <TooltipPopup side={previous ? "top" : "bottom"}>{label}</TooltipPopup>
    </Tooltip>
  );
}

// ---------------------------------------------------------------------------
// TimelineRowContent — the actual row component
// ---------------------------------------------------------------------------

type TimelineWorkEntry = Extract<MessagesTimelineRow, { kind: "work" }>["groupedEntries"][number];
type TimelineRow = MessagesTimelineRow;

const TimelineRowContent = memo(function TimelineRowContent({ row }: { row: TimelineRow }) {
  const { discord, botChat, casualVoice, searchJump, onToggleWorkEntry } = use(TimelineRowCtx);
  // Arrival markers apply to row styles. Deliver them without refreshing list containers.
  const arrived = useStore(
    use(TimelineArrivalsCtx),
    (ids) =>
      ids.has(row.id) &&
      shouldAnimateTimelineRowArrival(row.kind, {
        isExpandedToolGroup: row.kind === "work" && row.isExpandedToolGroup,
      }),
  );
  const searchJumpHighlighted = searchJump?.rowId === row.id;
  if (row.kind === "steer-reply") return casualVoice ? <SteerReplyTimelineRow row={row} /> : null;
  const noticeEntry =
    row.kind === "work" &&
    row.groupedEntries.length === 1 &&
    row.groupedEntries[0]?.itemType === "system_notice" &&
    noticeIsDivider(row.groupedEntries[0].id)
      ? row.groupedEntries[0]
      : null;
  const isExpandedToolGroup = row.kind === "work" && row.isExpandedToolGroup;
  const botWakeRunId = botChat && row.kind === "work" ? botWakeRowRunId(row) : null;
  const isSubagentGroup = row.kind === "event" && row.projectedItem.item.type === "subagent";
  const isWorkLogRow =
    row.kind === "work" ||
    row.kind === "work-live" ||
    row.kind === "work-toggle" ||
    row.kind === "thinking";
  const isExpandedToolGroupHeader =
    (row.kind === "work-toggle" || row.kind === "work-live" || row.kind === "thinking") &&
    row.expanded === true;
  // Folded agent messages and question answers are spaced like tool rows, not like prompts.
  const isAgentMessageRow =
    row.kind === "message" &&
    row.message.role === "user" &&
    (resolveUserMessagePresentation(row.message).attribution === "agent" ||
      row.message.questionAnswer !== undefined ||
      row.message.id.startsWith("async-answer:"));

  return (
    <>
      {row.dayDivider ? (
        <div data-timeline-divider="day" role="separator">
          <span>{row.dayDivider}</span>
        </div>
      ) : null}
      {row.unreadDivider ? (
        <div data-timeline-divider="new" role="separator" aria-label="New messages">
          <span>New</span>
        </div>
      ) : null}
      <div
        className={cn(
          searchJumpHighlighted && "rounded-lg bg-primary/10",
          // Commentary (non-terminal assistant) rows carry no metadata row, so
          // they sit closer to the work that follows them.
          isWorkLogRow || isSubagentGroup
            ? undefined
            : row.kind === "turn-fold" || row.kind === "working"
              ? "pb-1.5"
              : row.kind === "message" && row.beforeUserBubble && !discord
                ? // A user bubble sits where it would under the meta row: its
                  // mt-1.5, the xs buttons (h-7, sm:h-6) and the pb-4 below.
                  "pb-12.5 sm:pb-11.5"
                : row.kind === "event" && row.beforeUserBubble && !discord
                  ? "pb-8"
                  : (row.kind === "message" &&
                        row.message.role === "assistant" &&
                        !row.showAssistantMeta) ||
                      isAgentMessageRow ||
                      row.kind === "worktree-setup" ||
                      row.kind === "event" ||
                      row.kind === "attempt-fold" ||
                      row.kind === "agent-card" ||
                      row.kind === "html-render" ||
                      row.kind === "mcp-app"
                    ? "pb-2"
                    : "pb-4",
          (row.kind === "message" && row.message.role === "assistant") ||
            row.kind === "assistant-meta"
            ? "group/assistant"
            : null,
        )}
        data-dc-timeline-row={discord || undefined}
        data-dc-message={(discord && row.kind === "message") || undefined}
        data-dc-grouped={(discord && row.kind === "message" && row.groupedMessage) || undefined}
        data-dc-start={
          (discord && ((row.kind === "message" && !row.groupedMessage) || row.startsAgentGroup)) ||
          undefined
        }
        data-dc-activity-start={(discord && row.startsAgentGroup) || undefined}
        data-timeline-row-id={row.id}
        data-search-jump-highlight={searchJumpHighlighted || undefined}
        data-timeline-row-kind={row.kind}
        data-arrived={arrived ? "" : undefined}
        data-message-id={
          row.kind === "message" || row.kind === "assistant-meta" ? row.message.id : undefined
        }
        data-message-role={row.kind === "message" ? row.message.role : undefined}
        // Controls inside an answer that open or close what is below them, like a details
        // block or line wrapping, don't know the list. The row holds its place for them.
        onClickCapture={(event) => {
          if (!(event.target instanceof Element)) return;
          const control = event.target.closest("[data-scroll-anchor-ignore]");
          if (!control) return;
          const open =
            control.getAttribute("aria-expanded") ?? control.getAttribute("aria-pressed");
          onToggleWorkEntry(row.id, open === "true", control);
        }}
      >
        {discord && row.kind === "message" ? (
          <DiscordMessageHeader row={row} />
        ) : discord && row.startsAgentGroup ? (
          <DiscordActivityHeader row={row} />
        ) : null}
        {row.kind === "work" ? <WakeHeader row={row} botNote={botWakeRunId !== null} /> : null}
        {noticeEntry ? (
          <NoticeDividerRow
            key={noticeEntry.id}
            rowId={row.id}
            label={noticeEntry.label}
            cutText={noticeEntry.cutText}
          />
        ) : row.kind === "work" && botWakeRunId !== null ? (
          <BotWakeTimelineRow row={row} runId={botWakeRunId} />
        ) : row.kind === "thinking" && row.groupId === undefined ? (
          <ThinkingTimelineRow row={row} />
        ) : isWorkLogRow ? (
          <WorkLogBlock
            continues={row.continuesWorkLog}
            failed={discord && workRowFailed(row)}
            layout={
              isExpandedToolGroup
                ? "group-content"
                : isExpandedToolGroupHeader
                  ? "group-header"
                  : "standalone"
            }
          >
            {row.kind === "work" ? (
              <WorkGroupSection
                anchorKey={row.id}
                groupedEntries={row.groupedEntries}
                isExpandedToolGroup={row.isExpandedToolGroup}
                displayLabel={row.displayLabel}
              />
            ) : null}
            {row.kind === "work-live" ? <LiveWorkEntryTimelineRow row={row} /> : null}
            {row.kind === "work-toggle" ? <WorkGroupToggleTimelineRow row={row} /> : null}
            {row.kind === "thinking" ? <ThinkingTimelineRow row={row} /> : null}
          </WorkLogBlock>
        ) : null}
        {row.kind === "turn-fold" ? <TurnFoldTimelineRow row={row} /> : null}
        {row.kind === "attempt-fold" ? <AttemptFoldTimelineRow row={row} /> : null}
        {row.kind === "context-compaction" ? <ContextCompactionTimelineRow row={row} /> : null}
        {row.kind === "message" && row.message.role === "user" ? (
          <>
            <UserModelSwitchDivider row={row} />
            {botChat ? <BotUserTimelineRow row={row} /> : <UserTimelineRow row={row} />}
          </>
        ) : null}
        {row.kind === "message" && row.message.role === "assistant" ? (
          <AssistantTimelineRow row={row} />
        ) : null}
        {row.kind === "assistant-meta" && !discord ? <AssistantMetaTimelineRow row={row} /> : null}
        {row.kind === "proposed-plan" ? <ProposedPlanTimelineRow row={row} /> : null}
        {row.kind === "agent-card" ? <AgentCardTimelineRow row={row} /> : null}
        {row.kind === "html-render" ? <HtmlRenderTimelineRow row={row} /> : null}
        {row.kind === "mcp-app" ? <McpAppTimelineRow row={row} /> : null}
        {row.kind === "working" ? <WorkingTimelineRow row={row} /> : null}
        {row.kind === "worktree-setup" ? <WorktreeSetupTimelineRow row={row} /> : null}
        {row.kind === "event" ? <V2EventTimelineRow row={row} /> : null}
      </div>
    </>
  );
});

function WorktreeSetupTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "worktree-setup" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const terminalId = row.snapshot.setupScript?.terminalId ?? null;
  const openTerminal = ctx.onOpenWorktreeSetupTerminal;
  const onOpenTerminal = useMemo(
    () => (openTerminal && terminalId ? () => openTerminal(terminalId) : null),
    [openTerminal, terminalId],
  );
  return (
    <WorktreeSetupCard
      snapshot={row.snapshot}
      embedded={row.embedded}
      reasonBelow={row.reasonBelow}
      onCancel={row.embedded ? null : ctx.onCancelWorktreeSetup}
      onWorkLocally={
        !row.embedded && row.snapshot.phase === "running" ? ctx.onWorktreeSetupWorkLocally : null
      }
      onOpenTerminal={onOpenTerminal}
    />
  );
}

function ContextCompactionTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "context-compaction" }>;
}) {
  const { workGroupViewState, onToggleWorkEntry } = use(TimelineRowCtx);
  const [open, setOpen] = usePersistentDisclosure(
    workGroupViewState.expandedEntries,
    `compaction:${row.id}`,
  );
  const label = (
    <span className="flex min-w-0 items-center gap-1.5">
      <Minimize2Icon aria-hidden="true" className="size-3 shrink-0" />
      <span className="min-w-0 wrap-anywhere">{row.label}</span>
    </span>
  );
  if (!row.active && row.summary) {
    return (
      <div className="mx-auto w-full max-w-(--chat-content-max-width)">
        <button
          type="button"
          aria-expanded={open}
          aria-label={`${row.label}. ${open ? "Hide" : "Show"} summary`}
          className="flex w-full cursor-pointer items-center justify-center gap-3 rounded-sm py-1 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => {
            onToggleWorkEntry(row.id, open);
            setOpen(!open);
          }}
        >
          <span className="h-px flex-1 bg-border/70" />
          <span className="flex min-w-0 items-center gap-1.5">
            {label}
            <ChevronRightIcon
              aria-hidden="true"
              className={cn("size-3 shrink-0", open && "rotate-90")}
            />
          </span>
          <span className="h-px flex-1 bg-border/70" />
        </button>
        {open ? (
          <div
            role="region"
            aria-label="Compaction summary"
            tabIndex={0}
            className="mt-2 max-h-80 cursor-text overflow-auto rounded-md bg-muted/40 p-3 text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere select-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {row.summary}
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <div
      role="separator"
      aria-label={row.label}
      className="mx-auto flex w-full max-w-(--chat-content-max-width) items-center gap-3 py-1 text-muted-foreground text-xs"
    >
      <span className="h-px flex-1 bg-border/70" />
      <span
        ref={row.active ? observeVisibleAnimation : undefined}
        className="relative shrink-0 overflow-hidden"
      >
        {label}
        {row.active ? <ActivityShimmerOverlay>{label}</ActivityShimmerOverlay> : null}
      </span>
      <span className="h-px flex-1 bg-border/70" />
    </div>
  );
}

function UserVideoAttachment({ file }: { readonly file: ChatFileAttachment }) {
  const name = usePrivacyLabel()("File", file.name, file.name);
  const ctx = use(TimelineRowCtx);
  // Only the fields the asset is built from, so a new `file` object with the same video
  // keeps the same signed-URL request (and the React Compiler can keep this memo).
  const asset = useMemo(
    () =>
      file.downloadable === false
        ? null
        : buildAttachmentVideoAsset(ctx.activeThreadEnvironmentId, {
            id: file.id,
            name: file.name,
            mimeType: file.mimeType,
          }),
    [ctx.activeThreadEnvironmentId, file.downloadable, file.id, file.mimeType, file.name],
  );
  const resource = asset?.resource ?? null;
  const assetUrl = useAssetUrlState(ctx.activeThreadEnvironmentId, resource);
  const refreshAssetUrl = useAssetUrlRefresh(ctx.activeThreadEnvironmentId, resource);
  const src = assetUrl._tag === "Success" ? assetUrl.url : (file.previewUrl ?? null);

  if (asset === null && src === null) {
    return (
      <div className="flex aspect-[4/3] w-full items-center justify-center rounded-lg border border-border/80 bg-black px-2 py-3 text-center text-2xs text-white/70">
        {name}
      </div>
    );
  }

  return (
    <MediaVideoPlayer
      src={src}
      sourceFailed={
        file.previewUrl === undefined && resource !== null && assetUrl._tag === "Failure"
      }
      label={name}
      preload="visible"
      onOpen={() => {
        const preview = buildAttachmentVideoPreview(ctx.activeThreadEnvironmentId, file);
        if (preview) ctx.onImageExpand(preview);
      }}
      className="block aspect-[4/3] w-full"
      videoClassName="aspect-auto size-full rounded-lg border border-border/80"
      stateClassName="aspect-auto min-h-full rounded-lg border border-border/80 bg-black text-white"
      onRetry={asset ? refreshAssetUrl : undefined}
      actionsSource={asset ? { kind: "video", name: file.name, src, asset } : undefined}
    />
  );
}

// Screen readers skim a transcript by heading, so every message announces its
// author as one. The thread title in ChatHeader is the <h1>; headings written
// inside a message are exposed below this level. Visually hidden and excluded
// from selection so sighted users and copied text are unaffected.
const MESSAGE_HEADING_LEVEL = 2;

function MessageAuthorHeading({ children }: { children: string }) {
  return <h2 className="sr-only select-none">{children}</h2>;
}

function DiscordUserIdentity() {
  const image = useDiscordProfile();
  if (hasCloudPublicConfig()) return <DiscordAccountIdentity />;
  return <DiscordIdentity name="You" image={image ?? undefined} />;
}

function DiscordAccountIdentity() {
  const { user } = useUser();
  const image = useDiscordProfile();
  return (
    <DiscordIdentity
      name={user?.fullName || user?.username || "You"}
      image={image ?? user?.imageUrl}
    />
  );
}

function DiscordIdentity({
  name,
  image,
  provider,
  app = false,
  mascot,
}: {
  mascot?: ReturnType<typeof discordAvatarIdentity>;
  name: string;
  image?: string | undefined;
  provider?: ServerProvider | undefined;
  app?: boolean;
}) {
  const [failedImage, setFailedImage] = useState<string | null>(null);
  return (
    <>
      <span data-dc-message-avatar aria-hidden="true">
        {image && failedImage !== image ? (
          <img src={image} alt="" onError={() => setFailedImage(image)} />
        ) : mascot || provider || app ? (
          <HarnessMascot
            driver={mascot?.driver ?? provider?.driver ?? "acpRegistry"}
            agentId={mascot?.agentId}
            state="idle"
            size={40}
            still
          />
        ) : (
          name.charAt(0).toUpperCase()
        )}
      </span>
      <span data-dc-message-author>{name}</span>
      {app ? <span data-dc-app-tag>APP</span> : null}
    </>
  );
}

/** Discord opens an empty channel with its name, bottom-aligned above the composer. */
function DiscordChannelWelcome({
  threadRef,
  paddingBottom,
}: {
  threadRef: ScopedThreadRef | null;
  paddingBottom: number;
}) {
  const title = useThreadShell(threadRef)?.title.trim() || "new chat";
  return (
    <div data-dc-welcome style={{ paddingBottom }}>
      <span data-dc-welcome-icon aria-hidden="true">
        <HashIcon size={42} />
      </span>
      <h3>Welcome to #{title}!</h3>
      <p>This is the start of the #{title} chat. Send a message to get the agent going.</p>
    </div>
  );
}

/** A message's time, with its day once that is over. */
function DayAwareTime({ at, format }: { at: string; format: TimestampFormat }) {
  return formatDayAwareTimestamp(at, format, useTodayStartMs());
}

function MessageTimestampTooltip({
  createdAt,
  runId,
}: {
  createdAt: string;
  runId?: RunId | null | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const { byRunId } = use(TimelineGenerationCtx);
  const duration = completedTimelineRunDuration(ctx.runs.find((run) => run.id === runId));
  const rate = runId == null ? undefined : formatGenerationRate(byRunId.get(runId));
  return (
    <>
      <time dateTime={createdAt}>
        {formatChatTimestampTooltip(createdAt, ctx.timestampFormat, true)}
      </time>
      {duration !== null ? (
        <p>
          Turn took {formatDuration(duration)}
          {rate === undefined ? null : ` · ${rate}`}
        </p>
      ) : null}
    </>
  );
}

function DiscordTimestamp({
  createdAt,
  grouped,
  runId,
}: {
  createdAt: string;
  grouped: boolean;
  runId?: RunId | null | undefined;
}) {
  const todayStartMs = useTodayStartMs();
  return (
    <Tooltip>
      <TooltipTrigger
        render={<time dateTime={createdAt} data-dc-gutter-time={grouped || undefined} />}
      >
        {grouped
          ? new Date(createdAt).toLocaleTimeString(undefined, {
              hour: "numeric",
              minute: "2-digit",
            })
          : discordMessageTimestamp(createdAt, new Date(todayStartMs))}
      </TooltipTrigger>
      <TooltipPopup>
        <MessageTimestampTooltip createdAt={createdAt} runId={runId} />
      </TooltipPopup>
    </Tooltip>
  );
}

function DiscordAssistantIdentity({ runId }: { runId: RunId | null | undefined }) {
  const ctx = use(TimelineRowCtx);
  const config = useAtomValue(
    serverEnvironment.configValueAtom(ctx.threadRef?.environmentId ?? null),
  );
  const run = ctx.runs.find((run) => run.id === runId) ?? ctx.runs.at(-1);
  const provider = ctx.providerStatuses.find(
    (provider) => provider.instanceId === run?.providerInstanceId,
  );
  return (
    <DiscordIdentity
      name={provider ? resolveProviderInstanceDisplayName(provider) : "Agent"}
      provider={provider}
      mascot={discordAvatarIdentity({
        driver: provider?.driver,
        instanceId: provider?.instanceId,
        model: run?.modelSelection.model,
        agentId: harnessMascotAgentId(
          provider?.driver,
          provider ? config?.settings.providerInstances[provider.instanceId]?.config : null,
        ),
      })}
      app
    />
  );
}

function DiscordMessageHeader({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  // A grouped assistant reply still shows its author and uses the gutter for the avatar.
  const timeOnly = row.groupedMessage === true && row.message.role !== "assistant";
  const timestamp = (
    <DiscordTimestamp createdAt={row.createdAt} grouped={timeOnly} runId={row.message.runId} />
  );
  if (timeOnly) return timestamp;
  return (
    <div data-dc-message-header>
      {row.message.role === "assistant" ? (
        <DiscordAssistantIdentity runId={row.message.runId} />
      ) : resolveUserMessagePresentation(row.message).attribution === "agent" ? (
        <DiscordIdentity name="Another agent" app />
      ) : (
        <DiscordUserIdentity />
      )}
      {timestamp}
    </div>
  );
}

function workEntryFailed(entry: WorkLogEntry): boolean {
  return entry.tone === "error" || workEntryDisplayIndicatesToolFailure(entry);
}

function workRowFailed(row: TimelineRow): boolean {
  if (row.kind === "work") return row.groupedEntries.some(workEntryFailed);
  if (row.kind === "work-live") return workEntryFailed(row.entry);
  return row.kind === "work-toggle" && row.hasFailure;
}

/** Agent work that opens a group gets the agent's header, as a bot's message would. */
function DiscordActivityHeader({ row }: { row: TimelineRow }) {
  return (
    <div data-dc-message-header>
      <DiscordAssistantIdentity runId={agentActivityRunId(row) ?? null} />
      {row.createdAt ? <DiscordTimestamp createdAt={row.createdAt} grouped={false} /> : null}
    </div>
  );
}

function DiscordQuoteButton({
  message,
  onBeforeQuote,
}: {
  message: ChatMessage;
  onBeforeQuote?: (() => void) | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label="Quote response"
      onClick={(event) => {
        onBeforeQuote?.();
        const source = event.currentTarget
          .closest("[data-timeline-row-id]")
          ?.querySelector<HTMLElement>("[data-assistant-citation-source]");
        const viewport = source?.closest<HTMLElement>("[data-assistant-citation-viewport]");
        const selection = window.getSelection();
        if (!source || !viewport || !selection || !ctx.threadRef) return;
        const range = document.createRange();
        range.selectNodeContents(source);
        selection.removeAllRanges();
        selection.addRange(range);
        const captured = captureAssistantTextSelection(viewport, selection);
        selection.removeAllRanges();
        if (!captured) return;
        const selector =
          captured.selector.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH
            ? createAssistantTextSelector(
                captured.selector.text,
                0,
                ASSISTANT_CITATION_MAX_TEXT_LENGTH,
              )
            : captured.selector;
        const quoteRange = selector ? resolveAssistantCitationRange(source, selector) : null;
        if (!selector || !quoteRange) return;
        ctx.onCiteAssistantText?.(
          { version: 1, ...ctx.threadRef, messageId: message.id, ...selector },
          { source, range: quoteRange, viewport },
        );
      }}
    >
      <MessageCircleReplyIcon className="size-4" />
    </Button>
  );
}

/** "Low → Extra High" or "Opus 5.5 → Sonnet 5.5 Medium" above a message that switched them. */
function UserModelSwitchDivider({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const item = row.projectedItem?.item;
  const modelSwitch = item?.type === "user_message" ? item.modelSwitch : undefined;
  return modelSwitch === undefined ? null : (
    <ModelSwitchRow providers={ctx.providerStatuses} modelSwitch={modelSwitch} />
  );
}

/** A notice between rules; an Antigravity cut notice carries a toggle that shows the cut text inside the row. */
function NoticeDividerRow({
  rowId,
  label,
  cutText,
}: {
  rowId: string;
  label: string;
  cutText: string | undefined;
}) {
  const { onToggleWorkEntry, workGroupViewState } = use(TimelineRowCtx);
  const [open, setOpen] = usePersistentDisclosure(
    workGroupViewState.expandedEntries,
    `cut-text:${rowId}`,
  );
  if (cutText === undefined) {
    return (
      <div
        role="separator"
        className="my-3 border-y py-3 text-center text-xs text-muted-foreground"
      >
        {label}
      </div>
    );
  }
  return (
    <div className="my-3 border-y py-3 text-center text-xs text-muted-foreground">
      <p>
        {label}{" "}
        <button
          type="button"
          aria-expanded={open}
          className="cursor-pointer underline decoration-muted-foreground/40 underline-offset-2 hover:text-foreground hover:decoration-current focus-visible:text-foreground focus-visible:decoration-current focus-visible:outline-none"
          onClick={() => {
            onToggleWorkEntry(rowId, open);
            setOpen(!open);
          }}
        >
          {open ? "Hide cut text" : "Show cut text"}
        </button>
      </p>
      {open ? (
        <pre className="mt-3 max-h-60 cursor-text overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/40 p-3 text-left font-mono text-(length:--font-size-code,var(--text-2xs)) leading-relaxed select-text">
          {cutText}
        </pre>
      ) : null}
    </div>
  );
}

function WakeHeader({
  row,
  botNote,
}: {
  row: Extract<TimelineRow, { kind: "work" }>;
  botNote: boolean;
}) {
  const ctx = use(TimelineRowCtx);
  const entry = row.groupedEntries.length === 1 ? row.groupedEntries[0] : undefined;
  const item = entry?.projectedItem?.item ?? entry?.structuredPayload;
  if (!entry || item?.type !== "notification") return null;
  const stamp = botNote ? null : notificationWakeStamp(item, ctx.runs, entry.createdAt);
  return (
    <>
      {item.modelSwitch && (
        <ModelSwitchRow providers={ctx.providerStatuses} modelSwitch={item.modelSwitch} />
      )}
      {stamp ? (
        // px-1 starts the label on the timeline's text edge, like "Worked for", not the cards'.
        <div className="flex items-center gap-2 px-1 pt-2 pb-1 text-xs font-medium text-muted-foreground">
          <span>{stamp.label}</span>
          <TimelineRowTimestamp
            createdAt={stamp.at}
            timestampFormat={ctx.timestampFormat}
            alwaysVisible
          />
        </div>
      ) : null}
    </>
  );
}

/** The run of a lone wake notification row, the shape a bot's wake takes in its chat. */
function botWakeRowRunId(row: Extract<TimelineRow, { kind: "work" }>): string | null {
  const entry = row.groupedEntries.length === 1 ? row.groupedEntries[0] : undefined;
  const item = entry?.structuredPayload;
  return item?.type === "notification" && item.source.kind === "monitor"
    ? (entry?.runId ?? null)
    : null;
}

/** A bot's wake reads as the notes that woke it; a wake whose note is not loaded keeps its row. */
function BotWakeTimelineRow({
  row,
  runId,
}: {
  row: Extract<TimelineRow, { kind: "work" }>;
  runId: string;
}) {
  const ctx = use(TimelineRowCtx);
  const items = use(BotWakeNotesCtx).get(runId);
  if (items === undefined) {
    return (
      <WorkLogBlock continues={row.continuesWorkLog} failed={ctx.discord && workRowFailed(row)}>
        <WorkGroupSection
          anchorKey={row.id}
          groupedEntries={row.groupedEntries}
          isExpandedToolGroup={row.isExpandedToolGroup}
          displayLabel={row.displayLabel}
        />
      </WorkLogBlock>
    );
  }
  return (
    <div className="pb-3">
      <BotInboundNotes
        environmentId={ctx.activeThreadEnvironmentId}
        items={items}
        onOpenThread={ctx.onOpenThread}
      />
    </div>
  );
}

/** In a bot's chat, a note from SSHCode or another chat reads as a note, not as the user. */
function BotUserTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const note = useMemo(() => botInboundNote(row.message.text), [row.message.text]);
  return note === null ? (
    <UserTimelineRow row={row} />
  ) : (
    <BotInboundNotes
      environmentId={ctx.activeThreadEnvironmentId}
      items={note}
      onOpenThread={ctx.onOpenThread}
    />
  );
}

function UserTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const label = usePrivacyLabel();
  const ctx = use(TimelineRowCtx);
  const { onImageExpand, onFileOpen, onFileDownload, activeThreadEnvironmentId } = ctx;
  const senderThreadId = row.message.senderThreadId;
  const resources = useMemo(
    () => selectMessageImageResources(row.message.attachments),
    [row.message.attachments],
  );
  const previewUrls = useAssetUrls(ctx.activeThreadEnvironmentId, resources);
  const [projectPreviews] = useState(createMessageAttachmentPreviewProjector);
  const messageWithPreviews = useMemo(() => {
    const urlsById = new Map(
      resources.flatMap((resource, index) => {
        const url = previewUrls[index];
        return url ? [[resource.attachmentId, url] as const] : [];
      }),
    );
    return projectPreviews(row.message, (attachment) => urlsById.get(attachment.id));
  }, [previewUrls, projectPreviews, resources, row.message]);
  // The attachment union has an open member, so guards (not literal type
  // comparisons) split it. Unknown types render as inert rows below the files.
  const userImages = useMemo(
    () => (messageWithPreviews.attachments ?? []).filter(isImageAttachment),
    [messageWithPreviews.attachments],
  );
  const userFiles = useMemo(
    () => (row.message.attachments ?? []).filter(isFileAttachment),
    [row.message.attachments],
  );
  const userVideos = userFiles.filter(isVideoAttachment);
  const otherUserFiles = userFiles.filter((file) => !isVideoAttachment(file));
  const unknownAttachments = (row.message.attachments ?? []).filter(
    (attachment) => !isImageAttachment(attachment) && !isFileAttachment(attachment),
  );
  const userMessage = resolveUserMessagePresentation(row.message);
  const resolvedContext = useMemo(
    () => resolveUserMessageContext({ ...row.message, text: userMessage.text }),
    [row.message, userMessage.text],
  );
  const cardBubble = cardReplyUserBubbleText({
    text: resolvedContext.text,
    context: row.message.context,
  });
  const hasVisibleBody = cardBubble.displayText.trim().length > 0;
  const previewImages = useMemo(
    () => userImages.filter((image) => image.name.startsWith("preview-annotation-")),
    [userImages],
  );
  const annotationRecordIds = useMemo(
    () =>
      resolvedContext.records
        .filter((record) => record.kind === "preview-annotation")
        .map((record) => record.contextId),
    [resolvedContext.records],
  );
  // A crop shows behind its annotation's chip. One that was saved and attached again by itself
  // has the same name but no annotation, and is a picture like any other.
  const annotationImageIds = useMemo(
    () =>
      new Set(
        resolvedContext.records.flatMap((entry) => {
          const record = asKnownContextRecord(entry);
          if (record?.kind !== "preview-annotation") return [];
          const image = resolvePreviewAnnotationImage({
            record,
            recordsById: resolvedContext.recordsById,
            userImages,
            previewImages,
            annotationRecordIds,
          });
          return image === null ? [] : [image.id];
        }),
      ),
    [
      resolvedContext.records,
      resolvedContext.recordsById,
      userImages,
      previewImages,
      annotationRecordIds,
    ],
  );
  const revertTurnCount = row.revertTurnCount;
  // A file with a chip in the prose needs no standalone row. Media is the exception: the
  // thumbnail is the only way to actually see it, so it shows whether or not it has a chip.
  const chippedIds = chippedAttachmentIds(resolvedContext.text, resolvedContext.records);
  const regularImages = userImages.filter((image) => !annotationImageIds.has(image.id));
  const singleImageAttachment =
    regularImages.length === 1 &&
    userVideos.length === 0 &&
    regularImages[0]?.source?.kind !== "snap-shot";
  const unchippedFiles = otherUserFiles.filter((file) => !chippedIds.has(file.id));
  // Chips read as their labels outside a draft, so a shared link carries the prose alone.
  const plainText = useMemo(
    () => replaceComposerContextReferences(resolvedContext.text, (reference) => reference.label),
    [resolvedContext.text],
  );
  const promptLink = useMemo(() => promptLinkFor(plainText), [plainText]);
  const contextClipboardFragment =
    resolvedContext.records.length === 0
      ? null
      : encodeComposerContextFragment({
          version: 1,
          source: {
            environmentId: ctx.activeThreadEnvironmentId,
            ...(ctx.threadRef ? { threadId: ctx.threadRef.threadId } : {}),
            messageId: row.message.id,
          },
          records: resolvedContext.records,
        });
  // Chips inside the selection copy as their links (data-markdown-copy); the structured
  // fragment rides beside so a paste into a draft brings the payloads along. Only records
  // for chips that are actually inside the selection travel, so copying prose next to an
  // image never starts importing that image somewhere else.
  const onBodyCopyCapture = (event: React.ClipboardEvent<HTMLDivElement>) => {
    if (resolvedContext.records.length === 0 || !event.clipboardData) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) return;
    const copiedMarkdown: string[] = [];
    for (let index = 0; index < selection.rangeCount; index += 1) {
      const container = document.createElement("div");
      container.appendChild(selection.getRangeAt(index).cloneContents());
      for (const element of container.querySelectorAll("[data-markdown-copy]")) {
        copiedMarkdown.push(element.getAttribute("data-markdown-copy") ?? "");
      }
    }
    const fragment = selectedMessageContextFragment({
      markdown: copiedMarkdown.join("\n"),
      records: resolvedContext.records,
      environmentId: ctx.activeThreadEnvironmentId,
      ...(ctx.threadRef ? { threadId: ctx.threadRef.threadId } : {}),
      messageId: row.message.id,
    });
    if (!fragment) return;
    // Claim the copy: without preventDefault the browser default overwrites the
    // custom MIME type. The default content must then be written back explicitly.
    const payload = chatMarkdownClipboardPayload(selection);
    event.preventDefault();
    event.clipboardData.setData("text/plain", payload?.text ?? selection.toString());
    if (payload) {
      event.clipboardData.setData(
        "text/html",
        encodeComposerContextClipboardHtml(payload.text, fragment, payload.html),
      );
    }
    event.clipboardData.setData(COMPOSER_CONTEXT_CLIPBOARD_MIME, fragment);
  };
  const onAttachmentMenu = useCallback<AttachmentMenuHandler>(
    (event, attachment, onOpen) =>
      showAttachmentMenu(event, activeThreadEnvironmentId, attachment, {
        onOpen,
        ...(attachment.type === "file" ? { onSave: () => onFileDownload(attachment) } : {}),
      }),
    [activeThreadEnvironmentId, onFileDownload],
  );
  const renderContextReference = useCallback(
    (reference: ChatMarkdownContextReference) => {
      const record = asKnownContextRecord(resolvedContext.recordsById.get(reference.contextId));
      // Structured annotations point at the image record, which in turn points at the persisted
      // attachment. Filename and order are compatibility fallbacks for legacy messages only.
      const annotationImage =
        record?.kind === "preview-annotation"
          ? resolvePreviewAnnotationImage({
              record,
              recordsById: resolvedContext.recordsById,
              userImages,
              previewImages,
              annotationRecordIds,
            })
          : null;
      const attachment =
        record?.kind === "image"
          ? (userImages.find((image) => image.id === record.attachmentId) ?? null)
          : record?.kind === "file"
            ? // A legacy file chip can name a picture already shown in the image grid.
              (row.message.attachments?.find(
                (file): file is ChatFileAttachment =>
                  file.type === "file" && file.id === record.attachmentId,
              ) ?? null)
            : null;
      return (
        <span
          data-thread-find-ignore
          data-thread-find-attachment={
            reference.kind === "file" || reference.kind === "image" ? reference.label : undefined
          }
        >
          <UserMessageContextReferenceChip
            reference={reference}
            record={record}
            annotationImage={annotationImage}
            attachment={attachment}
            onExpandImage={(image) => {
              const preview = buildExpandedImagePreview(
                userImages,
                image.id,
                ctx.activeThreadEnvironmentId,
              );
              if (preview) onImageExpand(preview);
            }}
            onOpenFile={onFileOpen}
            onAttachmentMenu={onAttachmentMenu}
            onExpandVideo={(file) => {
              const preview = buildAttachmentVideoPreview(ctx.activeThreadEnvironmentId, file);
              if (preview) onImageExpand(preview);
            }}
          />
        </span>
      );
    },
    [
      resolvedContext.recordsById,
      userImages,
      row.message.attachments,
      previewImages,
      annotationRecordIds,
      onImageExpand,
      onFileOpen,
      onAttachmentMenu,
      ctx.activeThreadEnvironmentId,
    ],
  );
  // Agent-to-agent messages fold to one tool-style row so they don't crowd the chat.
  const isAgentMessage = userMessage.attribution === "agent";
  const isBrief = isAgentMessage && ctx.briefMessageId === row.message.id;
  const [agentMessageOpen, setAgentMessageOpen] = usePersistentDisclosure(
    ctx.workGroupViewState.expandedEntries,
    `folded-message:${row.id}`,
  );
  // Find opens a folded message when it selects a match inside it.
  const openAgentMessage = useCallback(() => setAgentMessageOpen(true), [setAgentMessageOpen]);
  const agentMessageRevealRef = useFindRevealRef(openAgentMessage);
  // A new sidebar or palette selection can target the same row twice before the tint clears.
  const questionAnswer = row.message.questionAnswer;
  const isAnswer = questionAnswer !== undefined || row.message.id.startsWith("async-answer:");
  const searchJump =
    (isAnswer || isAgentMessage) && ctx.searchJump?.rowId === row.id ? ctx.searchJump : null;
  useLayoutEffect(() => {
    if (searchJump) openAgentMessage();
  }, [searchJump, openAgentMessage]);
  const intent = userMessageIntent(row.message);
  const status = userMessageDeliveryStatus(row.projectedItem?.item.status);
  // Stop can cancel a steer after it reached the provider but before a read receipt.
  const deliveryStatus =
    status === "cancelled" && intent?.label === "Steer" ? "Agent may have missed this" : status;
  const broadcastLine = broadcastSentLine(row.message.id);

  const content = (
    <>
      <MessageAuthorHeading>{isAgentMessage ? "Another agent" : "You"}</MessageAuthorHeading>
      {(regularImages.length > 0 || userVideos.length > 0) && (
        // A lone image shows whole at a readable size; several share a grid
        // of cropped tiles that open the full set in the lightbox.
        <div
          className={cn(
            (hasVisibleBody || unchippedFiles.length > 0 || unknownAttachments.length > 0) &&
              "mb-2",
            // Size the grid before the first image loads. Otherwise its intrinsic
            // width changes the height of every row while reading the last reply.
            singleImageAttachment ? "max-w-full" : "grid w-[28rem] max-w-full grid-cols-2 gap-2",
          )}
        >
          {regularImages.map((image) => (
            <div
              key={image.id}
              className={cn(
                "bg-background/70",
                image.source?.kind === "snap-shot" && image.previewUrl
                  ? cn(SNAP_SHOT_ATTACHMENT_FRAME_CLASS, "col-span-2")
                  : singleImageAttachment
                    ? "w-fit overflow-hidden rounded-lg border border-border/80"
                    : "aspect-[4/3] overflow-hidden rounded-lg border border-border/80",
              )}
            >
              {image.previewUrl ? (
                <MessageImageActions
                  source={timelineImageActionsSource(image, ctx.activeThreadEnvironmentId)}
                >
                  <button
                    type="button"
                    className={cn(
                      "block cursor-zoom-in",
                      !singleImageAttachment && "h-full w-full",
                    )}
                    aria-label={`Preview ${label("File", image.name, image.name)}`}
                    onClick={() => {
                      const preview = buildExpandedImagePreview(
                        regularImages,
                        image.id,
                        ctx.activeThreadEnvironmentId,
                      );
                      if (!preview) return;
                      ctx.onImageExpand(preview);
                    }}
                  >
                    <img
                      loading={singleImageAttachment ? undefined : "lazy"}
                      src={image.previewUrl}
                      alt={label("File", image.name, image.name)}
                      className={
                        singleImageAttachment
                          ? "block h-auto max-h-[min(40rem,75vh)] w-auto max-w-full"
                          : "block size-full object-cover"
                      }
                    />
                  </button>
                </MessageImageActions>
              ) : (
                <div className="flex min-h-[72px] items-center justify-center px-2 py-3 text-center text-2xs text-muted-foreground">
                  {label("File", image.name, image.name)}
                </div>
              )}
              {image.previewUrl && image.source?.kind === "snap-shot" ? (
                <SnapShotAttachmentDetails source={image.source} />
              ) : null}
            </div>
          ))}
          {userVideos.map((file) => (
            <UserVideoAttachment key={file.id} file={file} />
          ))}
        </div>
      )}
      {unchippedFiles.length > 0 || unknownAttachments.length > 0 ? (
        <div className={cn("flex flex-col gap-1", hasVisibleBody && "mb-2")}>
          {unchippedFiles.map((file) => {
            const fileIdentity = (
              <>
                <PierreEntryIcon pathValue={file.name} kind="file" theme={ctx.resolvedTheme} />
                <span className="min-w-0 flex-1 truncate">
                  {label("File", file.name, file.name)}
                </span>
              </>
            );
            if (file.downloadable !== false) {
              return (
                <div key={file.id} className="flex min-w-0 items-center gap-1">
                  <button
                    type="button"
                    aria-label={`Preview ${label("File", file.name, file.name)}`}
                    {...fileDragProps({
                      environmentId: activeThreadEnvironmentId,
                      attachment: file,
                    })}
                    onClick={() => ctx.onFileOpen(file)}
                    onContextMenu={(event) =>
                      onAttachmentMenu(event, file, () => ctx.onFileOpen(file))
                    }
                    className="focus-visible:ring-ring/70 flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-1 text-left text-sm hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-none"
                  >
                    {fileIdentity}
                    <EyeIcon className="size-4 shrink-0" />
                  </button>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          aria-label={`Download ${label("File", file.name, file.name)}`}
                          onClick={() => ctx.onFileDownload(file)}
                        />
                      }
                    >
                      <DownloadIcon />
                    </TooltipTrigger>
                    <TooltipPopup side="top">
                      Download {label("File", file.name, file.name)}
                    </TooltipPopup>
                  </Tooltip>
                </div>
              );
            }

            return (
              <div key={file.id} className="flex min-w-0 items-center gap-2 py-1 text-sm">
                {fileIdentity}
              </div>
            );
          })}
          {unknownAttachments.map((attachment) => (
            <div key={attachment.id} className="flex min-w-0 items-center gap-2 py-1 text-sm">
              <PierreEntryIcon pathValue={attachment.name} kind="file" theme={ctx.resolvedTheme} />
              <span className="min-w-0 flex-1 truncate">
                {label("File", attachment.name, attachment.name)}
              </span>
            </div>
          ))}
        </div>
      ) : null}
      {hasVisibleBody ? (
        <div onCopyCapture={onBodyCopyCapture}>
          {cardBubble.fromCard ? (
            <div className="flex items-center gap-1.5 text-sm leading-relaxed">
              <span
                role="img"
                aria-label="From card"
                className="inline-flex text-message-foreground/70"
              >
                <CardReplyGlyph />
              </span>
              <span className="min-w-0 break-words">{cardBubble.displayText}</span>
            </div>
          ) : (
            <CollapsibleUserMessageBody
              entryId={row.id}
              text={resolvedContext.text}
              plainValues={isAgentMessage}
              brief={isBrief}
              renderContextReference={renderContextReference}
              skills={ctx.skills}
              markdownCwd={ctx.markdownCwd}
            />
          )}
        </div>
      ) : null}
    </>
  );
  const bubble = <UserMessageBubble>{content}</UserMessageBubble>;
  const footer = (
    <div
      data-message-actions="user"
      data-markdown-copy=""
      className={cn(
        "flex w-full max-w-[80%] items-center pe-1 text-xs tabular-nums opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover:opacity-100",
        isAgentMessage ? "justify-start" : "justify-end",
      )}
    >
      <div className="flex shrink-0 items-center gap-2">
        <Tooltip>
          <TooltipTrigger render={<p className="text-muted-foreground text-xs tabular-nums" />}>
            <DayAwareTime at={row.message.createdAt} format={ctx.timestampFormat} />
          </TooltipTrigger>
          <TooltipPopup>
            <MessageTimestampTooltip createdAt={row.message.createdAt} runId={row.message.runId} />
          </TooltipPopup>
        </Tooltip>
        <div className="flex items-center gap-0.5">
          {typeof revertTurnCount === "number" && (
            <RevertUserMessageButton turnCount={revertTurnCount} messageId={row.message.id} />
          )}
          {hasVisibleBody && (
            <MessageCopyButton
              // Structured paste needs the canonical links to retain their positions.
              text={contextClipboardFragment ? resolvedContext.text : plainText}
              {...(contextClipboardFragment
                ? {
                    extraFlavors: { [COMPOSER_CONTEXT_CLIPBOARD_MIME]: contextClipboardFragment },
                  }
                : {})}
              variant="ghost"
            />
          )}
          {promptLink !== null && (
            <MessageCopyButton
              text={promptLink}
              label="Copy prompt link"
              icon={LinkIconNode}
              variant="ghost"
            />
          )}
        </div>
      </div>
    </div>
  );

  // An `ask_user` answer folds the same way, to a row that opens on the question and answer.
  if (isAnswer) {
    const finding = use(MarkdownFindContext);
    return (
      <div data-question-answer={agentMessageOpen ? "expanded" : "collapsed"}>
        <AnsweredQuestionRow
          answer={questionAnswer}
          changed={row.message.answerChanged === true}
          text={row.message.text}
          createdAt={row.message.createdAt}
          expanded={agentMessageOpen}
          onToggle={() => {
            ctx.onToggleWorkEntry(row.id, agentMessageOpen);
            setAgentMessageOpen(!agentMessageOpen);
          }}
        />
        {agentMessageOpen || finding ? (
          <div ref={agentMessageRevealRef} data-thread-find-text="true" hidden={!agentMessageOpen}>
            {questionAnswer !== undefined ? (
              <QuestionAnswerHistory answer={questionAnswer} />
            ) : (
              <div className="ms-7 mt-2" onClick={stopRowToggle}>
                <ChatMarkdown
                  text={row.message.text}
                  cwd={ctx.markdownCwd}
                  threadRef={ctx.threadRef ?? undefined}
                  lineBreaks
                  writtenListNumbers
                  parseRawHtml={false}
                  skills={ctx.skills}
                  onImageExpand={ctx.onImageExpand}
                  className="text-muted-foreground"
                />
              </div>
            )}
          </div>
        ) : null}
      </div>
    );
  }

  if (isBrief) {
    return (
      <SubagentBrief
        sender={
          senderThreadId === undefined || senderThreadId === ctx.parentThreadId
            ? null
            : { threadId: senderThreadId, label: row.message.senderLabel }
        }
        copyText={plainText}
        createdAt={row.message.createdAt}
      >
        {content}
      </SubagentBrief>
    );
  }

  if (isAgentMessage) {
    return (
      <div data-agent-message={agentMessageOpen ? "expanded" : "collapsed"}>
        <AgentMessageRow
          preview={agentMessagePreview(plainText)}
          senderThreadId={senderThreadId}
          senderLabel={row.message.senderLabel}
          linkedPeer={row.message.linkedPeer}
          steer={intent?.label === "Steer"}
          deliveryStatus={deliveryStatus}
          createdAt={row.message.createdAt}
          expanded={agentMessageOpen}
          onToggle={() => {
            ctx.onToggleWorkEntry(row.id, agentMessageOpen);
            setAgentMessageOpen(!agentMessageOpen);
          }}
        />
        {/* Kept mounted while hidden so find still searches the folded text. */}
        <div ref={agentMessageRevealRef} hidden={!agentMessageOpen}>
          <div className="group ms-7 flex flex-col items-start gap-1 pt-1">
            {bubble}
            {footer}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="group flex flex-col items-end gap-1" data-user-message-content>
      {userMessage.attribution === "automation" ? (
        <p
          className="me-1 text-2xs text-muted-foreground"
          data-user-message-attribution="automation"
        >
          {userMessage.scheduledTaskId ? (
            <Link
              to="/settings/scheduled-tasks"
              search={{
                environmentId: ctx.activeThreadEnvironmentId,
                taskId: userMessage.scheduledTaskId,
              }}
              className="rounded-sm hover:text-muted-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
            >
              Sent by a scheduled task
            </Link>
          ) : (
            "Sent by a scheduled task"
          )}
        </p>
      ) : userMessage.attribution === "t3code" ? (
        <p className="me-1 text-2xs text-muted-foreground" data-user-message-attribution="t3code">
          Sent by SSHCode
        </p>
      ) : null}
      {intent ? (
        <UserMessageIntentMarker intent={intent} inputIntent={row.message.inputIntent} />
      ) : null}
      {bubble}
      {deliveryStatus ? (
        <div className="me-1 flex items-center gap-1.5">
          <DeliveryStatusChip status={deliveryStatus} />
        </div>
      ) : null}
      {broadcastLine === null ? null : (
        <p className="me-1 text-2xs text-muted-foreground" data-broadcast-count>
          {broadcastLine}
        </p>
      )}
      {ctx.steerWait?.messageId === row.message.id ? (
        <SteerWaitLine wait={ctx.steerWait} onSendNow={ctx.onSendSteerNow} />
      ) : null}
      {ctx.autoModelNote?.messageId === row.message.id ? (
        <p className="me-1 text-2xs text-muted-foreground" data-auto-model-note>
          {ctx.autoModelNote.text}
        </p>
      ) : null}
      {footer}
    </div>
  );
}

/**
 * Under a steer the agent hasn't read: what it waits behind and for how long.
 * Claude can move the running calls to the background to read the steer now.
 */
function SteerWaitLine({
  wait,
  onSendNow,
}: {
  readonly wait: SteerWait;
  readonly onSendNow: ((toolItemIds: ReadonlyArray<TurnItemId>) => Promise<void>) | null;
}) {
  const [nowMs, setNowMs] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  useEffect(() => {
    const tick = () => setNowMs(Date.now());
    const firstTick = window.setTimeout(tick, 0);
    const stopClock = everySecond(tick);
    return () => {
      window.clearTimeout(firstTick);
      stopClock();
    };
  }, []);
  return (
    <div
      className="me-1 flex max-w-full items-center justify-end gap-2 text-xs text-muted-foreground"
      data-steer-wait
    >
      <span className="min-w-0 truncate">
        Waiting for{" "}
        {wait.isCommand ? (
          <code className="font-mono text-foreground/80">{wait.label}</code>
        ) : (
          wait.label
        )}{" "}
        to finish
        {nowMs !== null ? (
          <>
            {" · "}
            <span className="tabular-nums">{formatSteerWaitElapsed(nowMs - wait.startedAtMs)}</span>
          </>
        ) : null}
      </span>
      {wait.sendNowToolItemIds.length > 0 && onSendNow !== null ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <InlineButton
                tone="muted"
                disabled={sending}
                onClick={() => {
                  setSending(true);
                  void onSendNow(wait.sendNowToolItemIds).finally(() => setSending(false));
                }}
              />
            }
          >
            {sending ? "Sending…" : "Send now"}
          </TooltipTrigger>
          <TooltipPopup side="top">
            {wait.toolCount > 1
              ? "They keep running in the background, and the agent reads your message now."
              : `${wait.isCommand ? "The command" : "It"} keeps running in the background, and the agent reads your message now.`}
          </TooltipPopup>
        </Tooltip>
      ) : null}
    </div>
  );
}

function DeliveryStatusChip({ status }: { status: string }) {
  return (
    <span className="shrink-0 rounded-full border border-destructive/25 bg-destructive/8 px-1.5 py-0.5 text-3xs font-medium text-destructive">
      {status}
    </span>
  );
}

/** What a chat started by an agent was asked to do, at the top of it. */
function SubagentBrief(props: {
  /** Named only when the header does not already say who sent it. */
  readonly sender: { readonly threadId: ThreadId; readonly label: string | undefined } | null;
  readonly copyText: string;
  readonly createdAt: string;
  readonly children: ReactNode;
}) {
  const ctx = use(TimelineRowCtx);
  const { sender } = props;
  const shell = useLinkedThreadShell(
    sender ? scopeThreadRef(ctx.activeThreadEnvironmentId, sender.threadId) : null,
  );
  const privateLabel = usePrivacyLabel();
  const senderTitle =
    sender === null
      ? null
      : sender.label
        ? privateLabel("Chat", sender.label, sender.label)
        : shell?.title.trim() || null;
  return (
    <section
      aria-label="Brief"
      data-subagent-brief
      className="group/timeline-row rounded-xl border border-border/60 px-3.5 pt-2 pb-1.5"
    >
      <div className="mb-1 flex h-6 items-center gap-1.5 text-xs text-muted-foreground">
        <span className="shrink-0 font-medium">Brief</span>
        {sender === null || senderTitle === null ? null : (
          <span className="flex min-w-0 items-center gap-1">
            <span className="shrink-0">from</span>
            <InlineButton tone="muted" onClick={() => ctx.onOpenThread(sender.threadId)}>
              <span className="truncate">{senderTitle}</span>
            </InlineButton>
          </span>
        )}
        <span className="ms-auto flex shrink-0 items-center gap-1">
          <TimelineRowTimestamp createdAt={props.createdAt} timestampFormat={ctx.timestampFormat} />
          <span className="opacity-0 transition-opacity group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:opacity-100 pointer-coarse:opacity-100">
            <MessageCopyButton text={props.copyText} variant="ghost" />
          </span>
        </span>
      </div>
      {props.children}
    </section>
  );
}

/** An agent-sent message folded to a tool-style row; the full message opens beneath it. */
function AgentMessageRow({
  preview,
  senderThreadId,
  senderLabel,
  linkedPeer,
  steer,
  deliveryStatus,
  createdAt,
  expanded,
  onToggle,
}: {
  readonly preview: string;
  readonly senderThreadId: ThreadId | undefined;
  readonly senderLabel?: string | undefined;
  readonly linkedPeer?: ThreadLinkPeer | undefined;
  readonly steer: boolean;
  readonly deliveryStatus: string | null;
  readonly createdAt: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const ctx = use(TimelineRowCtx);
  const sender = useLinkedThreadShell(
    senderThreadId ? scopeThreadRef(ctx.activeThreadEnvironmentId, senderThreadId) : null,
  );
  // The live shell index leaves out archived and deleted threads; those read as "another agent".
  const privateLabel = usePrivacyLabel();
  const senderTitle = senderLabel
    ? privateLabel("Chat", senderLabel, senderLabel)
    : sender?.title.trim() || null;
  const linkedTitle =
    linkedPeer === undefined
      ? ""
      : privateLabel("Chat", senderThreadId ?? linkedPeer.linkId, linkedPeer.title);
  // The header names the lead and opens it.
  const fromLead = senderThreadId !== undefined && senderThreadId === ctx.parentThreadId;
  const heading =
    linkedPeer === undefined
      ? `${steer ? "Steer" : "Message"} from ${fromLead ? "the lead" : (senderTitle ?? "another agent")}`
      : linkedPeer.remote === true
        ? `From “${linkedTitle}” (another computer)`
        : `From “${linkedTitle}”`;
  return (
    <WorkLogRow
      data-agent-message-row
      role="button"
      tabIndex={0}
      aria-expanded={expanded}
      aria-label={preview ? `${heading}: ${preview}` : heading}
      onClick={onToggle}
      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onToggle();
        }
      }}
      icon={
        linkedPeer === undefined ? (
          <BotMessageSquareIcon aria-hidden className="size-4 text-info" />
        ) : (
          <LinkedPeerMascot peer={linkedPeer} />
        )
      }
      label={
        <p className="flex min-w-0 items-baseline gap-1.5 text-sm leading-relaxed">
          <span className="min-w-0 max-w-[60%] shrink-0 truncate font-medium text-foreground/90">
            {heading}
          </span>
          {preview ? (
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{preview}</span>
          ) : null}
        </p>
      }
      trailing={
        <>
          {deliveryStatus ? <DeliveryStatusChip status={deliveryStatus} /> : null}
          {senderThreadId && !fromLead ? (
            <InlineButton
              tone="muted"
              aria-label="Open sending chat"
              onClick={(event) => {
                event.stopPropagation();
                ctx.onOpenThread(senderThreadId);
              }}
              onKeyDown={stopRowToggle}
            >
              Open chat
            </InlineButton>
          ) : null}
          <TimelineRowTimestamp createdAt={createdAt} timestampFormat={ctx.timestampFormat} />
        </>
      }
    />
  );
}

function LinkedPeerMascot({ peer }: { readonly peer: ThreadLinkPeer }) {
  const { activeThreadEnvironmentId } = use(TimelineRowCtx);
  const config = useServerConfig(activeThreadEnvironmentId);
  const provider = config?.providers.find(
    (candidate) => candidate.instanceId === peer.providerInstanceId,
  );
  const driver = provider?.driver ?? peer.providerInstanceId.split(":")[0];
  const agentId = harnessMascotAgentId(
    driver,
    config?.settings.providerInstances[peer.providerInstanceId]?.config,
  );
  return <HarnessMascot driver={driver} agentId={agentId} size={19} still />;
}

/**
 * A click on a card sends the answer at once, so a wrong one needs a way back. Place it after the
 * time, which slides in on hover and would push it away from under the pointer.
 */
function ChangeAnswerButton({ requestId }: { readonly requestId: string }) {
  const { newestAnswerId, onChangeAnswer } = use(TimelineRowCtx);
  if (onChangeAnswer === undefined) return null;
  const button = (
    <InlineButton
      tone="muted"
      aria-label="Change answer"
      onClick={(event) => {
        event.stopPropagation();
        onChangeAnswer(requestId);
      }}
      onKeyDown={stopRowToggle}
    >
      Change
    </InlineButton>
  );
  if (requestId === newestAnswerId) return button;
  return (
    <span className="pointer-events-none absolute opacity-0 group-hover/timeline-row:pointer-events-auto group-hover/timeline-row:static group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:pointer-events-auto group-focus-within/timeline-row:static group-focus-within/timeline-row:opacity-100">
      {button}
    </span>
  );
}

/** The user's answer to an `ask_user` card, folded to a tool-style row. */
function AnsweredQuestionRow({
  answer,
  changed,
  text,
  createdAt,
  expanded,
  onToggle,
}: {
  readonly answer: import("@t3tools/contracts").UserInputAttachmentAnswerPayload | undefined;
  readonly changed: boolean;
  readonly text: string;
  readonly createdAt: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const ctx = use(TimelineRowCtx);
  const questionCount =
    answer === undefined
      ? text.split(/\n{2,}/).filter((block) => block.trim()).length
      : Object.keys(answer.questionTextById ?? answer.answers).length;
  const heading = changed
    ? "Changed answer"
    : questionCount > 1
      ? `Answered ${questionCount} questions`
      : "Answered question";
  const preview = getQuestionAnswerPreview(
    answer !== undefined && hasQuestionAnswer(answer) ? answer : text,
  );
  return (
    <WorkLogRow
      data-question-answer-row
      role="button"
      tabIndex={0}
      aria-expanded={expanded}
      aria-label={preview ? `${heading}: ${preview}` : heading}
      onClick={onToggle}
      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onToggle();
        }
      }}
      icon={<MessageCircleReplyIcon aria-hidden className="size-4 text-icon-muted" />}
      label={
        <p className="flex min-w-0 items-baseline gap-1.5 text-sm leading-relaxed">
          <span className="shrink-0 font-medium text-foreground/90">{heading}</span>
          {preview ? (
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{preview}</span>
          ) : null}
        </p>
      }
      trailing={
        <>
          <TimelineRowTimestamp createdAt={createdAt} timestampFormat={ctx.timestampFormat} />
          {answer === undefined ? null : <ChangeAnswerButton requestId={answer.requestId} />}
        </>
      }
    />
  );
}

function UserMessageIntentMarker({
  intent,
  inputIntent,
}: {
  readonly intent: NonNullable<ReturnType<typeof userMessageIntent>>;
  readonly inputIntent: ChatMessage["inputIntent"];
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            className="me-1 flex items-center justify-end gap-1 text-xs leading-none text-muted-foreground"
            data-user-message-intent={inputIntent}
          />
        }
      >
        {intent.label === "Steer" ? <Redo2Icon aria-hidden="true" className="size-3" /> : null}
        {intent.label}
      </TooltipTrigger>
      <TooltipPopup side="top">{intent.explanation}</TooltipPopup>
    </Tooltip>
  );
}

export function resolvePreviewAnnotationImage(input: {
  record: Extract<KnownComposerContextRecord, { kind: "preview-annotation" }>;
  recordsById: ReadonlyMap<string, ComposerContextRecord>;
  userImages: ReadonlyArray<ChatImageAttachment>;
  previewImages: ReadonlyArray<ChatImageAttachment>;
  annotationRecordIds: ReadonlyArray<string>;
}): ChatImageAttachment | null {
  const screenshotRecord = input.record.screenshotContextId
    ? asKnownContextRecord(input.recordsById.get(input.record.screenshotContextId))
    : undefined;
  return (
    (screenshotRecord?.kind === "image"
      ? input.userImages.find((image) => image.id === screenshotRecord.attachmentId)
      : undefined) ??
    input.previewImages.find(
      (image) => image.name === `preview-annotation-${input.record.annotationId}.png`,
    ) ??
    input.previewImages[input.annotationRecordIds.indexOf(input.record.contextId)] ??
    null
  );
}

function RevertUserMessageButton({
  turnCount,
  messageId,
}: {
  turnCount: number;
  messageId: MessageId;
}) {
  const ctx = use(TimelineRowCtx);
  const activity = use(TimelineRowActivityCtx);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={activity.isRevertingCheckpoint || activity.isWorking}
            onClick={() => ctx.onRevertToTurnCount(turnCount, messageId)}
            aria-label="Edit from here"
          />
        }
      >
        <Undo2Icon className="size-3" />
      </TooltipTrigger>
      <TooltipPopup side="top">Edit from here</TooltipPopup>
    </Tooltip>
  );
}

/**
 * Hover-revealed wall-clock time with a full-date tooltip — the same metadata
 * presentation as message rows, for work entries and turn folds. The parent
 * carries `group/timeline-row`; hover or focus on an existing control reveals
 * the time without adding a tab stop. Hidden timestamps stay outside the row
 * layout. Visibility changes immediately so leaving flow cannot overlap text
 * during a fade-out. Place it before any trailing disclosure control so
 * revealing the time does not move the chevron.
 */
function TimelineRowTimestamp({
  createdAt,
  timestampFormat,
  className,
  alwaysVisible = false,
}: {
  createdAt: string;
  timestampFormat: TimestampFormat;
  className?: string;
  alwaysVisible?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            data-markdown-copy=""
            className={cn(
              "pointer-events-none absolute me-1 shrink-0 whitespace-nowrap rounded-md text-muted-foreground text-xs tabular-nums opacity-0 group-hover/timeline-row:pointer-events-auto group-hover/timeline-row:static group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:pointer-events-auto group-focus-within/timeline-row:static group-focus-within/timeline-row:opacity-100",
              alwaysVisible && "pointer-events-auto static opacity-100",
              className,
            )}
          />
        }
      >
        <DayAwareTime at={createdAt} format={timestampFormat} />
      </TooltipTrigger>
      <TooltipPopup>{formatChatTimestampTooltip(createdAt, timestampFormat, true)}</TooltipPopup>
    </Tooltip>
  );
}

function TurnFoldTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "turn-fold" }> }) {
  const ctx = use(TimelineRowCtx);
  const rate = formatGenerationRate(use(TimelineGenerationCtx).byRunId.get(row.runId));
  const label = rate === undefined ? row.label : `${row.label} · ${rate}`;

  return (
    <div
      data-turn-fold
      className="group/timeline-row relative flex items-center gap-1 border-b border-border/60 pb-2 pe-0.5 pt-1"
    >
      {row.hidesWork ? (
        <button
          type="button"
          aria-expanded={row.expanded}
          data-scroll-anchor-ignore
          onClick={() => ctx.onToggleTurnFold(row.runId, row.expanded)}
          className="flex cursor-pointer select-none items-center gap-1 rounded-md px-1 text-sm leading-relaxed text-muted-foreground tabular-nums transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          <span>{label}</span>
          <MorphIcon className="size-3.5" icon={row.expanded ? ChevronDown : ChevronRight} />
        </button>
      ) : (
        // Nothing to open on a text-only turn: the time alone, no chevron.
        <span className="select-none px-1 text-sm leading-relaxed text-muted-foreground tabular-nums">
          {label}
        </span>
      )}
      <TimelineRowTimestamp
        createdAt={row.createdAt}
        timestampFormat={ctx.timestampFormat}
        className="ms-auto"
      />
    </div>
  );
}

function AttemptFoldTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "attempt-fold" }> }) {
  const ctx = use(TimelineRowCtx);

  return (
    <button
      type="button"
      aria-expanded={row.expanded}
      data-scroll-anchor-ignore
      data-superseded-attempt-id={row.attemptId}
      onClick={() => ctx.onToggleAttemptFold(row.attemptId, row.expanded)}
      className="flex w-full cursor-pointer select-none items-center gap-2 rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-left transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
    >
      <MorphIcon
        className="size-3.5 shrink-0 text-muted-foreground"
        icon={row.expanded ? ChevronDown : ChevronRight}
      />
      <span className="text-xs font-medium text-foreground/80">{row.label}</span>
      <span className="text-2xs text-muted-foreground">Cut off by a steer</span>
    </button>
  );
}

function SteerReplyTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "steer-reply" }> }) {
  const ctx = use(TimelineRowCtx);
  const run = ctx.runs.find((run) => run.id === row.reply.steer.runId);
  const provider = ctx.providerStatuses.find(
    (provider) => provider.instanceId === run?.providerInstanceId,
  );
  return (
    <DiscordSteerReply
      reply={row.reply}
      rowId={row.id}
      live={row.live}
      plain={!ctx.discord}
      environmentId={ctx.threadRef?.environmentId ?? null}
      agent={provider ? resolveProviderInstanceDisplayName(provider) : "agent"}
      header={
        ctx.discord ? (
          <div data-dc-message-header>
            <DiscordAssistantIdentity runId={row.reply.steer.runId} />
            <DiscordTimestamp
              createdAt={row.createdAt}
              grouped={false}
              runId={row.reply.steer.runId}
            />
          </div>
        ) : null
      }
      render={(text) => (
        <ChatMarkdown
          text={text}
          previewMarkdownFences
          isStreaming={row.live}
          cwd={ctx.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          lineBreaks
          plainValues
          skills={ctx.skills}
          headingLevelOffset={MESSAGE_HEADING_LEVEL}
          onImageExpand={ctx.onImageExpand}
        />
      )}
    />
  );
}

function AssistantTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const voiceRun = ctx.runs.find((run) => run.id === row.message.runId);
  const voiceProvider = ctx.providerStatuses.find(
    (provider) => provider.instanceId === voiceRun?.providerInstanceId,
  );
  const voiceAgent = voiceProvider ? resolveProviderInstanceDisplayName(voiceProvider) : "agent";

  return (
    <div className="relative min-w-0 px-1 py-0.5">
      <MessageAuthorHeading>SSHCode</MessageAuthorHeading>
      <CasualAssistantSurface
        active={ctx.casualVoice}
        environmentId={ctx.threadRef?.environmentId ?? null}
        threadId={ctx.threadRef?.threadId ?? null}
        messageId={row.message.id}
        original={row.message.text}
        streaming={Boolean(row.message.streaming)}
        runId={row.message.runId ?? null}
        role={row.showAssistantMeta ? "final" : "update"}
        agent={voiceAgent}
        revealOriginal={ctx.citationRequest?.citation.messageId === row.message.id}
        renderBubble={(text) => (
          <ChatMarkdown
            text={text}
            previewMarkdownFences
            cwd={ctx.markdownCwd}
            threadRef={ctx.threadRef ?? undefined}
            isStreaming={Boolean(row.message.streaming)}
            assetScope={row.message.id}
            // Single line breaks stay, as the Claude and ChatGPT apps show them:
            // post drafts and quoted blocks are written one line per row.
            lineBreaks
            plainValues
            skills={ctx.skills}
            headingLevelOffset={MESSAGE_HEADING_LEVEL}
            onUseArtifactTemplate={undefined}
            onRunShellCommand={undefined}
            onImageExpand={ctx.onImageExpand}
          />
        )}
        renderOriginal={(text) => (
          <AssistantCitationSource
            messageId={row.message.id}
            {...(ctx.threadRef ? { threadRef: ctx.threadRef } : {})}
            itemKey={row.id}
            request={ctx.citationRequest}
            listRef={ctx.listRef}
          >
            <ChatMarkdown
              text={text}
              previewMarkdownFences
              cwd={ctx.markdownCwd}
              threadRef={ctx.threadRef ?? undefined}
              isStreaming={Boolean(row.message.streaming)}
              assetScope={row.message.id}
              // Single line breaks stay, as the Claude and ChatGPT apps show them:
              // post drafts and quoted blocks are written one line per row.
              lineBreaks
              plainValues
              skills={ctx.skills}
              headingLevelOffset={MESSAGE_HEADING_LEVEL}
              onUseArtifactTemplate={ctx.onUseArtifactTemplate}
              onRunShellCommand={ctx.onRunShellCommand}
              onImageExpand={ctx.onImageExpand}
            />
          </AssistantCitationSource>
        )}
        footer={(casual) => (
          <>
            {/* A link still being written would look up half an address. */}
            {row.message.streaming ? null : (
              <XPostEmbeds text={row.message.text} environmentId={ctx.threadRef?.environmentId} />
            )}
            <AssistantChangedFilesSection
              turnSummary={row.assistantTurnDiffSummary}
              routeThreadKey={ctx.routeThreadKey}
              resolvedTheme={ctx.resolvedTheme}
              onOpenTurnDiff={ctx.onOpenTurnDiff}
            />
            {row.showAssistantMeta || ctx.discord ? (
              <AssistantMessageMeta
                className="mt-1.5"
                projectedItem={row.projectedItem}
                message={row.message}
                showCopyButton={ctx.discord || row.showAssistantCopyButton}
                copyStreaming={row.assistantCopyStreaming}
                onBeforeQuote={casual.display ? () => flushSync(casual.show) : undefined}
              />
            ) : null}
          </>
        )}
      />
    </div>
  );
}

function AssistantForkButton({
  projectedItem,
}: {
  readonly projectedItem: NonNullable<Extract<TimelineRow, { kind: "message" }>["projectedItem"]>;
}) {
  const ctx = use(TimelineRowCtx);
  const [busy, setBusy] = useState(false);
  const support = useV2ItemSupport({
    environmentId: ctx.activeThreadEnvironmentId,
    sourceThreadId: projectedItem.sourceThreadId,
    sourceItemId: projectedItem.sourceItemId,
  });
  const canFork = canForkProjectedAssistantItem({
    projectedItem,
    capabilities: support.providerSession?.capabilities,
  });

  if (!canFork || projectedItem.item.runId === null) return null;
  const runId = projectedItem.item.runId;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void ctx
                .onForkFromRun({ sourceThreadId: projectedItem.sourceThreadId, runId })
                .finally(() => setBusy(false));
            }}
            aria-label="Fork from this response"
          />
        }
      >
        <GitForkIcon className={cn("size-3", busy && "motion-safe:animate-pulse")} />
      </TooltipTrigger>
      <TooltipPopup side="top">Fork from this response</TooltipPopup>
    </Tooltip>
  );
}

/** Pins an agent message to the chat's pinned messages, or unpins it. */
function MessagePinButton({ message }: { readonly message: ChatMessage }) {
  const ctx = use(TimelineRowCtx);
  if (ctx.onToggleMessagePin === null) return null;
  const toggle = ctx.onToggleMessagePin;
  const pinned = ctx.pinnedMessageIds.has(message.id);
  const label = pinned ? "Unpin message" : "Pin message";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-pressed={pinned}
            aria-label={label}
            onClick={() => toggle(message.id, !pinned, message.text)}
          />
        }
      >
        <PinIcon className={cn("size-3", pinned && "fill-current text-foreground")} />
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

function AssistantMetaTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "assistant-meta" }>;
}) {
  return (
    <div className="px-1">
      <AssistantMessageMeta
        className="mt-0.5"
        projectedItem={row.projectedItem}
        message={row.message}
        showCopyButton={row.showAssistantCopyButton}
        copyStreaming={row.assistantCopyStreaming}
        alwaysVisible
      />
    </div>
  );
}

function AssistantMessageMeta({
  className,
  projectedItem,
  message,
  showCopyButton,
  copyStreaming,
  alwaysVisible = false,
  onBeforeQuote,
}: {
  className?: string;
  projectedItem?: Extract<TimelineRow, { kind: "message" }>["projectedItem"];
  message: ChatMessage;
  showCopyButton: boolean;
  copyStreaming: boolean;
  alwaysVisible?: boolean;
  onBeforeQuote?: (() => void) | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const unfinished = projectedItem ? unfinishedAnswerLabel(projectedItem.item.status) : null;

  return (
    <div
      data-message-actions="assistant"
      data-markdown-copy=""
      className={cn(
        "flex items-center gap-2 text-xs tabular-nums transition-opacity duration-200",
        alwaysVisible
          ? "opacity-100"
          : "opacity-0 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/assistant:opacity-100",
        className,
      )}
    >
      {unfinished === null ? null : (
        <span className="rounded-full border border-border/70 px-1.5 py-0.5 text-3xs text-muted-foreground">
          {unfinished}
        </span>
      )}
      {ctx.discord && ctx.onCiteAssistantText && ctx.threadRef && message.text.trim() ? (
        <DiscordQuoteButton message={message} onBeforeQuote={onBeforeQuote} />
      ) : null}
      <AssistantCopyButton
        message={message}
        showCopyButton={showCopyButton}
        streaming={copyStreaming}
      />
      {projectedItem?.item.type === "assistant_message" ? (
        <AssistantForkButton projectedItem={projectedItem} />
      ) : null}
      {!message.streaming && message.role === "assistant" ? (
        <MessagePinButton message={message} />
      ) : null}
      {!message.streaming && (
        <Tooltip>
          <TooltipTrigger render={<p className="text-muted-foreground text-xs tabular-nums" />}>
            <DayAwareTime at={message.updatedAt} format={ctx.timestampFormat} />
          </TooltipTrigger>
          <TooltipPopup>
            <MessageTimestampTooltip createdAt={message.updatedAt} runId={message.runId} />
          </TooltipPopup>
        </Tooltip>
      )}
    </div>
  );
}

function AssistantCopyButton({
  message,
  showCopyButton,
  streaming,
}: {
  message: ChatMessage;
  showCopyButton: boolean;
  streaming: boolean;
}) {
  const assistantCopyState = resolveAssistantMessageCopyState({
    text: message.text ?? null,
    showCopyButton,
    streaming,
  });

  if (!assistantCopyState.visible) {
    return null;
  }

  return <MessageCopyButton text={assistantCopyState.text ?? ""} variant="ghost" />;
}

function ProposedPlanTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "proposed-plan" }>;
}) {
  const ctx = use(TimelineRowCtx);

  return (
    <div className="min-w-0 px-1 py-0.5">
      <ProposedPlanCard
        planMarkdown={row.proposedPlan.planMarkdown}
        environmentId={ctx.activeThreadEnvironmentId}
        threadRef={ctx.threadRef ?? undefined}
        cwd={ctx.markdownCwd}
        workspaceRoot={ctx.workspaceRoot}
        entryId={row.id}
        expandedEntries={ctx.workGroupViewState.expandedEntries}
        onToggle={ctx.onToggleWorkEntry}
        findActive={ctx.findActive}
      />
    </div>
  );
}

function AgentCardTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "agent-card" }> }) {
  const ctx = use(TimelineRowCtx);

  if (row.card.state === "streaming" || !row.card.card) {
    return (
      <div className="min-w-0 px-1">
        <AgentCardSkeleton title={row.card.streamingTitle} />
      </div>
    );
  }

  return (
    <div className="min-w-0 px-1">
      <AgentCard
        key={row.itemId}
        itemId={String(row.itemId)}
        card={row.card.card}
        lockedState={row.lockedState}
        environmentId={ctx.activeThreadEnvironmentId}
        threadId={row.sourceThreadId}
        threadRef={ctx.threadRef ?? undefined}
        workspaceRoot={ctx.workspaceRoot}
        resolvedTheme={ctx.resolvedTheme}
        onImageExpand={ctx.onImageExpand}
        onReply={ctx.onSendCardReply}
      />
    </div>
  );
}

function HtmlRenderTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "html-render" }> }) {
  const ctx = use(TimelineRowCtx);
  const { onAppFullscreenChange } = ctx;
  const onFullscreenChange = useCallback(
    (fullscreen: boolean) => onAppFullscreenChange(row.id, fullscreen),
    [onAppFullscreenChange, row.id],
  );

  return (
    <div className="min-w-0 px-1">
      <HtmlRenderFrame
        // A recycled row must not keep another page's frozen frame.
        key={row.htmlRender.attachmentId}
        environmentId={ctx.activeThreadEnvironmentId}
        htmlRender={row.htmlRender}
        threadRef={ctx.threadRef ?? undefined}
        onFullscreenChange={onFullscreenChange}
      />
    </div>
  );
}

function McpAppTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "mcp-app" }> }) {
  const ctx = use(TimelineRowCtx);
  const { awaitingUser } = use(TimelineRowActivityCtx);

  return (
    <div className="min-w-0 px-1">
      <McpAppFrame
        // A recycled row must not keep another app's live document.
        key={row.mcpApp.attachmentId}
        environmentId={ctx.activeThreadEnvironmentId}
        threadId={row.sourceThreadId}
        conversationThreadId={ctx.threadRef?.threadId ?? row.sourceThreadId}
        itemId={row.itemId}
        revision={row.revision}
        app={row.mcpApp}
        onSendMessage={ctx.onSendAppMessage}
        awaitingUser={awaitingUser}
        onFullscreenChange={(fullscreen) => ctx.onAppFullscreenChange(row.id, fullscreen)}
      />
    </div>
  );
}

function V2EventTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "event" }> }) {
  const ctx = use(TimelineRowCtx);
  const { item, visibility } = row.projectedItem;
  if (item.type === "subagent" && row.subagents !== undefined && row.subagents.length > 1) {
    // A pair stays as its two cards; a burst folds under one row.
    return row.subagents.length >= SUBAGENT_GROUP_MIN_SIZE ? (
      <V2SubagentGroup key={row.id} row={row} />
    ) : (
      row.subagents.map(({ item: member, visibility }) =>
        member.type === "subagent" ? (
          <V2SubagentMember
            key={member.id}
            item={member}
            inherited={visibility === "inherited"}
            createdAt={row.createdAt}
            layout="card"
          />
        ) : null,
      )
    );
  }
  if (item.type === "secret_request") {
    return (
      <div data-discord-embed>
        <SecretRequestCard
          environmentId={ctx.activeThreadEnvironmentId}
          item={item}
          visibility={visibility}
        />
      </div>
    );
  }
  if (isV2LifecycleItem(item)) {
    return (
      <V2LifecycleRow
        environmentId={ctx.activeThreadEnvironmentId}
        item={item}
        inherited={visibility === "inherited"}
        stopReason={row.stopReason}
        stopForAccountMove={row.stopForAccountMove === true}
        resourceSummary={row.resourceSummary}
        createdAt={row.createdAt}
        timestampFormat={ctx.timestampFormat}
        providerStatuses={ctx.providerStatuses}
        runs={ctx.runs}
        onOpenThread={ctx.onOpenThread}
        renderSubagentImages={renderGeneratedImages}
      />
    );
  }
  return null;
}

/**
 * One elapsed span for the whole group: first launch to last settle, ticking
 * while any member works. A settled member without a completion time leaves
 * the end unknown, so the span is withheld rather than cut short.
 */
function subagentGroupTiming(
  agents: ReadonlyArray<{
    status: OrchestrationV2TurnItem["status"];
    startedAt: DateTime.Utc | null;
    completedAt: DateTime.Utc | null;
  }>,
) {
  let startMs: number | null = null;
  let endMs: number | null = null;
  let endUnknown = false;
  for (const agent of agents) {
    if (agent.startedAt) {
      const ms = DateTime.toEpochMillis(agent.startedAt);
      startMs = startMs === null ? ms : Math.min(startMs, ms);
    }
    if (agent.completedAt) {
      const ms = DateTime.toEpochMillis(agent.completedAt);
      endMs = endMs === null ? ms : Math.max(endMs, ms);
    } else {
      endUnknown = true;
    }
  }
  const live = agents.some(
    ({ status }) => status === "pending" || status === "running" || status === "waiting",
  );
  return {
    status: live ? ("running" as const) : ("completed" as const),
    startedAt: startMs === null ? null : new Date(startMs).toISOString(),
    completedAt: live || endUnknown || endMs === null ? null : new Date(endMs).toISOString(),
  };
}

type SubagentTurnItem = Extract<OrchestrationV2TurnItem, { type: "subagent" }>;

/** One subagent of a burst: a card for a pair and for painted pictures, a line in a team. */
function V2SubagentMember({
  item,
  inherited,
  createdAt,
  layout,
  onOpenThread,
}: {
  item: SubagentTurnItem;
  inherited: boolean;
  createdAt: string;
  layout: "card" | "line";
  onOpenThread?: (threadId: ThreadId) => void;
}) {
  const ctx = use(TimelineRowCtx);
  return (
    <V2LifecycleRow
      environmentId={ctx.activeThreadEnvironmentId}
      item={item}
      inherited={inherited}
      createdAt={createdAt}
      timestampFormat={ctx.timestampFormat}
      providerStatuses={ctx.providerStatuses}
      runs={ctx.runs}
      onOpenThread={onOpenThread ?? ctx.onOpenThread}
      renderSubagentImages={renderGeneratedImages}
      subagentLayout={layout}
    />
  );
}

/** An opened team lists this many before the rest wait behind one row. */
const SUBAGENT_TEAM_SHOWN = 24;

const teamRoster = (projection: OrchestrationV2ThreadProjection) => projection.subagents;

/** A settled member's share of the group's compact progress mark, by outcome. */
const SUBAGENT_GROUP_PROGRESS: ReadonlyArray<{
  readonly states: ReadonlyArray<SubagentGroupState>;
  readonly className: string;
}> = [
  { states: ["done"], className: "bg-muted-foreground/60" },
  { states: ["failed"], className: "bg-destructive" },
  { states: ["stopped", "idle"], className: "bg-muted-foreground/30" },
];

/**
 * A burst of sibling subagents as one plain row: the team mark, what the
 * members share in their titles (or the titles), counts by current state and how
 * many have settled. It opens to one line per member; those that wait on the owner
 * or failed keep their line under the row while it is folded.
 */
const V2SubagentGroup = memo(function V2SubagentGroup({
  row,
}: {
  row: Extract<TimelineRow, { kind: "event" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const groupId = `subagent-group:${row.id}`;
  const [expanded, setExpanded] = useState(() =>
    ctx.workGroupViewState.expandedEntries.has(groupId),
  );
  const members = (row.subagents ?? [row.projectedItem]).flatMap(({ item }) =>
    item.type === "subagent" ? [item] : [],
  );
  const inherited = row.projectedItem.visibility === "inherited";
  const parentRef = inherited
    ? null
    : scopeThreadRef(ctx.activeThreadEnvironmentId, row.projectedItem.item.threadId);
  const liveAgents = useThreadProjectionPart(parentRef, teamRoster) ?? undefined;
  const phases = useAtomValue(environmentSummaries.shownPhasesAtom);
  const needingYou = subagentChatsNeedingYou(useChildThreadInputs(parentRef));
  const agents = members.map((item) => {
    // A retry continues the row that failed. A follow-up to one that finished has its own row
    // further down, and this one keeps the result it had.
    const own = findProjectedSubagent(liveAgents, item.subagentId);
    const live =
      (own?.status ?? item.status) === "completed"
        ? own
        : findLatestProjectedSubagent(liveAgents, item.subagentId, item.childThreadId);
    const pause = live === undefined ? item.usageLimitPause : live.usageLimitPause;
    const effectiveStatus =
      live?.childActivity?.status ?? live?.status ?? item.childActivity?.status ?? item.status;
    const status = pause ? "idle" : effectiveStatus;
    const state = subagentGroupState(
      status,
      !inherited &&
        status !== "completed" &&
        item.childThreadId !== null &&
        needingYou.has(item.childThreadId),
      pause,
    );
    const shownItem =
      live !== undefined && (live.id !== item.subagentId || live.childActivity !== undefined)
        ? {
            ...item,
            subagentId: live.id,
            status: effectiveStatus,
            result: live.childActivity?.result ?? live.result,
            progress: live.progress,
            startedAt: live.startedAt,
            completedAt: live.completedAt,
            usageLimitPause: live.usageLimitPause,
          }
        : item;
    return {
      item: shownItem,
      childThreadId: shownItem.childThreadId,
      remote: live?.remote,
      away:
        state === "working" &&
        subagentAwayLabel(
          status,
          phases.get(live?.remote?.environmentId ?? ctx.activeThreadEnvironmentId),
        ) !== null,
      status,
      state,
      model: live?.model ?? live?.modelSelection?.model,
      paints: live?.nativeType === IMAGE_GENERATOR_NATIVE_TYPE,
      startedAt: live?.startedAt ?? item.startedAt,
      completedAt: live?.completedAt ?? item.completedAt,
      keepsShown: subagentGroupKeepsShown(state),
    };
  });
  const summary = summarizeSubagentGroup(agents);
  const allShownId = `${groupId}:all`;
  const [showAll, setShowAll] = useState(() =>
    ctx.workGroupViewState.expandedEntries.has(allShownId),
  );
  // Find in chat opens the team for the member it goes to, like it opens a folded turn.
  const find = use(ThreadFindTimelineContext);
  const foundId = find?.activeFindMatch?.entryId;
  const foundIndex =
    foundId === undefined ? -1 : members.findIndex((member) => member.id === foundId);
  // Open once per navigation so the reader can fold the team while Find stays on that hit.
  const hit = foundIndex < 0 ? null : `${find?.findNavigationId}:${foundId}`;
  const [lastHit, setLastHit] = useState<string | null>(null);
  if (hit !== lastHit) {
    setLastHit(hit);
    if (hit !== null) setExpanded(true);
  }
  if (foundIndex >= SUBAGENT_TEAM_SHOWN && !showAll) setShowAll(true);
  const titles = usePrivacyMode()
    ? null
    : members.map((item) => formatSubagentDisplayTitle(item.title ?? "Subagent"));
  // Once open, each title has its own row. Only keep a shared name above them.
  const name = titles && (subagentGroupName(titles) ?? (expanded ? null : titles.join(", ")));
  const countLabel = `${members.length} subagents`;
  const needsYou = summary.tally["needs-you"] > 0;
  const working = summary.tally.working > 0;
  const folded = !expanded;
  // A few over the limit are quicker to show than to hide.
  const limit =
    showAll || agents.length <= SUBAGENT_TEAM_SHOWN + 4 ? agents.length : SUBAGENT_TEAM_SHOWN;
  // Opening the group must keep every question, pause and failure visible in its original order.
  const shown = agents.filter(({ keepsShown }, index) => keepsShown || (!folded && index < limit));
  const openMember = (threadId: ThreadId) => {
    const results = resultRefsAt(ctx.activeThreadEnvironmentId, threadId, agents);
    if (results) ctx.onOpenThread(threadId, results);
    else ctx.onOpenThread(threadId);
  };
  const rows = shown.map(({ item, paints }) => (
    <V2SubagentMember
      key={item.id}
      item={item}
      inherited={inherited}
      createdAt={row.createdAt}
      onOpenThread={openMember}
      layout={paints ? "card" : "line"}
    />
  ));
  const toggleExpanded = (open: boolean) => {
    ctx.onToggleWorkEntry(row.id, expanded);
    if (open) ctx.workGroupViewState.expandedEntries.add(groupId);
    else ctx.workGroupViewState.expandedEntries.delete(groupId);
    setExpanded(open);
  };
  return (
    <WorkLogBlock continues={row.continuesWorkLog}>
      <Collapsible open={expanded} onOpenChange={toggleExpanded} data-subagent-group>
        {/* The card's own box and avatar size, so the mark lines up with the members' avatars. */}
        <CollapsibleTrigger
          aria-label={`${countLabel}${name ? `: ${name}` : ""}, ${summary.label}`}
          className={cn(
            "@container/summary flex w-full min-w-0 items-center gap-3 rounded-xl border border-transparent px-3 py-1.5 text-left transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
            expanded || working || needsYou ? "opacity-100" : "opacity-55",
          )}
        >
          <SubagentTeamRing
            members={agents.map(({ item, state, model, away }) => ({
              model,
              key: item.id,
              driver: item.driver,
              provider: ctx.providerStatuses.find(
                (provider) => provider.instanceId === item.providerInstanceId,
              ),
              settled: away || (state !== "working" && state !== "needs-you"),
            }))}
            working={working}
            needsYou={needsYou}
            // The card's avatars are 28px; the ring's extra 4px hangs evenly over the rule.
            className="-mx-0.5"
          />
          <span
            className={cn(
              "grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5",
              !name && "@min-[26rem]/summary:grid-cols-[auto_minmax(0,1fr)_auto]",
            )}
          >
            <span className="truncate text-xs leading-snug">
              <span className="font-medium text-foreground">{countLabel}</span>
              {name && <span className="text-muted-foreground"> · {name}</span>}
            </span>
            <span
              className={cn(
                "justify-self-end text-2xs text-muted-foreground tabular-nums",
                !name && "@min-[26rem]/summary:order-last",
              )}
            >
              {summary.tally.unreachable === 0 ? (
                <SubagentElapsed agent={subagentGroupTiming(agents)} />
              ) : null}
            </span>
            <span
              className={cn(
                "col-span-2 flex min-w-0 items-center gap-2 text-xs",
                !name && "@min-[26rem]/summary:col-span-1",
              )}
            >
              <span className="min-w-0 flex-1 truncate text-muted-foreground tabular-nums">
                {summary.counts.map(({ state, label }, index) => (
                  <Fragment key={state}>
                    {index > 0 ? <span className="text-muted-foreground/60"> · </span> : null}
                    <span
                      className={cn(
                        state === "needs-you" && "font-medium text-warning-foreground",
                        state === "working" && "text-info-foreground",
                        state === "failed" && "text-destructive",
                      )}
                    >
                      {label}
                    </span>
                  </Fragment>
                ))}
              </span>
              <span
                aria-hidden
                data-subagent-group-progress
                className="flex h-1 w-12 shrink-0 overflow-hidden rounded-full bg-muted"
              >
                {SUBAGENT_GROUP_PROGRESS.map(({ states, className }) => {
                  const count = states.reduce((total, state) => total + summary.tally[state], 0);
                  return count === 0 ? null : (
                    <span
                      key={className}
                      className={className}
                      style={{ width: `${(count / members.length) * 100}%` }}
                    />
                  );
                })}
              </span>
            </span>
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground/55 transition-transform",
              expanded && "rotate-180",
            )}
          />
        </CollapsibleTrigger>
        {/* Virtualized rows must settle before disclosure scroll anchoring resumes. */}
        <CollapsiblePanel animate={false}>
          {folded ? null : (
            <div className="pt-0.5 pb-1">
              {rows}
              {shown.length < agents.length ? (
                <div className="flex h-8.5 items-center ps-13 text-xs">
                  <InlineButton
                    tone="muted"
                    onClick={() => {
                      ctx.onToggleWorkEntry(row.id, false);
                      ctx.workGroupViewState.expandedEntries.add(allShownId);
                      setShowAll(true);
                    }}
                  >
                    Show {agents.length - shown.length} more
                  </InlineButton>
                </div>
              ) : null}
            </div>
          )}
        </CollapsiblePanel>
      </Collapsible>
      {folded && rows.length > 0 ? (
        <div className="pb-1" data-subagent-group-kept>
          {rows}
        </div>
      ) : null}
    </WorkLogBlock>
  );
});

// ---------------------------------------------------------------------------
// Extracted row sections — own their state / store subscriptions so changes
// re-render only the affected row, not the entire list.
// ---------------------------------------------------------------------------

/** Renders standalone activity or one bounded, virtualized expanded tool group. */
const WorkGroupSection = memo(function WorkGroupSection({
  anchorKey,
  disclosureAnchorKey = anchorKey,
  groupedEntries,
  isExpandedToolGroup,
  displayLabel,
}: {
  anchorKey: string;
  disclosureAnchorKey?: string;
  groupedEntries: Extract<MessagesTimelineRow, { kind: "work" }>["groupedEntries"];
  isExpandedToolGroup: boolean;
  displayLabel?: string | undefined;
}) {
  const { workspaceRoot, routeThreadKey, onToggleWorkEntry, discord } = use(TimelineRowCtx);
  const onToggleStandaloneEntry = useCallback(
    (collapsed: boolean) => onToggleWorkEntry(disclosureAnchorKey, collapsed),
    [disclosureAnchorKey, onToggleWorkEntry],
  );
  const nonEmptyEntries = useMemo(
    () =>
      groupedEntries.filter(
        (entry) =>
          (!discord || (entry.itemType !== "reasoning" && entry.tone !== "thinking")) &&
          workEntryIsVisibleInGroup(entry, isExpandedToolGroup),
      ),
    [groupedEntries, isExpandedToolGroup, discord],
  );
  // An expanded group's header shows its pictures already.
  const viewedImagePaths = useMemo(
    () => (isExpandedToolGroup ? [] : workGroupViewedImagePaths(nonEmptyEntries)),
    [isExpandedToolGroup, nonEmptyEntries],
  );
  const outputImages = useMemo(
    () => (isExpandedToolGroup ? [] : workGroupOutputImages(nonEmptyEntries)),
    [isExpandedToolGroup, nonEmptyEntries],
  );

  if (nonEmptyEntries.length === 0) return null;
  if (isExpandedToolGroup && nonEmptyEntries.every((entry) => entry.itemType === "reasoning")) {
    return <ReasoningTraceContent entries={nonEmptyEntries} />;
  }
  if (isExpandedToolGroup) {
    return (
      <ExpandedWorkGroupEntries
        key={`${routeThreadKey}:${anchorKey}`}
        anchorKey={anchorKey}
        disclosureAnchorKey={disclosureAnchorKey}
        entries={nonEmptyEntries}
        workspaceRoot={workspaceRoot}
      />
    );
  }

  return (
    <div role="group" aria-label="Activity">
      {nonEmptyEntries.map((workEntry) => (
        <SimpleWorkEntryRow
          key={workEntry.id}
          workEntry={workEntry}
          workspaceRoot={workspaceRoot}
          // The row was named without knowing the project folder, which a file's path starts from.
          displayLabel={
            displayLabel !== undefined && toolGroupAction(workEntry) === "read"
              ? singleToolCallLabel(workEntry, workspaceRoot)
              : displayLabel
          }
          onToggleEntry={onToggleStandaloneEntry}
        />
      ))}
      {viewedImagePaths.length > 0 ? <WorkViewedImages paths={viewedImagePaths} /> : null}
      {outputImages.length > 0 ? <WorkOutputImages images={outputImages} /> : null}
    </div>
  );
});

// Matches the grouped WorkLog row's min-h-6.
const compactWorkEntryHeight = 24;

function ExpandedWorkGroupEntries({
  anchorKey,
  disclosureAnchorKey,
  entries,
  workspaceRoot,
}: {
  anchorKey: string;
  disclosureAnchorKey: string;
  entries: TimelineWorkEntry[];
  workspaceRoot: string | undefined;
}) {
  const { workGroupViewState: viewState, onToggleWorkEntry } = use(TimelineRowCtx);
  const [initialScrollIndex] = useState(() =>
    resolveWorkGroupScrollIndex(entries, viewState.scrollPositions.get(anchorKey)),
  );
  const [restoringPosition, setRestoringPosition] = useState(initialScrollIndex !== undefined);
  const listRef = useRef<LegendListRef>(null);
  const [expandedContentHeight, setExpandedContentHeight] = useState(0);
  const [fades, setFades] = useState({ top: false, bottom: false, viewportHeight: 0 });
  const [appendState, setAppendState] = useState({ entries, follow: false });
  // Capture the pre-change edge once per incoming array, before new layout
  // metrics arrive. Edge/viewport changes never turn a status update into a follow.
  if (appendState.entries !== entries) {
    setAppendState({
      entries,
      follow:
        fades.viewportHeight > 0 &&
        shouldFollowWorkGroupAppend(appendState.entries, entries, fades.bottom ? Infinity : 0),
    });
  }

  const groupView = useMemo(
    () => ({
      state: viewState,
      onToggleEntry: (collapsed: boolean) => onToggleWorkEntry(disclosureAnchorKey, collapsed),
    }),
    [disclosureAnchorKey, onToggleWorkEntry, viewState],
  );
  const updateScrollFades = useCallback(() => {
    const element = listRef.current?.getScrollableNode();
    if (!element) return;
    const distanceFromEnd = element.scrollHeight - element.clientHeight - element.scrollTop;
    const viewportHeight = element.clientHeight;
    const top = element.scrollTop > 1;
    const bottom = distanceFromEnd > 1;
    setFades((previous) =>
      previous.top === top &&
      previous.bottom === bottom &&
      previous.viewportHeight === viewportHeight
        ? previous
        : { top, bottom, viewportHeight },
    );
  }, []);

  const handleScroll = useCallback(() => {
    const state = listRef.current?.getState();
    const position = state && resolveWorkGroupScrollAnchor(state);
    if (position) {
      viewState.scrollPositions.set(anchorKey, {
        entryId: position.rowId,
        offset: position.offsetWithinRow,
      });
    }
    updateScrollFades();
  }, [anchorKey, updateScrollFades, viewState]);

  const handleLoad = useCallback(() => {
    const list = listRef.current;
    const element = list?.getScrollableNode();
    if (initialScrollIndex && list && element) {
      // Bootstrap can report the restored target before the DOM has applied it.
      // Reconcile once at load, before releasing the measured anchor row.
      const offset = Math.max(
        0,
        Math.min(list.getState().scroll, element.scrollHeight - element.clientHeight),
      );
      if (Math.abs(element.scrollTop - offset) > 1) {
        void list.scrollToOffset({ offset, animated: false });
      }
    }
    setRestoringPosition(false);
  }, [initialScrollIndex]);

  useLayoutEffect(() => {
    const element = listRef.current?.getScrollableNode();
    if (!element) return;
    updateScrollFades();
    const content = element.firstElementChild;
    return observeResize(content ? [element, content] : element, updateScrollFades);
  }, [updateScrollFades]);

  const renderEntry = useCallback(
    ({ item }: { item: TimelineWorkEntry }) => (
      <SimpleWorkEntryRow key={item.id} workEntry={item} workspaceRoot={workspaceRoot} />
    ),
    [workspaceRoot],
  );

  const updateExpandedContentHeight = useCallback(() => {
    const state = listRef.current?.getState();
    let height = 0;
    for (const entryId of viewState.expandedEntries) {
      if (state?.indexByKey(entryId) === undefined) continue;
      // Each open row adds room for its details, including while scrolled out of view.
      height += Math.max(
        0,
        (state.sizes.get(entryId) ?? compactWorkEntryHeight) - compactWorkEntryHeight,
      );
    }
    setExpandedContentHeight(height);
  }, [viewState]);

  useLayoutEffect(updateExpandedContentHeight, [entries, updateExpandedContentHeight]);

  return (
    <WorkGroupViewCtx value={groupView}>
      <WorkLogList virtualized>
        <LegendList
          ref={listRef}
          data={entries}
          extraData={workspaceRoot}
          keyExtractor={workEntryKey}
          renderItem={renderEntry}
          estimatedItemSize={compactWorkEntryHeight}
          drawDistance={240}
          recycleItems
          {...(initialScrollIndex ? { initialScrollIndex } : {})}
          maintainScrollAtEnd={
            appendState.follow ? { animated: false, on: { dataChange: true } } : false
          }
          maintainScrollAtEndThreshold={1 / Math.max(1, fades.viewportHeight)}
          // Measure the restored row even when an intra-row offset puts its
          // estimated bounds outside the list's small bootstrap render window.
          {...(restoringPosition && initialScrollIndex
            ? { alwaysRender: { indices: [initialScrollIndex.index] } }
            : {})}
          maintainVisibleContentPosition
          onLoad={handleLoad}
          onScroll={handleScroll}
          onLayout={updateScrollFades}
          onItemSizeChanged={updateExpandedContentHeight}
          tabIndex={0}
          role="region"
          aria-label="Tool calls"
          data-tool-group-scroll
          style={{ maxHeight: `calc(min(18rem, 50dvh) + ${expandedContentHeight}px)` }}
          className={cn(
            "scrollbar-gutter-stable scroll-py-6 overflow-x-hidden rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
            getVirtualizedScrollFadeClassName(fades),
          )}
        />
      </WorkLogList>
    </WorkGroupViewCtx>
  );
}

const workEntryKey = (entry: TimelineWorkEntry) => entry.id;

export const failedToolIconClassName = "text-tool-error-icon/40";

/** Image icons cannot take a currentColor tint, so failed rows get a trailing x. */
function toolIconAcceptsTint(toolIcon: ToolActivityIcon | undefined): boolean {
  return toolIcon === undefined;
}

/** The shell and minute clock subscriptions live only in the open tooltip. */
function WorkStatusDetail({ threadRef }: { readonly threadRef: ScopedThreadRef | null }) {
  const shell = useThreadShell(threadRef);
  const now = useNowMinuteMs();
  const lines = shell && workStatusLines(shell.source, now);
  return lines?.length
    ? lines.map((line) => <p key={line}>{line}</p>)
    : "Waiting for a progress update";
}

function SendingLabel({ attachments }: { attachments: ReadonlyArray<ChatAttachment> }) {
  const percent = useAttachmentUploadStore(({ uploadsByImageId }) => {
    const progress = sentFilesProgress(attachments, uploadsByImageId);
    return progress === null ? null : formatAttachmentUploadProgress(progress);
  });
  return percent === null ? (
    <span role="status">Sending…</span>
  ) : (
    <>
      <span role="status">Uploading</span> <span className="tabular-nums">{percent}</span>
    </>
  );
}

function WorkingTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "working" }> }) {
  const { discord, botChat, threadRef } = use(TimelineRowCtx);
  const {
    isCompacting,
    isPreparingWorktree,
    isSending,
    sendingAttachments,
    backgroundWorktreeSetup,
    mascotState,
    latestRunFailed,
  } = use(TimelineRowActivityCtx);
  // A turn that only waits (a sleep, or other chats) is calm: no working pose or rate.
  // Read before the Discord return so switching the UI mode keeps the hook order.
  const turnWait = useThreadTurnWait(threadRef);
  if (discord)
    return backgroundWorktreeSetup ? (
      <BackgroundWorktreeSetupChip snapshot={backgroundWorktreeSetup} />
    ) : null;
  // One span for every label so the setup-to-working handoff swaps text in
  // place instead of remounting the row.
  // A row on its way out keeps showing the reaction it closes on.
  const shownState = row.leaving ?? mascotState;
  const reacting = shownState === "done" || shownState === "failed";
  const shimmer = !reacting && (isPreparingWorktree || isCompacting);
  const { running: generation, liveProgress } = use(TimelineGenerationCtx);
  const wait = reacting || isPreparingWorktree || isCompacting ? null : turnWait;
  const showsRate =
    !reacting && !isPreparingWorktree && !isCompacting && !isSending && wait === null;
  const label = reacting ? (
    shownState === "done" ? (
      "Done"
    ) : latestRunFailed ? (
      "Failed"
    ) : (
      "Stopped"
    )
  ) : isPreparingWorktree ? (
    "Setting up worktree…"
  ) : isCompacting ? (
    <CompactingLabel />
  ) : isSending ? (
    <SendingLabel attachments={sendingAttachments} />
  ) : wait !== null ? (
    <>
      {turnWaitLabel(wait)}
      <TurnWaitClock wait={wait} prefix=" · " />
    </>
  ) : row.createdAt ? (
    <>
      <Tooltip>
        <TooltipTrigger render={<span className="cursor-help" tabIndex={0} />}>
          Working for <WorkingTimer createdAt={row.createdAt} />
        </TooltipTrigger>
        <TooltipPopup>
          <WorkStatusDetail threadRef={threadRef} />
        </TooltipPopup>
      </Tooltip>
      {showsRate ? <WorkingHeaderTail generation={generation} liveProgress={liveProgress} /> : null}
    </>
  ) : (
    <>
      Working…
      {showsRate ? <WorkingHeaderTail generation={generation} liveProgress={liveProgress} /> : null}
    </>
  );
  return (
    <div
      className={cn(
        "grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
        row.leaving ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr]",
      )}
    >
      <div className="min-h-0 overflow-hidden">
        <div className="border-b border-border/60 pb-2 pt-1">
          <div className="flex h-7 min-w-0 items-center gap-2 px-1 text-sm leading-relaxed text-muted-foreground tabular-nums">
            {/* A bot's own face works in its header instead. */}
            {botChat ? null : (
              <HarnessMascot
                state={reacting ? shownState : wait !== null ? "idle" : "working"}
                size={28}
              />
            )}
            <span
              ref={shimmer ? observeVisibleAnimation : undefined}
              className="relative shrink-0 overflow-hidden whitespace-nowrap"
            >
              {label}
              {shimmer ? <ActivityShimmerOverlay>{label}</ActivityShimmerOverlay> : null}
            </span>
            {backgroundWorktreeSetup ? (
              <BackgroundWorktreeSetupChip snapshot={backgroundWorktreeSetup} />
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Time left once the agent's live progress has an estimate (token use High), else the rate. */
function WorkingHeaderTail(props: {
  readonly generation: OrchestrationV2ProviderTurnGeneration | undefined;
  readonly liveProgress: OrchestrationV2LiveProgress | undefined;
}) {
  const timeLeft = useLiveProgressTimeLeft(props.liveProgress);
  if (timeLeft === null) return <GenerationRateLabel generation={props.generation} />;
  return (
    <LiveProgressTimeWithFinish finish={timeLeft.finish} className="text-muted-foreground">
      {` · ${timeLeft.text}`}
    </LiveProgressTimeWithFinish>
  );
}

/**
 * ` · 84 tok/s` in the working header once a reply of the running turn was
 * timed; the tooltip explains it. The number swaps in place, without motion.
 */
function GenerationRateLabel({
  generation,
}: {
  generation: OrchestrationV2ProviderTurnGeneration | undefined;
}) {
  const rate = formatGenerationRate(generation);
  if (rate === undefined) return null;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="text-muted-foreground tabular-nums" />}>
        {` · ${rate}`}
      </TooltipTrigger>
      <TooltipPopup>
        {generationRateDetails(generation).map((line) => (
          <p key={line}>{line}</p>
        ))}
      </TooltipPopup>
    </Tooltip>
  );
}

/**
 * Trailing chip in the working header while a setup script still runs after
 * the agent started. Opens the stage list and live output in a popover; the
 * chip leaves with the script, so nothing lingers in the timeline.
 */
function BackgroundWorktreeSetupChip({ snapshot }: { snapshot: WorktreeSetupSnapshot }) {
  const ctx = use(TimelineRowCtx);
  const terminalId = snapshot.setupScript?.terminalId ?? null;
  const openTerminal = ctx.onOpenWorktreeSetupTerminal;
  const onOpenTerminal = useMemo(
    () => (openTerminal && terminalId ? () => openTerminal(terminalId) : null),
    [openTerminal, terminalId],
  );
  const scriptName = snapshot.setupScript?.name ?? "Setup script";
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="ghost-muted"
            size="micro"
            className="ml-auto min-w-0 shrink-0"
            aria-label={`${scriptName} is still running. Show setup progress.`}
          />
        }
      >
        <Spinner className="size-3 shrink-0" />
        <span className="truncate">{scriptName}</span>
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="end" width="lg" padding="compact">
        <WorktreeSetupCard
          snapshot={snapshot}
          embedded
          onCancel={null}
          onWorkLocally={null}
          onOpenTerminal={onOpenTerminal}
        />
      </PopoverPopup>
    </Popover>
  );
}

function CompactingLabel() {
  return (
    <span className="inline-flex items-center gap-1.5">
      <Minimize2Icon aria-hidden="true" className="size-3" />
      Compacting…
    </span>
  );
}

// The main clock owns the turn start. A phase starts with the last visible
// change, including tool finishes inside one collapsed group. For projections
// without event times, measure from the first commit of that phase instead.
function liveStatusPhase(
  rows: readonly TimelineRow[],
  entries: readonly TimelineEntry[],
  threadKey: string,
  runId: RunId | null,
  turnStart: string | null,
) {
  const row = rows.findLast(
    (item) => item.kind === "thinking" || (item.kind === "work-live" && item.active),
  );
  const thought = row?.kind === "work-live" && row.entry === row.thought ? row.entry : null;
  const writing = row?.kind === "thinking" && row.writing;
  if (!thought && (row?.kind !== "thinking" || row.runningTool !== undefined)) return null;
  let anchor: string | null = null;
  let since: number | undefined;
  for (let index = entries.length - 1; index >= 0; index--) {
    const item = entries[index]!;
    let time: number | undefined;
    if (item.kind === "message") {
      const message = item.message;
      if (message.runId !== runId) continue;
      if (message.role === "user") {
        if (
          !message.agentWasWaiting &&
          message.inputIntent !== "steer" &&
          message.inputIntent !== "promoted_queued_to_steer"
        )
          break;
        time = Date.parse(message.createdAt);
      } else {
        if (!message.text && !message.attachments?.length) continue;
        const stamp = writing
          ? item.projectedItem?.item.startedAt
          : item.projectedItem?.item.completedAt;
        if (stamp) time = DateTime.toEpochMillis(stamp);
      }
    } else if (item.kind === "work") {
      const work = item.entry;
      if (
        work.runId !== runId ||
        work.tone === "thinking" ||
        work.toolLifecycleStatus === "inProgress"
      )
        continue;
      const end = work.projectedItem?.item.completedAt;
      if (end) time = DateTime.toEpochMillis(end);
    } else if (
      (item.kind === "agent-card" || item.kind === "html-render" || item.kind === "mcp-app") &&
      item.runId === runId
    ) {
      time = Date.parse(item.createdAt);
    } else if (item.kind === "event" && item.projectedItem.item.type === "subagent") {
      // The agent waits for its own subagents, and thinks on once one is done.
      const { runId: subagentRunId, origin, startedAt, completedAt } = item.projectedItem.item;
      if (subagentRunId !== runId || origin !== "provider_native") continue;
      const stamp = completedAt ?? startedAt;
      if (stamp) time = DateTime.toEpochMillis(stamp);
    } else continue;
    if (anchor === null || (time !== undefined && time > (since ?? 0))) {
      anchor = item.id;
      since = time;
    }
    // Parallel commands may complete out of order. Nothing before the most
    // recent reply can make that reply start later.
    if (item.kind === "message" && (writing || !item.message.streaming)) break;
  }
  const thoughtStart = thought?.projectedItem?.item.startedAt;
  if (thoughtStart) since = Math.max(since ?? 0, DateTime.toEpochMillis(thoughtStart));
  // Before the first event the Thinking duration would duplicate Working.
  if (!anchor && !thought && !writing) return null;
  if (since !== undefined && !Number.isFinite(since)) since = undefined;
  if (since !== undefined && turnStart && since <= Date.parse(turnStart)) return null;
  return {
    key: [
      threadKey,
      runId ?? turnStart,
      writing ? "writing" : "thinking",
      thought?.id,
      anchor,
    ].join("\u0000"),
    since,
  };
}

function ThinkingTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "thinking" }> }) {
  const hidden = usePrivacyMode();
  const ctx = use(TimelineRowCtx);
  const { isCompacting, isPreparingWorktree, isSending, liveStatusElapsedMs } =
    use(TimelineRowActivityCtx);
  // Reserve the activity row during setup so the handoff keeps the same height.
  if (isPreparingWorktree || isCompacting || isSending) return <WorkLogRow label="" />;
  const activity =
    row.runningTool !== undefined ? (
      <LiveActivityRow
        label={workLabel(
          row.runningTool,
          privateWorkFileLabel(
            hidden,
            row.runningTool,
            liveWorkEntryLabel(row.runningTool, ctx.workspaceRoot, true),
            ctx.workspaceRoot,
          ),
          ctx.workspaceRoot,
          true,
        )}
        active
        runningTool={row.runningTool}
      />
    ) : (
      <LiveStatusRow label={row.writing ? "Writing" : "Thinking"} elapsedMs={liveStatusElapsedMs} />
    );
  const { groupId } = row;
  if (groupId === undefined) return activity;
  return (
    <button
      type="button"
      className="group/live-work flex min-h-6 w-full max-w-full cursor-pointer items-center rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      aria-expanded={row.expanded === true}
      onClick={() => ctx.onToggleWorkGroup(groupId, row.id)}
    >
      {activity}
    </button>
  );
}

function LiveActivityRow({
  label,
  iconName,
  toolIcon,
  failed = false,
  active = false,
  runningTool,
}: {
  label: ReactNode;
  iconName?: WorkEntryIconName;
  toolIcon?: ToolActivityIcon | undefined;
  failed?: boolean;
  active?: boolean;
  runningTool?: WorkLogEntry | undefined;
}) {
  const shimmer = runningTool !== undefined;
  const animated = active && !failed;
  const showShimmer = animated && shimmer;
  const startedAt = runningTool?.projectedItem?.item.startedAt;
  return (
    <div className="flex min-w-0 max-w-full items-baseline gap-1.5 text-sm leading-relaxed">
      <div
        ref={showShimmer ? observeVisibleAnimation : undefined}
        className="live-tool-shine relative min-h-6 w-fit max-w-full min-w-0 overflow-hidden rounded-md text-sm leading-relaxed"
      >
        <LiveActivityContent
          label={label}
          iconName={iconName}
          toolIcon={toolIcon}
          failed={failed}
          announceFailure={failed}
          active={animated && !shimmer}
        />
        {showShimmer ? (
          <ActivityShimmerOverlay>
            <LiveActivityContent
              label={label}
              iconName={iconName}
              toolIcon={toolIcon}
              highlighted
            />
          </ActivityShimmerOverlay>
        ) : null}
      </div>
      {runningTool && !failed && active ? (
        <ToolElapsed
          serverClockOffsetMs={use(TimelineRowActivityCtx).serverClockOffsetMs}
          startedAtMs={
            startedAt ? DateTime.toEpochMillis(startedAt) : Date.parse(runningTool.createdAt)
          }
        />
      ) : null}
    </div>
  );
}

function LiveActivityContent({
  label,
  iconName,
  toolIcon,
  failed = false,
  announceFailure = false,
  active = false,
  highlighted = false,
}: {
  label: ReactNode;
  iconName: WorkEntryIconName | undefined;
  toolIcon?: ToolActivityIcon | undefined;
  failed?: boolean;
  announceFailure?: boolean;
  active?: boolean;
  highlighted?: boolean;
}) {
  const showTrailingFailureMark =
    failed && iconName !== undefined && !toolIconAcceptsTint(toolIcon);

  return (
    <WorkLogRow
      icon={
        iconName ? (
          <span
            className={cn(
              "flex size-4 items-center justify-center",
              failed
                ? failedToolIconClassName
                : highlighted
                  ? "text-foreground"
                  : "text-icon-muted",
            )}
            role={announceFailure ? "img" : undefined}
            aria-label={announceFailure ? "Tool call failed" : undefined}
          >
            <ToolActivityIconView
              icon={toolIcon}
              fallbackName={iconName}
              className="block size-4 shrink-0 stroke-2"
              muted={!highlighted}
            />
          </span>
        ) : null
      }
      label={
        <LiveToolLabel active={active} className={highlighted ? "text-foreground" : undefined}>
          {label}
        </LiveToolLabel>
      }
      trailing={
        showTrailingFailureMark ? (
          <XIcon aria-hidden className={cn("size-3 shrink-0", failedToolIconClassName)} />
        ) : null
      }
    />
  );
}

/** The thread a `t3_thread_read` call targets, titled from live shell state so renames show. */
function useThreadReadTarget(entry: TimelineWorkEntry, environmentId: EnvironmentId) {
  const rawThreadId = threadReadTargetId(entry);
  const threadId = rawThreadId === null ? null : ThreadId.make(rawThreadId);
  const shell = useLinkedThreadShell(threadId ? scopeThreadRef(environmentId, threadId) : null);
  const title = threadReadTargetTitle(shell);
  const privateLabel = usePrivacyLabel();
  return threadId && title ? { threadId, title: privateLabel("Chat", threadId, title) } : null;
}

function threadReadLabel(label: string, target: ReturnType<typeof useThreadReadTarget>) {
  const prefix = target && threadReadLabelPrefix(label);
  return prefix ? { ...target, prefix, text: `${prefix} “${target.title}”` } : null;
}

/** Only settled rows link the title; the live row is itself a button. */
function ThreadReadLabel({
  label,
  environmentId,
  linked,
}: {
  label: NonNullable<ReturnType<typeof threadReadLabel>>;
  environmentId: EnvironmentId;
  linked: boolean;
}) {
  return (
    <span className="flex min-w-0">
      <span className="shrink-0">{label.prefix} “</span>
      {linked ? (
        <Link
          to="/$environmentId/$threadId"
          params={{ environmentId, threadId: label.threadId }}
          className="min-w-0 truncate rounded-sm text-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          onClick={stopRowToggle}
          onKeyDown={stopRowToggle}
        >
          {label.title}
        </Link>
      ) : (
        <span className="min-w-0 truncate">{label.title}</span>
      )}
      <span className="shrink-0">”</span>
    </span>
  );
}

// Browser Find cannot cross flex items. Give it and screen readers the full
// label in one run of text, with the visual layout excluded from both.
function workLabel(
  entry: WorkLogEntry,
  label: string,
  workspaceRoot: string | undefined,
  running = false,
) {
  const file = workEntryFileLabel(entry, label, workspaceRoot);
  const text = running ? runningToolStatusLabel(label) : label;
  if (!file) return text;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span className="relative inline-flex w-full items-baseline align-bottom" />}
      >
        <span className="absolute inset-0 truncate text-transparent forced-color-adjust-none">
          {text}
        </span>
        <span aria-hidden="true" inert className="inline-flex min-w-0 w-full items-baseline">
          {file.prefix ? <span className="shrink-0 pe-1">{file.prefix}</span> : null}
          <span
            dir="rtl"
            className="order-last ml-3 min-w-0 flex-1 truncate text-right text-xs text-muted-foreground"
          >
            <bdi dir="ltr">{file.folder}</bdi>
          </span>
          <span className="inline-flex min-w-0 font-medium">
            <MiddleTruncate value={file.name} showTitle={false} />
          </span>
          {file.suffix ? <span className="shrink-0 ps-1">{file.suffix}</span> : null}
          {running ? <span className="shrink-0">…</span> : null}
        </span>
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

function LiveWorkEntryTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "work-live" }> }) {
  const ctx = use(TimelineRowCtx);
  const threadTarget = useThreadReadTarget(row.entry, ctx.activeThreadEnvironmentId);
  const questionHeading = row.entry.questionAnswer
    ? getQuestionTextPreview(row.entry.questionAnswer)
    : "";
  const hidden = usePrivacyMode();
  const label =
    questionHeading ||
    privateWorkFileLabel(
      hidden,
      row.entry,
      liveWorkEntryLabel(row.entry, ctx.workspaceRoot, row.active),
      ctx.workspaceRoot,
    );
  const threadLabel = threadReadLabel(label, threadTarget);

  const failed = workEntryDisplayIndicatesToolFailure(row.entry);
  // The expanded group already lists the thought, so the preview steps aside.
  const thoughtLine =
    !ctx.discord && row.thought && !row.expanded
      ? row.thought.liveThought
        ? latestThoughtParagraph(row.thought.detail ?? "")
        : liveThoughtLine(row.thought.detail ?? "")
      : "";
  // While the thought itself streams, the status line just says Thinking.
  const thoughtIsStatus = thoughtLine !== "" && row.entry === row.thought;
  const viewedImagePaths = useMemo(
    () => workGroupViewedImagePaths(row.groupedEntries),
    [row.groupedEntries],
  );
  const outputImages = useMemo(
    () => workGroupOutputImages(row.groupedEntries),
    [row.groupedEntries],
  );
  const imageNotices = useMemo(
    () => workGroupImageNotices(row.groupedEntries),
    [row.groupedEntries],
  );

  return (
    <>
      <CasualWorkStatus
        environmentId={ctx.threadRef?.environmentId ?? null}
        threadId={ctx.threadRef?.threadId ?? null}
        runId={agentActivityRunId(row) ?? null}
        active={ctx.casualVoice}
      />
      <button
        type="button"
        className={cn(
          "group/live-work flex w-full max-w-full cursor-pointer rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          thoughtLine ? "flex-col items-start" : "min-h-6 items-center",
        )}
        aria-label={
          failed
            ? `${thoughtLine ? `${thoughtLine} ` : ""}${threadLabel?.text ?? label}, tool call failed`
            : undefined
        }
        aria-expanded={row.expanded}
        onClick={() => ctx.onToggleWorkGroup(row.groupId, row.id)}
      >
        {thoughtLine ? (
          // The latest thought's first sentence sits above the status line as an
          // ordinary work-log row, so a finding never hides behind the next tool call.
          <WorkLogRow
            icon={
              <span className="flex size-4 items-center justify-center text-icon-muted">
                <ToolActivityIconView
                  icon={undefined}
                  fallbackName="brain"
                  className="block size-4 shrink-0 stroke-2"
                  muted
                />
              </span>
            }
            label={<span className="line-clamp-4">{thoughtLine}</span>}
            wrapLabel
          />
        ) : null}
        {thoughtIsStatus && row.active ? (
          <LiveStatusRow
            label="Thinking"
            elapsedMs={use(TimelineRowActivityCtx).liveStatusElapsedMs}
          />
        ) : (
          <LiveActivityRow
            label={
              thoughtIsStatus ? (
                "Thought"
              ) : row.entry.questionAnswer && hasQuestionAnswer(row.entry.questionAnswer) ? (
                <span className="flex min-w-0 gap-1.5">
                  <span className="min-w-0 truncate">{label}</span>
                  <span className="min-w-0 truncate text-foreground">
                    {getQuestionAnswerPreview(row.entry.questionAnswer)}
                  </span>
                </span>
              ) : row.entry.itemType === "reasoning" ? (
                <ReactMarkdown
                  remarkPlugins={[
                    [remarkGfm, { singleTilde: false }],
                    remarkKeepWindowsPaths,
                    [remarkThoughtPreview, row.active ? "Thinking" : "Thought"],
                  ]}
                >
                  {thoughtLabelSource(row.entry.detail ?? label)}
                </ReactMarkdown>
              ) : row.shimmer ? (
                workLabel(row.entry, label, ctx.workspaceRoot, true)
              ) : threadLabel ? (
                <ThreadReadLabel
                  label={threadLabel}
                  environmentId={ctx.activeThreadEnvironmentId}
                  linked={false}
                />
              ) : (
                workLabel(row.entry, label, ctx.workspaceRoot)
              )
            }
            iconName={workEntryIconName(row.entry)}
            toolIcon={row.entry.toolIcon ?? row.entry.toolSource?.icon}
            failed={failed}
            active={row.active}
            runningTool={row.shimmer ? row.entry : undefined}
          />
        )}
      </button>
      {viewedImagePaths.length > 0 ? <WorkViewedImages paths={viewedImagePaths} /> : null}
      {outputImages.length > 0 ? <WorkOutputImages images={outputImages} /> : null}
      {imageNotices.length > 0 ? <WorkImageNotices notices={imageNotices} /> : null}
    </>
  );
}

export function toolGroupSummaryIconName(
  kind: Extract<TimelineRow, { kind: "work-toggle" }>["summaryKind"],
): WorkEntryIconName {
  switch (kind) {
    case "pull-request":
    case "link-pr":
    case "unlink-pr":
    case "list-prs":
    case "watch-pr":
    case "unwatch-pr":
      return "pull-request";
    case "read":
      return "eye";
    case "edit":
      return "square-pen";
    case "command":
      return "terminal";
    case "thread-create":
      return "t3-code";
    case "browser":
      return "browser";
    case "computer":
      return "computer";
    case "x":
      return "x-logo";
    case "device":
      return "device";
    case "search":
      return "globe";
    case "code-search":
      return "search";
    case "other":
      return "wrench";
    case "dynamic-tool":
      return "hammer";
    case "reasoning":
      return "brain";
    case "agent-tool":
      return "bot";
    case "tone-tool":
      return "zap";
    case "update":
    case "mixed":
      return "hammer";
  }
}

function WorkGroupToggleTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "work-toggle" }>;
}) {
  const ctx = use(TimelineRowCtx);
  return (
    <>
      <CasualWorkStatus
        environmentId={ctx.threadRef?.environmentId ?? null}
        threadId={ctx.threadRef?.threadId ?? null}
        runId={agentActivityRunId(row) ?? null}
        active={ctx.casualVoice}
      />
      <WorkGroupHeader
        label={row.summary}
        iconName={
          row.summaryToolIcon ?? row.toolSurface ?? toolGroupSummaryIconName(row.summaryKind)
        }
        toolIcon={row.toolIcon}
        failed={row.hasFailure}
        expanded={row.expanded}
        createdAt={row.createdAt}
        timestampFormat={ctx.timestampFormat}
        onToggle={() => ctx.onToggleWorkGroup(row.groupId, row.id)}
      />
      {row.viewedImagePaths ? <WorkViewedImages paths={row.viewedImagePaths} /> : null}
      {row.outputImages ? <WorkOutputImages images={row.outputImages} /> : null}
      {row.imageNotices ? <WorkImageNotices notices={row.imageNotices} /> : null}
    </>
  );
}

function WorkImageNotices({ notices }: { notices: ReadonlyArray<string> }) {
  return notices.map((notice) => (
    <p key={notice} className="ms-7 my-1 text-sm text-muted-foreground">
      {notice}
    </p>
  ));
}

function WorkOutputImages({
  images,
}: {
  images: NonNullable<Extract<TimelineRow, { kind: "work-toggle" }>["outputImages"]>;
}) {
  const { threadRef, workspaceRoot, onImageExpand } = use(TimelineRowCtx);
  if (!threadRef || images.length === 0) return null;
  const single = images.length === 1;
  return (
    <div
      data-image-gallery=""
      className={cn(
        "ms-7 mt-1 mb-1.5",
        !single && "grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] items-start gap-2",
      )}
      onClick={(event) => event.stopPropagation()}
    >
      {images.map((resource) => (
        <ChatMarkdownAssetImage
          key={`${resource.itemId}:${resource.index}`}
          environmentId={threadRef.environmentId}
          resource={resource}
          alt="Generated image"
          workspaceRoot={workspaceRoot}
          maxHeightRem={single ? 20 : 12}
          onImageExpand={onImageExpand}
        />
      ))}
    </div>
  );
}

/** Pictures a group's tools looked at, shown without expanding it, as on iPhone. */
function WorkViewedImages({ paths }: { paths: ReadonlyArray<string> }) {
  const { threadRef, workspaceRoot, onImageExpand } = use(TimelineRowCtx);
  if (!threadRef || paths.length === 0) return null;
  const single = paths.length === 1;
  return (
    <div
      data-image-gallery=""
      className={cn(
        "ms-7 mt-1 mb-1.5",
        !single && "grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] items-start gap-2",
      )}
      onClick={(event) => event.stopPropagation()}
    >
      {paths.map((path) => {
        const image = resolveViewedImageAsset(path, {
          threadId: threadRef.threadId,
          workspaceRoot,
        });
        return image ? (
          <ChatMarkdownAssetImage
            key={path}
            environmentId={threadRef.environmentId}
            resource={image.resource}
            alt={image.alt}
            srcFragment={image.srcFragment}
            workspaceRoot={workspaceRoot}
            maxHeightRem={single ? 20 : 12}
            onImageExpand={onImageExpand}
          />
        ) : null;
      })}
    </div>
  );
}

/** A painting subagent's pictures: the one it kept large, earlier tries as small thumbnails. */
function GeneratedImages({ paths }: { paths: ReadonlyArray<string> }) {
  const { threadRef, workspaceRoot, onImageExpand } = use(TimelineRowCtx);
  if (!threadRef || paths.length === 0) return null;
  const image = (path: string, maxHeightRem: number) => {
    const resolved = resolveViewedImageAsset(path, { threadId: threadRef.threadId, workspaceRoot });
    return resolved ? (
      <ChatMarkdownAssetImage
        key={path}
        environmentId={threadRef.environmentId}
        resource={resolved.resource}
        alt={resolved.alt}
        srcFragment={resolved.srcFragment}
        workspaceRoot={workspaceRoot}
        maxHeightRem={maxHeightRem}
        onImageExpand={onImageExpand}
      />
    ) : null;
  };
  const earlier = paths.slice(0, -1);
  return (
    <div data-image-gallery="" onClick={(event) => event.stopPropagation()}>
      {image(paths[paths.length - 1]!, 22)}
      {earlier.length > 0 ? (
        <div className="mt-2 flex flex-wrap items-start gap-1.5 opacity-75 transition-opacity duration-150 hover:opacity-100">
          {earlier.map((path) => image(path, 3.5))}
        </div>
      ) : null}
    </div>
  );
}

const renderGeneratedImages = (paths: ReadonlyArray<string>) => <GeneratedImages paths={paths} />;

function WorkGroupHeader(props: {
  label: string;
  iconName: WorkEntryIconName;
  toolIcon?: ToolActivityIcon | undefined;
  failed?: boolean | undefined;
  active?: boolean | undefined;
  expanded: boolean;
  createdAt: string;
  timestampFormat: TimestampFormat;
  onToggle: () => void;
}) {
  return (
    <WorkLogButton
      aria-label={props.failed ? `${props.label}, tool call failed` : props.label}
      aria-expanded={props.expanded}
      onClick={props.onToggle}
      icon={
        <ToolActivityIconView
          icon={props.toolIcon}
          fallbackName={props.iconName}
          className="size-4 shrink-0 stroke-2 text-icon-muted"
          muted
        />
      }
      label={
        <span className="inline-flex max-w-full items-center gap-1">
          <LiveToolLabel active={props.active === true && !props.failed}>
            {props.label}
          </LiveToolLabel>
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-icon-muted opacity-55 transition-[transform,opacity] duration-150 ease-out motion-reduce:transition-none group-hover/timeline-row:opacity-95",
              props.expanded && "rotate-90 opacity-90",
            )}
          />
        </span>
      }
      trailing={
        <TimelineRowTimestamp createdAt={props.createdAt} timestampFormat={props.timestampFormat} />
      }
    />
  );
}

/** Subscribes directly to the UI state store for expand/collapse state,
 *  so toggling re-renders only this component — not the entire list. */
const AssistantChangedFilesSection = memo(function AssistantChangedFilesSection({
  turnSummary,
  routeThreadKey,
  resolvedTheme,
  onOpenTurnDiff,
}: {
  turnSummary: TurnDiffSummary | undefined;
  routeThreadKey: string;
  resolvedTheme: "light" | "dark";
  displayThreadKey?: string;
  onOpenTurnDiff: (runId: RunId, filePath?: string) => void;
}) {
  if (!turnSummary) return null;
  const checkpointFiles = turnSummary.files;
  if (checkpointFiles.length === 0) return null;

  return (
    <AssistantChangedFilesSectionInner
      turnSummary={turnSummary}
      checkpointFiles={checkpointFiles}
      routeThreadKey={routeThreadKey}
      resolvedTheme={resolvedTheme}
      onOpenTurnDiff={onOpenTurnDiff}
    />
  );
});

/** Inner component that only mounts when there are actual changed files,
 *  so the store subscription is unconditional (no hooks after early return). */
function AssistantChangedFilesSectionInner({
  turnSummary,
  checkpointFiles,
  routeThreadKey,
  resolvedTheme,
  onOpenTurnDiff,
}: {
  turnSummary: TurnDiffSummary;
  checkpointFiles: TurnDiffSummary["files"];
  routeThreadKey: string;
  resolvedTheme: "light" | "dark";
  displayThreadKey?: string;
  onOpenTurnDiff: (runId: RunId, filePath?: string) => void;
}) {
  const ctx = use(TimelineRowCtx);
  const persistedExpanded = useUiStateStore(
    (store) => store.threadChangedFilesExpandedById[routeThreadKey]?.[turnSummary.runId],
  );
  const setExpanded = useUiStateStore((store) => store.setThreadChangedFilesExpanded);
  const allDirectoriesExpanded = persistedExpanded ?? false;

  const thread = useThreadShell(ctx.threadRef);
  const activeProject = useProject(
    thread && thread.projectId
      ? { environmentId: thread.environmentId, projectId: thread.projectId }
      : null,
  );
  const onFileContextMenu = useFileContextMenuHandler(ctx.activeThreadEnvironmentId);

  return (
    <ChangedFilesCard
      runId={turnSummary.runId}
      files={checkpointFiles}
      allDirectoriesExpanded={allDirectoriesExpanded}
      resolvedTheme={resolvedTheme}
      onToggleAllDirectories={() =>
        setExpanded(routeThreadKey, turnSummary.runId, !allDirectoriesExpanded)
      }
      onOpenTurnDiff={onOpenTurnDiff}
      onFileContextMenu={(filePath, event) =>
        onFileContextMenu(
          {
            environmentId: ctx.activeThreadEnvironmentId,
            threadId: ctx.threadRef?.threadId,
            filePath,
            openDiff: () => onOpenTurnDiff(turnSummary.runId, filePath),
            workspaceRoot: ctx.workspaceRoot,
            repositoryRoot:
              thread?.worktreePath == null
                ? activeProject?.repositoryIdentity?.rootPath
                : undefined,
          },
          event,
        )
      }
    />
  );
}

// ---------------------------------------------------------------------------
// Leaf components
// ---------------------------------------------------------------------------

function UserMessageMentionChip(props: {
  record: Extract<KnownComposerContextRecord, { kind: "mention" }>;
  copyMarkdown: string;
}) {
  const ctx = use(TimelineRowCtx);
  const label = usePrivacyLabel();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ContextChip
            kind="mention"
            render={<button type="button" />}
            aria-label={`Preview ${label("File", props.record.path, props.record.path)}`}
            data-markdown-copy={props.copyMarkdown}
            onClick={() => {
              if (ctx.threadRef)
                useRightPanelStore.getState().openFile(ctx.threadRef, props.record.path);
            }}
          >
            <WorkspaceEntryIcon
              path={props.record.path}
              environmentId={ctx.activeThreadEnvironmentId}
              cwd={ctx.workspaceRoot}
              theme={ctx.resolvedTheme}
            />
            <ContextChipLabel>
              {label("File", props.record.path, props.record.label)}
            </ContextChipLabel>
          </ContextChip>
        }
      />
      <TooltipPopup>
        <WorkspaceEntryTooltip
          path={props.record.path}
          environmentId={ctx.activeThreadEnvironmentId}
          cwd={ctx.workspaceRoot}
        />
      </TooltipPopup>
    </Tooltip>
  );
}

function UserMessageContextChip(props: {
  icon: ReactNode;
  label: string;
  kindLabel?: string;
  copyMarkdown: string;
  tooltip?: string;
  kind: ContextChipKind;
}) {
  return (
    <ContextChipShell
      kind={props.kind}
      icon={props.icon}
      label={props.label}
      aria-label={props.kindLabel ? `${props.kindLabel}, ${props.label}` : undefined}
      data-markdown-copy={props.copyMarkdown}
      tooltip={props.tooltip}
    />
  );
}

function UserMessagePullRequestContextChip(props: {
  record: Extract<KnownComposerContextRecord, { kind: "review-comment" }>;
  copyMarkdown: string;
  kind: ContextChipKind;
}) {
  const { activeThreadEnvironmentId, openPullRequest } = use(TimelineRowCtx);
  const metadata = props.record.pullRequest;
  if (metadata === undefined) return null;
  return (
    <PullRequestChip
      metadata={metadata}
      environmentId={activeThreadEnvironmentId}
      label={reviewCommentContextLabel(props.record)}
      kindLabel={pullRequestContextKindLabel(props.record)}
      kind={props.kind}
      copyMarkdown={props.copyMarkdown}
      onOpen={openPullRequest}
    />
  );
}

function UserMessagePreviewAnnotationDetails(props: {
  record: Extract<KnownComposerContextRecord, { kind: "preview-annotation" }>;
  image: ChatImageAttachment | null;
}) {
  const ctx = use(TimelineRowCtx);
  const privateLabel = usePrivacyLabel();
  const visibleElements = props.record.elements ?? [];
  return (
    <div className="max-w-full overflow-hidden rounded-lg border border-border/70 bg-background/70">
      {props.image?.previewUrl ? (
        <button
          type="button"
          className="block max-h-64 w-full cursor-zoom-in overflow-hidden border-b border-border/70 bg-muted"
          aria-label={`Preview ${privateLabel("File", props.image.name, props.image.name)}`}
          onClick={() => {
            if (!props.image) return;
            const preview = buildExpandedImagePreview(
              [props.image],
              props.image.id,
              ctx.activeThreadEnvironmentId,
            );
            if (preview) ctx.onImageExpand(preview);
          }}
        >
          <img
            src={props.image.previewUrl}
            alt="Annotated preview crop"
            className="max-h-64 w-full object-contain"
          />
        </button>
      ) : (
        <div className="border-b border-border/70 bg-muted/40 px-3 py-2 text-secondary-label text-xs">
          Screenshot unavailable
        </div>
      )}
      <div className="min-w-0 px-3 py-2.5">
        <div className="text-message-foreground text-xs font-medium">
          {props.record.pageUrl
            ? privateLabel(
                "Site",
                props.record.pageUrl,
                props.record.pageTitle?.trim() || props.record.pageUrl,
              )
            : props.record.pageTitle?.trim() || "Preview annotation"}
        </div>
        {props.record.comment ? (
          <div className="mt-1 whitespace-pre-wrap wrap-break-word text-sm">
            {props.record.comment}
          </div>
        ) : null}
        <div className="mt-1 flex items-center gap-2 text-secondary-label text-3xs">
          {props.record.targetSummary ? (
            <span className="truncate">{props.record.targetSummary}</span>
          ) : null}
          {(props.record.styleChanges?.length ?? 0) > 0 ? (
            <span className="inline-flex shrink-0 items-center gap-1">
              <PaintbrushIcon className="size-3" />
              {props.record.styleChanges?.length ?? 0}
            </span>
          ) : null}
        </div>
        {visibleElements.length > 0 ? (
          <div className="mt-2 space-y-2 border-t border-border/60 pt-2">
            {visibleElements.map((element) => {
              const source = element.source;
              const sourceLabel = source?.fileName
                ? `${privateLabel("File", source.fileName, source.fileName)}${source.lineNumber === null ? "" : `:${source.lineNumber}`}`
                : null;
              return (
                <div
                  key={`${element.selector}\u0000${element.tagName}\u0000${sourceLabel ?? ""}\u0000${element.htmlPreview}`}
                  className="min-w-0"
                >
                  <div className="flex min-w-0 items-center gap-2 text-xs">
                    <code className="truncate text-message-foreground">
                      {element.selector || `<${element.tagName}>`}
                    </code>
                    {sourceLabel ? (
                      <span className="ml-auto shrink-0 text-secondary-label">{sourceLabel}</span>
                    ) : null}
                  </div>
                  {element.htmlPreview?.trim() ? (
                    <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap rounded bg-muted/60 px-2 py-1.5 text-3xs leading-relaxed">
                      {element.htmlPreview.trim()}
                    </pre>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function UserMessageElementDetails({
  record,
}: {
  record: Extract<KnownComposerContextRecord, { kind: "element" }>;
}) {
  const privateLabel = usePrivacyLabel();
  const sourceLabel = record.source?.fileName
    ? `${privateLabel("File", record.source.fileName, record.source.fileName)}${record.source.lineNumber === null ? "" : `:${record.source.lineNumber}`}`
    : null;
  return (
    <div className="max-w-full overflow-hidden rounded-lg border border-border/70 bg-background/70">
      <div className="border-b border-border/70 px-3 py-2.5">
        <div className="truncate text-message-foreground text-xs font-medium">
          {privateLabel("Site", record.pageUrl, record.pageTitle?.trim() || record.pageUrl)}
        </div>
        <div className="mt-0.5 truncate text-secondary-label text-3xs">
          {privateLabel("Site", record.pageUrl, record.pageUrl)}
        </div>
      </div>
      <div className="space-y-2 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <code className="truncate text-message-foreground">
            {record.selector || `<${record.tagName}>`}
          </code>
          {sourceLabel ? (
            <span className="ml-auto shrink-0 text-secondary-label">{sourceLabel}</span>
          ) : null}
        </div>
        {record.htmlPreview?.trim() ? (
          <div className="flex h-40 flex-col overflow-hidden rounded border border-border">
            <ReadOnlySourcePreview name="element.html" text={record.htmlPreview} />
          </div>
        ) : null}
        {record.styles?.trim() ? (
          <div className="flex h-32 flex-col overflow-hidden rounded border border-border">
            <ReadOnlySourcePreview name="styles.css" text={record.styles} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

type AttachmentMenuHandler = (
  event: MouseEvent<HTMLElement>,
  attachment: ChatImageAttachment | ChatFileAttachment,
  onOpen: () => void,
) => void;

interface UserMessageContextRenderContext {
  privateLabel: ReturnType<typeof usePrivacyLabel>;
  environmentId: EnvironmentId;
  reference: ChatMarkdownContextReference;
  annotationImage: ChatImageAttachment | null;
  attachment: ChatImageAttachment | ChatFileAttachment | null;
  resolvedTheme: "light" | "dark";
  copyMarkdown: string;
  onExpandImage: (image: ChatImageAttachment) => void;
  onExpandVideo: (file: ChatFileAttachment) => void;
  onOpenFile: (file: ChatFileAttachment) => void;
  onAttachmentMenu: AttachmentMenuHandler;
}

function UnavailableUserMessageContextChip(props: UserMessageContextRenderContext) {
  const { kind, label } = props.reference;
  return (
    <UnresolvedChip
      label={kind === "workflow" ? props.privateLabel("Task", label, label) : label}
      copyMarkdown={props.copyMarkdown}
      tooltip="This context is no longer available."
    />
  );
}

const userMessageContextPresentationRegistry = createContextPresentationRegistry<
  KnownComposerContextRecord,
  UserMessageContextRenderContext,
  ReactNode
>({
  requiredKinds: COMPOSER_CONTEXT_KINDS,
  handlers: [
    {
      kind: "debug",
      canRender: (record) => record.kind === "debug",
      render: (_record, context) => (
        <UserMessageContextChip
          icon={<BugIcon />}
          label="Debug"
          copyMarkdown={context.copyMarkdown}
          kind="neutral"
        />
      ),
    },
    {
      kind: "workflow",
      canRender: (record) => record.kind === "workflow",
      render: (record, context) => (
        <UserMessageContextChip
          icon={<WorkflowIcon />}
          label={context.privateLabel("Task", record.label, record.label)}
          kindLabel="Workflow"
          copyMarkdown={context.copyMarkdown}
          kind="neutral"
        />
      ),
    },
    {
      kind: "mention",
      canRender: (record) => record.kind === "mention",
      render: (record, context) =>
        record.kind === "mention" ? (
          <UserMessageMentionChip record={record} copyMarkdown={context.copyMarkdown} />
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "skill",
      canRender: (record) => record.kind === "skill",
      render: (record, context) =>
        record.kind === "skill" ? (
          <UserMessageContextChip
            icon={<SkillChipIcon />}
            label={record.label || record.name}
            kindLabel="Skill"
            tooltip={`$${record.name}`}
            copyMarkdown={context.copyMarkdown}
            kind="skill"
          />
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "thread",
      canRender: (record) => record.kind === "thread",
      render: (record, context) =>
        record.kind === "thread" ? (
          <ThreadContextChip record={record} copyMarkdown={context.copyMarkdown} />
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "image",
      canRender: (record, context) =>
        record.kind === "image" &&
        context.attachment !== null &&
        isImageAttachment(context.attachment),
      render: (record, context) => {
        if (
          record.kind !== "image" ||
          context.attachment === null ||
          !isImageAttachment(context.attachment)
        ) {
          return <UnavailableUserMessageContextChip {...context} />;
        }
        const attachment = context.attachment;
        return (
          <ImageChipButton
            name={context.privateLabel("File", record.name, record.name)}
            previewUrl={attachment.previewUrl}
            size={formatAttachmentSize(record.sizeBytes)}
            data-markdown-copy={context.copyMarkdown}
            onClick={() => context.onExpandImage(attachment)}
            onContextMenu={(event) =>
              context.onAttachmentMenu(event, attachment, () => context.onExpandImage(attachment))
            }
          />
        );
      },
    },
    {
      kind: "file",
      // A file chip names its attachment by id, so it renders whatever came back under that id.
      // `isFileAttachment` excludes pictures, which a legacy `file` attachment may still be.
      canRender: (record, context) =>
        record.kind === "file" && context.attachment !== null && context.attachment.type === "file",
      render: (record, context) => {
        if (
          record.kind !== "file" ||
          context.attachment === null ||
          context.attachment.type !== "file"
        ) {
          return <UnavailableUserMessageContextChip {...context} />;
        }
        const attachment = context.attachment;
        const isVideo = isVideoAttachment(attachment);
        const dragProps = fileDragProps({ environmentId: context.environmentId, attachment });
        const disabled =
          attachment.downloadable === false && (!isVideo || attachment.previewUrl === undefined);
        const name = context.privateLabel("File", record.name, record.name);
        const size = formatAttachmentSize(record.sizeBytes);
        const open = () =>
          isVideo ? context.onExpandVideo(attachment) : context.onOpenFile(attachment);
        return (
          <FileChip
            dragProps={dragProps}
            name={name}
            size={size}
            isVideo={isVideo}
            theme={context.resolvedTheme}
            disabled={disabled}
            accessibleLabel={`${isVideo ? "Video" : "File"} attachment, ${name}, ${size}`}
            copyMarkdown={context.copyMarkdown}
            onOpen={open}
            onContextMenu={
              attachment.downloadable === false
                ? undefined
                : (event) => context.onAttachmentMenu(event, attachment, open)
            }
            tooltip={`${name}\n${size}`}
          />
        );
      },
    },
    {
      kind: "terminal",
      canRender: (record) => record.kind === "terminal",
      render: (record, context, definition) =>
        record.kind === "terminal" ? (
          <span data-markdown-copy={context.copyMarkdown}>
            <TerminalContextInlineChip
              label={record.label}
              terminalLabel={record.terminalLabel}
              lineStart={record.lineStart}
              lineEnd={record.lineEnd}
              text={record.text}
              detailsMode={definition.capabilities.details}
            />
          </span>
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "element",
      canRender: (record) => record.kind === "element",
      render: (record, context) =>
        record.kind === "element" ? (
          <UserMessageContextPopover
            copyMarkdown={context.copyMarkdown}
            accessibleLabel={`Browser element, ${record.label}`}
            kind="element"
            icon={<MousePointerClickIcon />}
            label={record.label}
          >
            <UserMessageElementDetails record={record} />
          </UserMessageContextPopover>
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "review-comment",
      canRender: (record) => record.kind === "review-comment",
      render: (record, context) => {
        if (record.kind !== "review-comment") {
          return <UnavailableUserMessageContextChip {...context} />;
        }
        const isPullRequest = isPullRequestSummaryContext(record);
        const label = reviewCommentContextLabel(
          record,
          context.privateLabel("File", record.filePath, record.filePath),
        );
        const kindLabel = isPullRequest ? pullRequestContextKindLabel(record) : "Review comment";
        const pullRequestState = pullRequestContextDisplayState(record) ?? "unknown";
        if (isPullRequest && record.pullRequest !== undefined) {
          return (
            <UserMessagePullRequestContextChip
              record={record}
              copyMarkdown={context.copyMarkdown}
              kind={PULL_REQUEST_CHIP_KINDS[pullRequestState]}
            />
          );
        }
        return (
          <UserMessageContextPopover
            copyMarkdown={context.copyMarkdown}
            accessibleLabel={`${kindLabel}, ${label}${record.pullRequest ? `, ${context.privateLabel("PR", record.pullRequest.title, record.pullRequest.title)}` : ""}`}
            kind={isPullRequest ? PULL_REQUEST_CHIP_KINDS[pullRequestState] : "review-comment"}
            icon={isPullRequest ? <PullRequestGlyph.pullRequest /> : <MessageCircleIcon />}
            label={label}
          >
            <UserMessageReviewCommentCard
              comment={{
                id: record.contextId,
                sectionId: record.sectionId,
                sectionTitle: record.sectionTitle,
                filePath: record.filePath,
                startIndex: record.startIndex,
                endIndex: record.endIndex,
                rangeLabel: record.rangeLabel,
                text: record.text,
                diff: record.diff,
                ...(record.fenceLanguage !== undefined
                  ? { fenceLanguage: record.fenceLanguage }
                  : {}),
                ...(record.pullRequest !== undefined ? { pullRequest: record.pullRequest } : {}),
              }}
            />
          </UserMessageContextPopover>
        );
      },
    },
    {
      kind: "preview-annotation",
      canRender: (record) => record.kind === "preview-annotation",
      render: (record, context) =>
        record.kind === "preview-annotation" ? (
          <UserMessageContextPopover
            copyMarkdown={context.copyMarkdown}
            accessibleLabel={`Preview annotation, ${record.label}`}
            kind="preview-annotation"
            icon={<MousePointerClickIcon />}
            label={record.label}
          >
            <UserMessagePreviewAnnotationDetails record={record} image={context.annotationImage} />
          </UserMessageContextPopover>
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
  ],
  fallback: (_kind, _record, context) => <UnavailableUserMessageContextChip {...context} />,
});

/** One inline context chip in a sent message, dispatched by the shared presentation registry. */
function UserMessageContextReferenceChip(props: {
  reference: ChatMarkdownContextReference;
  record: KnownComposerContextRecord | undefined;
  annotationImage: ChatImageAttachment | null;
  attachment: ChatImageAttachment | ChatFileAttachment | null;
  onExpandImage: (image: ChatImageAttachment) => void;
  onExpandVideo: (file: ChatFileAttachment) => void;
  onOpenFile: (file: ChatFileAttachment) => void;
  onAttachmentMenu: AttachmentMenuHandler;
}) {
  const privateLabel = usePrivacyLabel();
  const { resolvedTheme, activeThreadEnvironmentId } = use(TimelineRowCtx);
  // Have the viewer ready before the comment is opened. Ordinary messages need no diff code.
  const needsDiff =
    props.record?.kind === "review-comment" &&
    (props.record.fenceLanguage ?? "diff") === "diff" &&
    props.record.diff.length > 0;
  useEffect(() => {
    if (needsDiff) InlineDiff.preload();
  }, [needsDiff]);
  const copyMarkdown = formatComposerContextReference({
    kind: props.reference.kind,
    contextId: props.reference.contextId as ComposerContextId,
    label: props.reference.label,
  });
  return userMessageContextPresentationRegistry.render(props.reference.kind, props.record, {
    environmentId: activeThreadEnvironmentId,
    privateLabel,
    reference: props.reference,
    annotationImage: props.annotationImage,
    attachment: props.attachment,
    resolvedTheme,
    copyMarkdown,
    onExpandImage: props.onExpandImage,
    onExpandVideo: props.onExpandVideo,
    onOpenFile: props.onOpenFile,
    onAttachmentMenu: props.onAttachmentMenu,
  });
}

const COLLAPSED_USER_MESSAGE_FADE_HEIGHT_REM = 1.75;
const COLLAPSED_USER_MESSAGE_FADE_MASK = `linear-gradient(to bottom, black calc(100% - ${COLLAPSED_USER_MESSAGE_FADE_HEIGHT_REM}rem), transparent)`;

const CollapsibleUserMessageBody = memo(function CollapsibleUserMessageBody(props: {
  entryId: string;
  text: string;
  plainValues: boolean;
  /** Folds to its first few lines: the reader came for the work, not the instructions. */
  brief?: boolean;
  renderContextReference: (reference: ChatMarkdownContextReference) => ReactNode;
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  markdownCwd: string | undefined;
  footer?: ReactNode;
}) {
  const ctx = use(TimelineRowCtx);
  const [expanded, updateExpanded] = usePersistentDisclosure(
    ctx.workGroupViewState.expandedEntries,
    // One brief per chat: read in full while the subagent starts, it stays open once it runs.
    `user-message:${props.brief ? "brief" : props.entryId}`,
  );
  // Find opens the body only when it selects a match in the clipped part.
  const revealForFind = useCallback(() => updateExpanded(true), [updateExpanded]);
  const findRevealRef = useFindRevealRef(revealForFind);
  const hasVisibleBody = props.text.trim().length > 0;
  const brief = props.brief === true;
  const canCollapse =
    hasVisibleBody && shouldCollapseUserMessage(props.text, brief ? "brief" : "message");
  const isCollapsed = canCollapse && !expanded;
  const showCollapseControl = canCollapse;

  return (
    <div>
      {hasVisibleBody ? (
        <div
          ref={findRevealRef}
          className={cn(
            "relative",
            isCollapsed && (brief ? "max-h-25" : "max-h-44"),
            isCollapsed && "overflow-hidden",
          )}
          data-user-message-body="true"
          data-thread-find-text="true"
          data-thread-find-fold={isCollapsed ? "" : undefined}
          data-user-message-collapsed={isCollapsed ? "true" : "false"}
          data-user-message-collapsible={canCollapse ? "true" : "false"}
          data-user-message-fade={isCollapsed ? "true" : "false"}
          style={
            isCollapsed
              ? {
                  WebkitMaskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
                  maskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
                }
              : undefined
          }
        >
          <UserMessageBody
            text={props.text}
            plainValues={props.plainValues}
            renderContextReference={props.renderContextReference}
            skills={props.skills}
            markdownCwd={props.markdownCwd}
          />
        </div>
      ) : null}
      {showCollapseControl || props.footer ? (
        <div
          className={cn(
            "mt-1.5 flex items-center gap-2",
            brief
              ? "justify-start"
              : showCollapseControl && props.footer
                ? "justify-between"
                : "justify-end",
          )}
          data-user-message-footer="true"
        >
          {showCollapseControl ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              aria-expanded={expanded}
              data-scroll-anchor-ignore
              onClick={() => {
                ctx.onToggleWorkEntry(props.entryId, expanded);
                updateExpanded(!expanded);
              }}
              className={brief ? "-ms-2" : "-ml-1"}
            >
              {expanded ? "Show less" : brief ? "Show all" : "Show more"}
            </Button>
          ) : null}
          {props.footer ? (
            <div className="ml-auto flex items-center gap-2">{props.footer}</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

const UserMessageBody = memo(function UserMessageBody(props: {
  text: string;
  plainValues: boolean;
  renderContextReference?: (reference: ChatMarkdownContextReference) => ReactNode;
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  markdownCwd: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  if (props.text.length === 0) {
    return null;
  }
  return (
    <>
      <ChatMarkdown
        text={props.text}
        cwd={props.markdownCwd}
        threadRef={ctx.threadRef ?? undefined}
        skills={props.skills}
        className="text-foreground"
        lineBreaks
        writtenListNumbers
        plainValues={props.plainValues}
        parseRawHtml={false}
        renderContextReference={props.renderContextReference}
        headingLevelOffset={MESSAGE_HEADING_LEVEL}
      />
      <XPostEmbeds text={props.text} environmentId={ctx.threadRef?.environmentId} />
    </>
  );
});

function UserMessageReviewCommentCard({ comment }: { comment: ReviewCommentContext }) {
  const ctx = use(TimelineRowCtx);
  const privateLabel = usePrivacyLabel();
  const fenceLanguage = comment.fenceLanguage ?? "diff";
  const renderablePatch = getRenderablePatch(
    buildReviewCommentRenderablePatch(comment),
    `review-comment:${comment.id}`,
  );

  return (
    <div className="space-y-2 rounded-lg border border-border/70 bg-background/70 p-3">
      <div className="space-y-1">
        <div className="text-xs font-medium text-foreground">
          {privateLabel(
            "File",
            comment.filePath,
            formatWorkspaceRelativePath(comment.filePath, ctx.workspaceRoot),
          )}
        </div>
        <div className="text-2xs text-muted-foreground">
          {comment.sectionTitle} · {comment.rangeLabel}
        </div>
      </div>
      {comment.text.length > 0 && (
        <div className="whitespace-pre-wrap wrap-break-word text-sm">
          <SkillInlineText text={comment.text} skills={ctx.skills} />
        </div>
      )}
      {fenceLanguage !== "diff" && comment.diff.trim().length > 0 && (
        <ChatMarkdown
          text={formatReviewCommentFence(fenceLanguage, comment.diff)}
          cwd={ctx.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          skills={ctx.skills}
          className="text-foreground"
        />
      )}
      {renderablePatch?.kind === "files" && (
        <InlineDiff
          files={renderablePatch.files}
          theme={ctx.resolvedTheme}
          preferredHighlighter={PREFERRED_HIGHLIGHTER}
        />
      )}
      {renderablePatch?.kind === "raw" && (
        <pre className="overflow-x-auto rounded-md bg-muted/40 p-2 text-xs">
          {renderablePatch.text}
        </pre>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Structural sharing — reuse old row references when data hasn't changed
// so LegendList (and React) can skip re-rendering unchanged items.
// ---------------------------------------------------------------------------

function createStableHandoffRunsCache() {
  let previous = EMPTY_TIMELINE_RUNS;
  return (runs: ReadonlyArray<TimelineMessageRun>): ReadonlyArray<TimelineMessageRun> => {
    previous = stableTimelineRuns(previous, runs);
    return previous;
  };
}

/** Keep row context stable during streaming. Identity, status, and settled timing matter. */
function useStableHandoffRuns(
  runs: ReadonlyArray<TimelineMessageRun>,
): ReadonlyArray<TimelineMessageRun> {
  const [stabilize] = useState(createStableHandoffRunsCache);
  return useMemo(() => stabilize(runs), [runs, stabilize]);
}

function createStableRowsCache() {
  let prevState: StableMessagesTimelineRowsState = {
    byId: new Map<string, MessagesTimelineRow>(),
    result: [],
  };
  let prevIdentity: string | null = null;
  let prevSource: MessagesTimelineRow[] | null = null;
  const cachedBySource = new WeakMap<
    MessagesTimelineRow[],
    { readonly identity: string; readonly stable: StableMessagesTimelineRowsState }
  >();
  return (rows: MessagesTimelineRow[], identity: string): MessagesTimelineRow[] => {
    if (prevIdentity === identity && prevSource === rows) {
      return prevState.result;
    }
    if (prevIdentity !== null && prevIdentity !== identity) {
      if (prevSource && prevSource.length > 0) {
        cachedBySource.set(prevSource, {
          identity: prevIdentity,
          stable: prevState,
        });
      }
      const restored = cachedBySource.get(rows);
      if (restored && restored.identity === identity) {
        prevIdentity = identity;
        prevSource = rows;
        prevState = restored.stable;
        return prevState.result;
      }
    }
    const previous =
      prevIdentity === identity
        ? prevState
        : { byId: new Map<string, MessagesTimelineRow>(), result: [] };
    prevIdentity = identity;
    prevSource = rows;
    const nextState = computeStableMessagesTimelineRows(rows, previous);
    prevState = nextState;
    return nextState.result;
  };
}

/** Returns a structurally-shared copy of `rows`: for each row whose content
 *  hasn't changed since last call, the previous object reference is reused. */
function useStableRows(rows: MessagesTimelineRow[], identity: string): MessagesTimelineRow[] {
  const [stabilize] = useState(createStableRowsCache);
  return useMemo(() => stabilize(rows, identity), [identity, rows, stabilize]);
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export type WorkEntryIconName =
  | "bot"
  | "brain"
  | "browser"
  | "check"
  | "circle-alert"
  | "computer"
  | "code"
  | "device"
  | "eye"
  | "globe"
  | "hammer"
  | "message-circle"
  | "messages-square"
  | "search"
  | "square-pen"
  | "terminal"
  | "pull-request"
  | "t3-code"
  | "wrench"
  | "x"
  | "x-logo"
  | "zap";

function BrowserAppIcon({ className }: { className: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      <path d="M8.5 19H7.2C4.4 19 3 17.5 3 14.6V7.4C3 4.5 4.5 3 7.4 3h8.2C18.5 3 20 4.5 20 7.4v2.4" />
      <circle cx="7.4" cy="7.2" r="0.75" fill="currentColor" stroke="none" />
      <path d="M11.2 7.2h4.3" />
      <path d="m12.4 11.4 7.5 2.6-3.4 1.6-1.5 3.6z" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** The X (Twitter) mark for X tool rows. Inset so it sits at the weight of the line icons. */
function XLogoIcon({ className }: { className: string }) {
  return (
    <svg viewBox="-3 -3 30 30" fill="currentColor" className={className} aria-hidden>
      <path d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z" />
    </svg>
  );
}

function ToolActivityIconView(props: {
  icon: ToolActivityIcon | undefined;
  fallbackName: WorkEntryIconName;
  className: string;
  muted: boolean;
}) {
  const { resolvedTheme } = use(TimelineRowCtx);
  const websiteIconsEnabled = useClientSettings((settings) => settings.websiteIconsEnabled);
  const fallbackClassName = cn(props.className, props.muted && "opacity-70 light:brightness-60");
  if (!props.icon) {
    return <WorkEntryIcon name={props.fallbackName} className={fallbackClassName} />;
  }
  if (props.icon._tag === "website" && !websiteIconsEnabled) {
    return (
      <WebsiteLetterTile
        site={props.icon.pageUrl}
        size={16}
        className={cn("rounded-xs", props.muted && "opacity-70")}
        fallback={<WorkEntryIcon name={props.fallbackName} className={fallbackClassName} />}
      />
    );
  }
  if (props.icon._tag === "website") {
    const src = toolActivityFaviconUrl(props.icon, resolvedTheme, 32);
    return src ? (
      <ToolActivityImageIcon
        key={src}
        cacheKey={src}
        src={src}
        fallbackName={props.fallbackName}
        className={props.className}
        muted={props.muted}
      />
    ) : (
      <WorkEntryIcon name={props.fallbackName} className={fallbackClassName} />
    );
  }
  if (props.icon._tag === "themed-logo") {
    const src =
      resolvedTheme === "dark"
        ? (props.icon.logoUrlDark ?? props.icon.logoUrl)
        : props.icon.logoUrl;
    return (
      <ToolActivityImageIcon
        key={src}
        cacheKey={src}
        src={src}
        fallbackName={props.fallbackName}
        className={props.className}
        muted={props.muted}
      />
    );
  }
  return (
    <NativeAppToolActivityIcon
      app={props.icon.app}
      fallbackName={props.fallbackName}
      className={cn(props.className, "size-5")}
      muted={props.muted}
    />
  );
}

function NativeAppToolActivityIcon(props: {
  app: Extract<ToolActivityIcon, { readonly _tag: "native-app" }>["app"];
  fallbackName: WorkEntryIconName;
  className: string;
  muted: boolean;
}) {
  const { activeThreadEnvironmentId } = use(TimelineRowCtx);
  const asset = useAssetUrlState(activeThreadEnvironmentId, {
    _tag: "native-app-icon",
    app: props.app,
  });
  const { url } = useEnvironmentObjectUrl(asset._tag === "Success" ? asset.url : null);
  if (url === null) {
    return (
      <WorkEntryIcon
        name={props.fallbackName}
        className={cn(props.className, props.muted && "opacity-70 light:brightness-60")}
      />
    );
  }
  const cacheKey = getProjectFaviconCacheKey(
    activeThreadEnvironmentId,
    JSON.stringify(props.app),
    url,
  );
  return (
    <ToolActivityImageIcon
      key={cacheKey}
      cacheKey={cacheKey}
      src={url}
      fallbackName={props.fallbackName}
      className={props.className}
      muted={props.muted}
    />
  );
}

const loadedToolActivityIconSrcs = new Map<string, string>();

function ToolActivityImageIcon(props: {
  cacheKey: string;
  src: string;
  fallbackName: WorkEntryIconName;
  className: string;
  muted: boolean;
}) {
  const [displayedSrc, setDisplayedSrc] = useState<string | null>(
    () => loadedToolActivityIconSrcs.get(props.cacheKey) ?? null,
  );
  const isLoading = displayedSrc !== props.src;
  const handleLoadError = (failedSrc: string) => {
    if (loadedToolActivityIconSrcs.get(props.cacheKey) === failedSrc) {
      loadedToolActivityIconSrcs.delete(props.cacheKey);
    }
    setDisplayedSrc((currentSrc) => (currentSrc === failedSrc ? null : currentSrc));
  };
  return (
    <>
      {displayedSrc === null ? (
        <WorkEntryIcon
          name={props.fallbackName}
          className={cn(props.className, props.muted && "opacity-70 light:brightness-60")}
        />
      ) : null}
      {displayedSrc ? (
        <span
          className={cn(
            props.className,
            "inline-block overflow-hidden rounded-xs bg-background",
            props.muted && "opacity-70",
          )}
        >
          <img
            src={displayedSrc}
            alt=""
            aria-hidden
            decoding="async"
            referrerPolicy="no-referrer"
            className={cn("block size-full object-contain", props.muted && "light:brightness-60")}
            onError={() => handleLoadError(displayedSrc)}
          />
        </span>
      ) : null}
      {isLoading ? (
        <img
          src={props.src}
          alt=""
          aria-hidden
          decoding="async"
          referrerPolicy="no-referrer"
          className="hidden"
          onLoad={() => {
            loadedToolActivityIconSrcs.set(props.cacheKey, props.src);
            setDisplayedSrc(props.src);
          }}
          onError={() => handleLoadError(props.src)}
        />
      ) : null}
    </>
  );
}

export function WorkEntryIcon({ name, className }: { name: WorkEntryIconName; className: string }) {
  switch (name) {
    case "pull-request":
      return <PullRequestGlyph.pullRequest className={className} aria-hidden />;
    case "bot":
      return <BotIcon className={className} aria-hidden />;
    case "brain":
      return <BrainIcon className={className} aria-hidden />;
    case "browser":
    case "computer":
      return <BrowserAppIcon className={className} />;
    case "code":
      return <Code2Icon className={className} aria-hidden />;
    case "device":
      return <SmartphoneIcon className={className} aria-hidden />;
    case "t3-code":
      return <AppMark className={className} aria-hidden />;
    case "messages-square":
      return <MessagesSquareIcon className={className} aria-hidden />;
    case "check":
      return <CheckIcon className={className} aria-hidden />;
    case "circle-alert":
      return <CircleAlertIcon className={className} aria-hidden />;
    case "eye":
      return <EyeIcon className={className} aria-hidden />;
    case "globe":
      return <GlobeIcon className={className} aria-hidden />;
    case "hammer":
      return <HammerIcon className={className} aria-hidden />;
    case "search":
      return <SearchIcon className={className} aria-hidden />;
    case "message-circle":
      return <MessageCircleIcon className={className} aria-hidden />;
    case "square-pen":
      return <SquarePenIcon className={className} aria-hidden />;
    case "terminal":
      return <TerminalIcon className={className} aria-hidden />;
    case "wrench":
      return <WrenchIcon className={className} aria-hidden />;
    case "x":
      return <XIcon className={className} aria-hidden />;
    case "x-logo":
      return <XLogoIcon className={className} />;
    case "zap":
      return <ZapIcon className={className} aria-hidden />;
  }
}

function workToneIcon(tone: TimelineWorkEntry["tone"]): {
  iconName: WorkEntryIconName;
  className: string;
} {
  if (tone === "error") {
    return {
      iconName: "circle-alert",
      className: "text-foreground/92",
    };
  }
  if (tone === "thinking") {
    return {
      iconName: "brain",
      className: "text-icon-muted",
    };
  }
  if (tone === "info") {
    return {
      iconName: "check",
      className: "text-muted-foreground",
    };
  }
  return {
    iconName: "zap",
    className: "text-foreground/92",
  };
}

function workEntryRawCommand(
  workEntry: Pick<TimelineWorkEntry, "command" | "rawCommand">,
): string | null {
  const rawCommand = workEntry.rawCommand?.trim();
  if (!rawCommand || !workEntry.command) {
    return null;
  }
  return rawCommand === workEntry.command.trim() ? null : rawCommand;
}

function buildToolCallExpandedBody(
  workEntry: TimelineWorkEntry,
  workspaceRoot: string | undefined,
  visibleLabel: string,
  viewedImagePath: string | null,
  privateLabel: ReturnType<typeof usePrivacyLabel>,
): string | null {
  const blocks: string[] = [];
  const seen = new Set<string>([visibleLabel.trim()]);
  const addBlock = (value: string | null | undefined) => {
    const text = value?.trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    blocks.push(text);
  };
  if (workEntry.itemType === "dynamic_tool" && workEntry.toolData !== undefined) {
    const input =
      workEntry.structuredPayload?.type === "dynamic_tool"
        ? workEntry.structuredPayload.input
        : workEntry.toolData !== null &&
            typeof workEntry.toolData === "object" &&
            "input" in workEntry.toolData
          ? workEntry.toolData.input
          : undefined;
    if (input !== undefined) addBlock(`Tool input\n${JSON.stringify(input, null, 2)}`);
  }
  const command = workEntry.command?.trim();
  const raw = workEntryRawCommand(workEntry);
  if (command === visibleLabel.trim()) {
    seen.add(command);
  } else {
    addBlock(raw ?? command);
  }
  const detail = workEntry.detail?.trim();
  if (detail !== viewedImagePath?.trim()) {
    addBlock(detail);
  }
  const viewedImagePaths = new Set(
    viewedImagePath
      ? [viewedImagePath.trim(), formatWorkspaceRelativePath(viewedImagePath, workspaceRoot)]
      : [],
  );
  const changedFiles = (workEntry.changedFiles ?? []).flatMap((filePath) => {
    const formattedPath = formatWorkspaceRelativePath(filePath, workspaceRoot);
    return viewedImagePaths.has(filePath) ||
      viewedImagePaths.has(formattedPath) ||
      filePath.trim() === detail ||
      formattedPath === detail
      ? []
      : [privateLabel("File", filePath, formattedPath)];
  });
  if (changedFiles.length > 0) {
    addBlock([...new Set(changedFiles)].join("\n"));
  }
  return blocks.length > 0 ? blocks.join("\n\n") : null;
}

export const toolCallExpandedBodyClassName =
  "max-h-64 cursor-text overflow-auto whitespace-pre-wrap break-words font-mono text-secondary-label text-(length:--font-size-code,var(--text-2xs)) leading-relaxed select-text";

export function workEntryIconName(workEntry: TimelineWorkEntry): WorkEntryIconName {
  if (workEntry.structuredPayload?.type === "notification") {
    if (workEntry.structuredPayload.outcome === "failed") return "circle-alert";
    const source = workEntry.structuredPayload.source;
    switch (source.kind) {
      case "subagent":
      case "delegated_task":
        return "bot";
      case "command":
        return "terminal";
      case "monitor":
        return "eye";
      case "background_task":
        return "zap";
      case "system":
        // Board notes wear the Team board pill's glyph.
        return workEntry.projectedItem !== undefined &&
          teamBoardNote(workEntry.projectedItem.item) !== undefined
          ? "messages-square"
          : "t3-code";
      default:
        source satisfies never;
        return "zap";
    }
  }
  if (workEntry.itemType === "user_input_request" || workEntry.itemType === "approval_request") {
    return "message-circle";
  }
  if (workEntry.toolSurface) return workEntry.toolSurface;
  if (
    workEntry.structuredPayload?.type === "dynamic_tool" &&
    isJavaScriptReplTool(workEntry.structuredPayload.toolName)
  )
    return "code";
  const toolPresentation = resolveWorkEntryToolPresentation(workEntry);
  if (toolPresentation) return toolPresentation.icon;
  const action = toolGroupAction(workEntry);
  if (action !== "other") return toolGroupSummaryIconName(action);

  switch (workEntry.itemType) {
    case "dynamic_tool":
      return "wrench";
    case "subagent":
      return "bot";
  }

  return workToneIcon(workEntry.tone).iconName;
}

/** An exit status cannot tell us which work finished, or whether a signal meant low memory. */
function agentExitLabel(item: Extract<OrchestrationV2TurnItem, { type: "error" }>) {
  if (item.automaticProviderRetry || item.retry || item.failure.code === TURN_STOPPED_CODE)
    return null;
  const { code, message, summary } = item.failure;
  // The computer can confirm a memory kill after the program supplied a generic summary.
  if (code === "oom_kill")
    return "The agent ran out of memory. Check what it finished, then try again.";
  if ((item.title && item.title !== "Provider error") || (summary && !summary.startsWith(message)))
    return null;
  const exit = agentExit(message);
  return exit && `${exit} Check what it finished, then try again.`;
}

/** The agent's full error text. It stays open when its row scrolls away, and opens in place. */
function FailureDetails({
  message,
  disclosure,
}: {
  message: string;
  disclosure: {
    readonly itemId: string;
    readonly expandedEntries: Set<string>;
    readonly onToggle: ((collapsed: boolean) => void) | undefined;
  };
}) {
  const [open, setOpen] = usePersistentDisclosure(
    disclosure.expandedEntries,
    `error-details:${disclosure.itemId}`,
  );
  return (
    <details
      className="ms-7.5 py-1 text-xs text-muted-foreground"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer" onClick={() => disclosure.onToggle?.(open)}>
        Error details
      </summary>
      <pre className="whitespace-pre-wrap break-words">{message}</pre>
    </details>
  );
}

const stopRowToggle = (e: { stopPropagation: () => void }) => e.stopPropagation();

/** The start of a thought, more than its one-line label can show. A live one is read again with every word. */
function thoughtLabelSource(markdown: string): string {
  if (markdown.length <= 1_000) return markdown;
  const lineEnd = markdown.lastIndexOf("\n", 1_000);
  return markdown.slice(0, lineEnd > 500 ? lineEnd : 1_000);
}

function remarkThoughtPreview(fallback: string) {
  return (tree: Root) => {
    const plainText = (node: Root | RootContent): string => {
      if (node.type === "html" || node.type === "definition") return "";
      if ("alt" in node) return node.alt ?? "";
      if ("value" in node) return node.value;
      if ("children" in node) {
        const separator = ["root", "blockquote", "list", "listItem", "table", "tableRow"].includes(
          node.type,
        )
          ? " "
          : "";
        return node.children.map(plainText).join(separator);
      }
      return node.type === "break" ? " " : "";
    };
    tree.children = [
      { type: "text", value: plainText(tree).replace(/\s+/g, " ").trim() || fallback },
    ];
  };
}

function ReasoningTraceContent({ entries }: { entries: ReadonlyArray<TimelineWorkEntry> }) {
  const ctx = use(TimelineRowCtx);
  const { isWorking, latestRunId } = use(TimelineRowActivityCtx);
  const isStreaming = (entry: TimelineWorkEntry) =>
    isWorking && entry.runId === latestRunId && entry.toolLifecycleStatus === "inProgress";
  return (
    <WorkLogDetails followLive={entries.some(isStreaming)}>
      {entries.map((entry) => (
        <ChatMarkdown
          key={entry.id}
          className="text-foreground"
          text={entry.detail ?? ""}
          cwd={ctx.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          skills={ctx.skills}
          isStreaming={isStreaming(entry)}
          headingLevelOffset={MESSAGE_HEADING_LEVEL}
          onUseArtifactTemplate={ctx.onUseArtifactTemplate}
          onImageExpand={ctx.onImageExpand}
          lineBreaks
        />
      ))}
    </WorkLogDetails>
  );
}

type WorkEntryRowProps = {
  workEntry: TimelineWorkEntry;
  workspaceRoot: string | undefined;
  displayLabel?: string | undefined;
  onToggleEntry?: ((collapsed: boolean) => void) | undefined;
};

const SimpleWorkEntryRow = memo(function SimpleWorkEntryRow(props: WorkEntryRowProps) {
  const ctx = use(TimelineRowCtx);
  const projected = props.workEntry.projectedItem;
  const item = projected?.item;
  if (projected && item?.type === "file_change" && item.linkedEdit !== undefined) {
    return (
      <LinkedEditRow
        item={{ ...item, linkedEdit: item.linkedEdit }}
        projected={projected}
        environmentId={ctx.activeThreadEnvironmentId}
      />
    );
  }
  if (item?.type === "system_notice" && item.id.startsWith(SCHEDULE_PAUSE_NOTICE_PREFIX))
    return <SchedulePauseRow item={item} environmentId={ctx.activeThreadEnvironmentId} />;
  if (item?.type === "system_notice" && item.id.startsWith("link:")) {
    const Icon = item.message.startsWith("Unlinked") ? Unlink2Icon : Link2Icon;
    return (
      <div role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon aria-hidden className="size-3.5" />
        {item.message}
      </div>
    );
  }
  if (item?.type === "thread_created")
    return (
      <CreatedChatTimelineLink
        item={item}
        environmentId={ctx.activeThreadEnvironmentId}
        providers={ctx.providerStatuses}
        onOpenThread={ctx.onOpenThread}
      />
    );
  const childThreadId =
    item?.type === "notification" ? notificationChildThreadId(item.source) : undefined;
  if (
    item?.type === "notification" &&
    item.source.kind === "delegated_task" &&
    item.source.taskIds.length > 1
  ) {
    const groupView = use(WorkGroupViewCtx);
    return (
      <SubagentReports
        parentRef={scopeThreadRef(ctx.activeThreadEnvironmentId, item.threadId)}
        taskIds={item.source.taskIds}
        providerStatuses={ctx.providerStatuses}
        onOpenThread={ctx.onOpenThread}
        entryId={props.workEntry.id}
        expandedEntries={(groupView?.state ?? ctx.workGroupViewState).expandedEntries}
        onExpand={() => (groupView?.onToggleEntry ?? props.onToggleEntry)?.(false)}
        fallback={<WorkEntryLogRow {...props} />}
      />
    );
  }
  if (item?.type !== "notification" || childThreadId === undefined) {
    return <WorkEntryLogRow {...props} />;
  }
  return (
    <SubagentNotificationLink
      parentRef={scopeThreadRef(ctx.activeThreadEnvironmentId, item.threadId)}
      childThreadId={childThreadId}
      source={item.source}
      outcome={item.outcome}
      createdAt={props.workEntry.createdAt}
      timestampFormat={ctx.timestampFormat}
      providerStatuses={ctx.providerStatuses}
      onOpenThread={ctx.onOpenThread}
      repeatsCard={props.workEntry.repeatsSubagentCard === true}
      fallback={<WorkEntryLogRow {...props} />}
    />
  );
});

function WorkEntryLogRow(props: WorkEntryRowProps) {
  const hidden = usePrivacyMode();
  const privateLabel = usePrivacyLabel();
  const { workEntry, workspaceRoot, displayLabel } = props;
  const ctx = use(TimelineRowCtx);
  const { threadRef, onImageExpand, timestampFormat } = ctx;
  const { retryableWorkspacePreparationRunIds, onRetryWorkspacePreparation, continueOnModel } = ctx;
  const threadTarget = useThreadReadTarget(workEntry, ctx.activeThreadEnvironmentId);
  const createdThread =
    workEntry.projectedItem?.item.type === "thread_created"
      ? workEntry.projectedItem.item
      : undefined;
  const notifiedSubagentThreadId =
    workEntry.projectedItem?.item.type === "notification"
      ? notificationChildThreadId(workEntry.projectedItem.item.source)
      : undefined;
  const groupView = use(WorkGroupViewCtx);
  const entryViewState = groupView?.state ?? ctx.workGroupViewState;
  const outputDisclosure = useMemo(
    () => ({
      itemId: workEntry.id,
      expandedEntries: entryViewState.expandedEntries,
      onToggle: groupView?.onToggleEntry ?? props.onToggleEntry,
    }),
    [entryViewState, groupView?.onToggleEntry, props.onToggleEntry, workEntry.id],
  );
  // A thought shown live opens with its text, so it reads as it streams.
  const closedThoughtKey = `closed-thought:${workEntry.id}`;
  const [expanded, setExpanded] = useState(
    () =>
      entryViewState.expandedEntries.has(workEntry.id) ||
      (workEntry.liveThought === true && !entryViewState.expandedEntries.has(closedThoughtKey)),
  );
  const toggleExpanded = () => {
    const next = !expanded;
    if (groupView) {
      groupView.onToggleEntry(!next);
    } else {
      props.onToggleEntry?.(!next);
    }
    if (next) entryViewState.expandedEntries.add(workEntry.id);
    else entryViewState.expandedEntries.delete(workEntry.id);
    if (workEntry.liveThought === true) {
      if (next) entryViewState.expandedEntries.delete(closedThoughtKey);
      else entryViewState.expandedEntries.add(closedThoughtKey);
    }
    setExpanded(next);
  };
  const failureItem = workEntry.projectedItem?.item;
  if (
    failureItem?.type === "error" &&
    (failureItem.status === "failed" || failureItem.failure.code === TURN_STOPPED_CODE)
  ) {
    const warning = failureItem.failure.class === "usage_limit";
    const stopped = failureItem.failure.code === TURN_STOPPED_CODE;
    const resetAt = failureItem.failure.resetAt;
    const resetTime = resetAt ? formatUpcomingTimestamp(resetAt, timestampFormat) : null;
    const shortLabel =
      failureItem.failure.class === "billing_error"
        ? expiredPlanNotice(failureItem.failure.message)
        : agentExitLabel(failureItem);
    const label = shortLabel ?? providerFailureLabel(failureItem, resetTime);
    const failureText = shortLabel
      ? null
      : providerFailureText(failureItem, (at) =>
          formatTimestamp(new Date(at).toISOString(), timestampFormat),
        );
    const errorDetails = shortLabel
      ? failureItem.failure.message
      : providerErrorDetails(failureItem.failure);
    const retryRunId =
      failureItem.runId !== null &&
      retryableWorkspacePreparationRunIds.has(failureItem.runId) &&
      failureItem.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE
        ? failureItem.runId
        : null;
    return (
      <WorkLogRow
        data-v2-item-type="error"
        data-v2-item-visibility={workEntry.projectedItem?.visibility}
        wrapLabel
        icon={
          stopped ? (
            <CircleStopIcon className="size-4 text-muted-foreground" />
          ) : (
            <CircleAlertIcon
              className={cn("size-4", warning ? "text-warning" : "text-destructive")}
            />
          )
        }
        label={
          <span
            className={cn(
              "text-sm font-medium",
              warning
                ? "text-warning-foreground"
                : stopped
                  ? "text-foreground"
                  : "text-destructive",
            )}
          >
            {label}
          </span>
        }
        trailing={
          <TimelineRowTimestamp
            createdAt={workEntry.createdAt}
            timestampFormat={timestampFormat}
            alwaysVisible
          />
        }
      >
        {!warning && failureText !== null ? (
          <p className="ms-7.5 whitespace-pre-wrap break-words py-1 text-sm leading-relaxed text-foreground/80">
            {failureText}
          </p>
        ) : null}
        {errorDetails !== undefined ? (
          <FailureDetails message={errorDetails} disclosure={outputDisclosure} />
        ) : null}
        <div className="ms-7.5 flex flex-wrap items-center gap-2 pb-1 empty:hidden">
          {failureItem.failure.verificationUrl ? (
            <Button
              size="xs"
              variant="outline"
              render={
                <a
                  href={failureItem.failure.verificationUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                />
              }
            >
              Verify Google account
            </Button>
          ) : null}
          {threadRef !== null && failureItem.runId !== null ? (
            <ReplaceProviderCredentialButton threadRef={threadRef} runId={failureItem.runId} />
          ) : null}
          {continueOnModel !== null &&
          failureItem.runId === continueOnModel.runId &&
          continueOnModel.canTryAgain !== false &&
          failureItem.automaticProviderRetry?.status !== "scheduled" &&
          retryRunId === null &&
          canTryAgain(failureItem.failure.class) ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={continueOnModel.busy}
              onClick={continueOnModel.onTryAgain}
            >
              <RotateCcwIcon aria-hidden />
              Try again
            </Button>
          ) : null}
          {continueOnModel !== null &&
          failureItem.runId === continueOnModel.runId &&
          canContinueOnAnotherModel(failureItem.failure.class) ? (
            <ContinueOnModelButton
              candidates={continueOnModel.candidates}
              busy={continueOnModel.busy}
              onContinue={continueOnModel.onContinue}
            />
          ) : null}
        </div>
        {retryRunId !== null && onRetryWorkspacePreparation ? (
          <div className="ms-7 pb-1">
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => onRetryWorkspacePreparation(retryRunId)}
            >
              <RotateCcwIcon aria-hidden />
              Try again
            </Button>
          </div>
        ) : null}
      </WorkLogRow>
    );
  }
  const iconConfig = workToneIcon(workEntry.tone);
  const showWarningIndicator = workEntry.sourceActivityKind === "runtime.warning";
  const showFailedIndicator =
    !showWarningIndicator && workEntryDisplayIndicatesToolFailure(workEntry);
  const showDestructiveRowStyle =
    !showWarningIndicator &&
    showFailedIndicator &&
    (workEntrySignalsSevereFailure(workEntry) || !workLogEntryIsToolLike(workEntry));
  const entryIconName =
    showWarningIndicator || showDestructiveRowStyle ? "circle-alert" : workEntryIconName(workEntry);
  const entryToolIcon =
    showWarningIndicator || showDestructiveRowStyle
      ? undefined
      : (workEntry.toolIcon ?? workEntry.toolSource?.icon);
  const isReasoning = workEntry.itemType === "reasoning";
  // The question is the row's identity: a generic "User input submitted"
  // label buries what was asked, so lead with the question text (even over a
  // lone tool row's display label) and keep the answer as the trailing preview.
  const questionHeading = workEntry.questionAnswer
    ? getQuestionTextPreview(workEntry.questionAnswer)
    : "";
  const previewText =
    isReasoning && expanded
      ? workEntry.toolLifecycleStatus === "inProgress"
        ? "Thinking"
        : "Thought"
      : questionHeading ||
        privateWorkFileLabel(
          hidden,
          workEntry,
          displayLabel ?? workEntryDisplayLabel(workEntry, workspaceRoot),
          workspaceRoot,
        );
  const answerPreview =
    workEntry.questionAnswer && hasQuestionAnswer(workEntry.questionAnswer)
      ? getQuestionAnswerPreview(workEntry.questionAnswer)
      : null;
  const viewedImagePath = workEntryViewedImagePath(workEntry);
  const payload = workEntry.structuredPayload;
  const skill =
    payload?.type === "dynamic_tool"
      ? claudeSkillInvocation(payload.toolName, payload.input)
      : undefined;
  // Reads and skills expand to plain text instead of the item inspector. A
  // skill's heading already names it, so only its arguments are left to show.
  const plainOutput =
    toolGroupAction(workEntry) === "read"
      ? workEntryReadOutput(workEntry, workspaceRoot, hidden)
      : skill
        ? (skill.args ?? null)
        : undefined;
  const viewedImage =
    viewedImagePath && threadRef
      ? resolveViewedImageAsset(viewedImagePath, {
          threadId: threadRef.threadId,
          workspaceRoot,
        })
      : null;
  const canExpand =
    previewText.trim().length > 0 ||
    (workEntry.itemType === "dynamic_tool" && workEntry.toolData !== undefined) ||
    Boolean(
      workEntryRawCommand(workEntry) ||
      workEntry.command?.trim() ||
      workEntry.detail?.trim() ||
      workEntry.changedFiles?.length ||
      viewedImage,
    );
  const expandedBody =
    expanded && !isReasoning
      ? plainOutput !== undefined
        ? plainOutput
        : buildToolCallExpandedBody(
            workEntry,
            workspaceRoot,
            previewText,
            viewedImage ? viewedImagePath : null,
            privateLabel,
          )
      : null;
  // Projected rows expand to the item inspector, so only offer a disclosure
  // when it has something to show, even if that output still has to load.
  // Reads and skills still fetch the output the timeline withheld.
  const plainOutputFetches =
    plainOutput !== undefined &&
    workEntry.projectedItem !== undefined &&
    turnItemNeedsDetailFetch(workEntry.projectedItem.item);
  const canExpandProjectedItem =
    plainOutput !== undefined
      ? Boolean(plainOutput || viewedImage || workEntry.questionAnswer || plainOutputFetches)
      : workEntry.projectedItem === undefined
        ? canExpand
        : isReasoning
          ? Boolean(workEntry.detail?.trim())
          : Boolean(
              viewedImage ||
              workEntry.questionAnswer ||
              turnItemHasDetail(workEntry.projectedItem.item),
            );
  // Reserve destructive row styling for severe failures, not routine tool errors.
  const iconWrapperClass = cn(
    "flex size-4 items-center justify-center",
    showWarningIndicator
      ? "text-warning"
      : showDestructiveRowStyle
        ? "text-destructive"
        : showFailedIndicator
          ? failedToolIconClassName
          : workEntry.tone === "tool"
            ? "text-icon-muted"
            : iconConfig.className,
  );
  const headingClass = showWarningIndicator
    ? "font-medium text-warning-foreground"
    : showDestructiveRowStyle
      ? "font-medium text-destructive"
      : workLogEntryIsToolLike(workEntry)
        ? "text-secondary-label"
        : "text-foreground/80";
  const threadLabel = isReasoning ? null : threadReadLabel(previewText, threadTarget);
  const accessiblePreview = [threadLabel?.text ?? previewText, answerPreview]
    .filter(Boolean)
    .join(": ");
  const accessibleDisplayText = showFailedIndicator
    ? `${accessiblePreview}, tool call failed`
    : accessiblePreview;
  const boardNoteItem = workEntry.projectedItem?.item;
  const boardRef = ctx.teamBoardThreadRef;
  const opensBoard =
    boardRef !== null && boardNoteItem !== undefined && teamBoardNote(boardNoteItem) !== undefined;
  const rowToggleProps = opensBoard
    ? {
        role: "button" as const,
        tabIndex: 0 as const,
        "aria-label": `${accessibleDisplayText}. Open the team board`,
        onClick: () => openTeamBoard(boardRef, null),
        onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openTeamBoard(boardRef, null);
          }
        },
      }
    : canExpandProjectedItem
      ? {
          role: "button" as const,
          tabIndex: 0 as const,
          "aria-label": accessibleDisplayText,
          "aria-expanded": expanded,
          onClick: toggleExpanded,
          onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              toggleExpanded();
            }
          },
        }
      : {};

  return (
    <WorkLogRow
      data-v2-item-type={workEntry.projectedItem?.item.type}
      data-v2-item-visibility={workEntry.projectedItem?.visibility}
      {...rowToggleProps}
      icon={
        <span
          className={iconWrapperClass}
          role={showFailedIndicator ? "img" : undefined}
          aria-label={showFailedIndicator ? "Tool call failed" : undefined}
        >
          <ToolActivityIconView
            icon={entryToolIcon}
            fallbackName={entryIconName}
            className="block size-4 shrink-0 stroke-2"
            muted
          />
        </span>
      }
      label={
        <div className="min-w-0 flex-1 overflow-hidden">
          <p className="flex min-w-0 w-full items-baseline gap-1.5 text-sm leading-relaxed">
            <span
              className={cn(answerPreview ? "min-w-0" : "min-w-0 flex-1", "truncate", headingClass)}
            >
              {isReasoning && !expanded ? (
                <ReactMarkdown
                  remarkPlugins={[
                    [remarkGfm, { singleTilde: false }],
                    remarkKeepWindowsPaths,
                    [
                      remarkThoughtPreview,
                      workEntry.toolLifecycleStatus === "inProgress" ? "Thinking" : "Thought",
                    ],
                  ]}
                >
                  {thoughtLabelSource(workEntry.detail ?? previewText)}
                </ReactMarkdown>
              ) : threadLabel ? (
                <ThreadReadLabel
                  label={threadLabel}
                  environmentId={ctx.activeThreadEnvironmentId}
                  linked
                />
              ) : (
                workLabel(workEntry, previewText, workspaceRoot)
              )}
            </span>
            {answerPreview ? (
              <span
                className={cn(
                  "min-w-0 truncate",
                  !expanded &&
                    workEntry.questionAnswer &&
                    hasQuestionAnswer(workEntry.questionAnswer)
                    ? "text-foreground"
                    : "text-muted-foreground",
                )}
              >
                {answerPreview}
              </span>
            ) : null}
          </p>
        </div>
      }
      trailing={
        <>
          {createdThread ? (
            <button
              type="button"
              className="shrink-0 rounded-sm text-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              aria-label={`Open ${createdThread.title ?? "created chat"}`}
              onClick={(event) => {
                event.stopPropagation();
                ctx.onOpenThread(createdThread.targetThreadId);
              }}
              onKeyDown={stopRowToggle}
            >
              Open chat
            </button>
          ) : null}
          {notifiedSubagentThreadId ? (
            <InlineButton
              aria-label="Open subagent chat"
              onClick={(event) => {
                event.stopPropagation();
                ctx.onOpenThread(notifiedSubagentThreadId);
              }}
              onKeyDown={stopRowToggle}
            >
              Open subagent
            </InlineButton>
          ) : null}
          {showFailedIndicator &&
          !showDestructiveRowStyle &&
          !toolIconAcceptsTint(entryToolIcon) ? (
            <XIcon aria-hidden className={cn("size-3 shrink-0", failedToolIconClassName)} />
          ) : null}
          <TimelineRowTimestamp createdAt={workEntry.createdAt} timestampFormat={timestampFormat} />
          {workEntry.questionAnswer ? (
            <ChangeAnswerButton requestId={workEntry.questionAnswer.requestId} />
          ) : null}
          <span
            className={cn(
              "flex size-4 shrink-0 items-center justify-center",
              !canExpandProjectedItem && "invisible",
            )}
            aria-hidden
          >
            <ChevronRightIcon
              className={cn(
                "size-3 shrink-0 text-icon-muted opacity-40 transition-[transform,opacity] duration-150 ease-out motion-reduce:transition-none group-hover/timeline-row:opacity-90",
                expanded && "rotate-90 opacity-90",
              )}
            />
          </span>
        </>
      }
    >
      {expanded && workEntry.questionAnswer ? (
        <QuestionAnswerHistory answer={workEntry.questionAnswer} />
      ) : null}
      {expanded && isReasoning ? <ReasoningTraceContent entries={[workEntry]} /> : null}
      {expanded &&
      !isReasoning &&
      !workEntry.questionAnswer &&
      canExpandProjectedItem &&
      (expandedBody ||
        plainOutputFetches ||
        (workEntry.projectedItem && plainOutput === undefined)) ? (
        <ToolOutputDisclosureContext value={outputDisclosure}>
          <WorkLogDetails kind="panel">
            {workEntry.projectedItem && plainOutput === undefined ? (
              <V2ItemInspector
                projectedItem={workEntry.projectedItem}
                environmentId={ctx.activeThreadEnvironmentId}
                cwd={ctx.markdownCwd}
                workspaceRoot={workspaceRoot}
                onOpenThread={ctx.onOpenThread}
                onOpenTurnDiff={ctx.onOpenTurnDiff}
                onRollbackCheckpoint={ctx.onRollbackCheckpoint}
                onImageExpand={ctx.onImageExpand}
              />
            ) : (
              <>
                {expandedBody ? (
                  <ToolOutputText text={expandedBody} className={toolCallExpandedBodyClassName} />
                ) : null}
                {plainOutputFetches && workEntry.projectedItem ? (
                  <FetchedToolOutput
                    projectedItem={workEntry.projectedItem}
                    environmentId={ctx.activeThreadEnvironmentId}
                    onImageExpand={onImageExpand}
                  />
                ) : null}
              </>
            )}
          </WorkLogDetails>
        </ToolOutputDisclosureContext>
      ) : null}
    </WorkLogRow>
  );
}

function QuestionAnswerHistory({
  answer,
}: {
  answer: import("@t3tools/contracts").UserInputAttachmentAnswerPayload;
}) {
  const privateLabel = usePrivacyLabel();
  const { activeThreadEnvironmentId, markdownCwd, onImageExpand, skills, threadRef } =
    use(TimelineRowCtx);
  const attachments = useMemo(() => Object.values(answer.attachmentsByQuestionId).flat(), [answer]);
  const pickedImages = useMemo(
    () => Object.values(answer.pickedImagesByQuestionId ?? {}).flat(),
    [answer],
  );
  const pickedUrls = useAssetUrls(
    activeThreadEnvironmentId,
    useMemo(() => pickedImages.map(questionImageResource), [pickedImages]),
  );
  const resources = useMemo(
    () =>
      attachments.map((attachment) => ({
        _tag: "attachment" as const,
        attachmentId: attachment.id,
      })),
    [attachments],
  );
  const urls = useAssetUrls(activeThreadEnvironmentId, resources);
  return (
    <div className="ms-7 mt-2 space-y-2" onClick={stopRowToggle}>
      {[
        ...new Set([
          ...Object.keys(answer.questionTextById ?? {}),
          ...Object.keys(answer.answers),
          ...Object.keys(answer.attachmentsByQuestionId),
        ]),
      ].map((questionId) => {
        const questionText = answer.questionTextById?.[questionId];
        const answerText = getQuestionAnswerText(answer.answers[questionId]);
        return (
          <div key={questionId} className="space-y-1">
            {questionText ? (
              <ChatMarkdown
                text={questionText}
                cwd={markdownCwd}
                threadRef={threadRef ?? undefined}
                lineBreaks
                parseRawHtml={false}
                skills={skills}
                onImageExpand={onImageExpand}
                className="text-muted-foreground"
              />
            ) : null}
            {answerText ? (
              <div className="ms-3 flex flex-wrap items-center gap-2">
                <ChatMarkdown
                  text={answerText}
                  cwd={markdownCwd}
                  threadRef={threadRef ?? undefined}
                  lineBreaks
                  writtenListNumbers
                  parseRawHtml={false}
                  skills={skills}
                  onImageExpand={onImageExpand}
                  className="w-auto min-w-0 text-muted-foreground"
                />
                {(answer.pickedImagesByQuestionId?.[questionId] ?? []).map((image) => {
                  const url = pickedUrls[pickedImages.indexOf(image)] ?? null;
                  return url === null ? null : (
                    <button
                      key={image.attachmentId}
                      type="button"
                      aria-label={`Enlarge ${privateLabel("File", image.name, image.name)}`}
                      className="h-10 w-16 cursor-zoom-in overflow-hidden rounded-md border border-border/60 bg-muted/40"
                      onClick={() => {
                        const preview = buildQuestionImagePreview(
                          pickedImages.map((entry, index) => ({
                            image: entry,
                            url: pickedUrls[index] ?? null,
                          })),
                          image,
                          activeThreadEnvironmentId,
                        );
                        if (preview) onImageExpand(preview);
                      }}
                    >
                      <img src={url} alt="" className="size-full object-contain" />
                    </button>
                  );
                })}
              </div>
            ) : null}
            <div data-thread-find-ignore className="flex flex-wrap gap-2">
              {(answer.attachmentsByQuestionId[questionId] ?? []).map((attachment) => {
                const url = urls[attachments.indexOf(attachment)];
                const save = url?.startsWith("blob:");
                return (
                  <a
                    key={attachment.id}
                    href={url ?? undefined}
                    download={save ? attachment.name : undefined}
                    target={save ? undefined : "_blank"}
                    rel="noreferrer"
                    className="text-sm underline"
                  >
                    {attachment.type === "image" && url ? (
                      <img
                        src={url}
                        alt={privateLabel("File", attachment.name, attachment.name)}
                        className="h-20 max-w-32 rounded object-contain"
                      />
                    ) : (
                      privateLabel("File", attachment.name, attachment.name)
                    )}
                  </a>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

const projectThreadTimelineRows = createThreadProjectionCache(deriveMessagesTimelineRowsWithState);
