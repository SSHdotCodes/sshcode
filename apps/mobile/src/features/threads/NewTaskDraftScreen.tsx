import { findAcpApprovalModes } from "@t3tools/shared/acpComposer";
import { useModelMentionCatalog } from "./use-model-mention-catalog";
import { composerDockFill, resolveNewChatLayout, scratchHeroTextHeight } from "./new-chat-layout";
import {
  estimatedComposerCardHeight,
  EXPANDED_COMPOSER_EDITOR_STYLE,
} from "../../native/composerEditorLayout";
import { useChatBackdropEnabled, useNewChatDashboardEnabled } from "./useNewChatDashboard";
import { markCloudSettle } from "./NewChatBackdrop";
import { NewChatBackdrop, NewChatDashboard } from "./NewChatDashboard";
import {
  buildModelOptions,
  modelOptionIconSource,
  resolveProvidersEnabledForProject,
} from "../../lib/modelOptions";
import { cn } from "../../lib/cn";
import {
  flushComposerEditorInput,
  persistScheduledComposerMessage,
  scheduledComposerMessageReason,
} from "./scheduledComposerMessage";
import { scheduledMessageUnavailableReason } from "@t3tools/client-runtime/scheduled-message";
import { ScheduleMessageSheet } from "./ScheduleMessageSheet";
import { threadEnvironment } from "../../state/threads";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { CommandId, ThreadId } from "@t3tools/contracts";
import { usePrivacyLabel } from "../../state/use-privacy-mode";
import { ComposerModelControl } from "../../components/ComposerModelControl";
import { composerAcpInstanceName } from "../../lib/providerInstanceName";
import { ImageMarkupDraftKey } from "../../components/ImageMarkupContext";
import { HarnessMascot } from "../../components/HarnessMascot";
import { harnessMascotAgentId } from "@t3tools/shared/harnessMascots";
import { MascotCompanion } from "../../components/MascotCompanion";
import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { streamedFileUploadBytes } from "@t3tools/client-runtime/state/attachments";
import {
  nextPastedTextFileName,
  pastedTextDisposition,
  replaceTextSelection,
} from "@t3tools/client-runtime/text-paste";
import { NativeHeaderToolbar, NativeStackScreenOptions } from "../../native/StackHeader";
import {
  CommonActions,
  StackActions,
  useFocusEffect,
  useNavigation,
  usePreventRemove,
  type NavigationAction,
} from "@react-navigation/native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Platform,
  Pressable,
  ScrollView,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type ViewInstance,
} from "react-native";
import {
  KeyboardController,
  KeyboardStickyView,
  useKeyboardState,
} from "react-native-keyboard-controller";
import Animated from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useFontFamily } from "../../lib/useFontFamily";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";

import {
  ComposerEditor,
  type ComposerEditorHandle,
  type ComposerTextPaste,
} from "../../components/ComposerEditor";
import { composerContextImportsAtom } from "../../state/use-composer-drafts";
import {
  composerContextSendBlockReason,
  type ComposerDocumentAttachment,
} from "../../lib/composerContext";
import {
  ComposerActionButton,
  ComposerInlineControl,
  ComposerToolbarRow,
} from "../../components/ComposerToolbar";
import { AndroidScreenHeader } from "../../components/AndroidScreenHeader";
import { MaterialScreenContent } from "../../components/MaterialScreenContent";
import { ComposerAttachmentButton } from "../../components/ComposerAttachmentButton";
import {
  ComposerAttachmentStrip,
  ComposerAudioInput,
} from "../../components/ComposerAttachmentStrip";
import { composerStripAttachments } from "../../lib/composerImages";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import {
  composerAttachmentUploadBlockReason,
  composerAttachmentsStillUploading,
  composerAttachmentUploadsAtom,
} from "../../state/composer-attachment-uploads";
import { FilePreviewModal, type FilePreviewSource } from "../../components/FilePreviewModal";
import { VideoPreviewModal, type VideoPreviewSource } from "../../components/VideoPreviewModal";
import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { harnessMascotIdentity, harnessThemeDriver } from "@t3tools/shared/harnessThemes";
import { isClaudeUltrathinkPrompt } from "@t3tools/shared/model";
import { hasProviderUsageLimits, isUsageLimitsCommand } from "@t3tools/shared/usageLimits";
import { DraftConflict } from "../../components/DraftConflict";
import { COMPOSER_LAYOUT_TRANSITION, ComposerSurface } from "./ThreadComposer";
import { playThreadFeedback } from "./useThreadFeedback";
import { ProviderCreditNotice } from "./ComposerUsageLimits";
import { ComposerCommandPopover } from "./ComposerCommandPopover";
import { useComposerCommandMenu } from "./use-composer-command-menu";
import {
  ComposerDictationCancelAction,
  ComposerDictationPrimaryAction,
  ComposerDictationStatus,
  ComposerDictationToolbar,
} from "../voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";
import {
  useThreadSettingsSheetPresentation,
  type NavigationWithFinishTransitioning,
} from "./use-thread-settings-sheet-presentation";
import { makeTurnCommandMetadata } from "../../lib/commandMetadata";
import {
  convertPastedImagesToAttachments,
  createPastedTextComposerAttachment,
  pickComposerFiles,
  pickComposerMedia,
  removePersistedComposerAttachmentFile,
  type DraftComposerFileAttachment,
} from "../../lib/composerImages";
import { useScaledTextRole } from "../settings/appearance/useScaledTextRole";
import {
  clearComposerDraftContent,
  captureComposerDraftInsertion,
  countComposerDraftAttachmentsAfterSelection,
  getComposerDraftSnapshot,
  composerDraftsAtom,
  isComposerDraftEmpty,
  isNewTaskDraftKey,
  mergeComposerDraftContent,
  restoreComposerDraftSnapshot,
  updateComposerDraftSettings,
  scheduleUnusedComposerAttachmentCleanup,
  type ComposerDraft,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { useEnvironmentServerConfig, useProjects, useServerConfigs } from "../../state/entities";
import { useProjectClone } from "../../state/projectClones";
import { projectEnvironment } from "../../state/projects";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSharedSkillsCatalog } from "../../state/useSharedSkills";
import { ProjectCloneBanner } from "../../components/ProjectCloneBanner";
import {
  describeUnavailableModelSelection,
  isModelSelectionUnavailable,
} from "../../lib/modelOptions";
import { armAgentAwarenessLiveActivityForLocalWork } from "../agent-awareness/remoteRegistration";
import { freshThreadCreations } from "../../state/pending-thread-creation";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { useRemoteConnectionStatus } from "../../state/use-remote-environment-registry";
import { useWorkspaceState } from "../../state/workspace";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  HarnessThemeScope,
  useAppearancePreferences,
} from "../settings/appearance/AppearancePreferencesProvider";
import { useNewTaskFlow } from "./new-task-flow-provider";
import { PlanTip } from "./PlanTip";
import { autoModelOutcome } from "../autoModel/autoModel.logic";
import { autoTaskKind } from "@t3tools/shared/autoModel/taskKind";
import { AutoModelSuggestion } from "../autoModel/AutoModelSuggestion";
import { useAutoModelEnabled } from "../autoModel/AutoModelToggle";
import { clearAutoModelDraft, readAutoModelDraft } from "../autoModel/autoModelDraftState";
import {
  nextEnvironmentId,
  useHardwareKeyboardCommand,
} from "../keyboard/hardwareKeyboardCommands";
import { resolveProjectThreadCreationBranch } from "./projectThreadCreationValidation";
import {
  resolveDraftOpenFallback,
  resolveDraftProjectSelection,
  resolveDraftScratchFallback,
  resolveInitialProjectFallback,
  resolvePendingTaskFallback,
  resolveScratchStart,
} from "./new-task-project-selection";
import {
  newTaskModelFallbackNote,
  resolveNewTaskBranchLabel,
  resolveNewTaskWorkspaceLabel,
} from "./new-task-context-presentation";
import { useIncomingShare } from "../sharing/IncomingShareProvider";
import { selectIncomingShareAttachmentsForServer } from "../sharing/incoming-share-model";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  isCompressingComposerVideo,
  useCompressingComposerVideo,
  withComposerVideoPreparation,
} from "../../state/composer-video-preparation";
import { serverEnvironment } from "../../state/server";
import { fileRoutePathSegments } from "../files/filePath";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { accountAcceptsModel } from "@t3tools/shared/accountBalance";

function NewTaskWorkspaceIcon(props: {
  readonly workspaceMode: "local" | "worktree";
  readonly worktreePath: string | null;
  readonly size: number;
}) {
  if (props.workspaceMode === "local" && props.worktreePath === null) {
    return (
      <SymbolView
        name="folder"
        size={props.size}
        tintColorClassName="accent-icon-muted"
        type="monochrome"
      />
    );
  }

  const boxSize = (14 * props.size) / 16;
  return (
    <View
      className="size-4"
      style={Platform.OS === "android" ? { width: boxSize, height: boxSize } : undefined}
    >
      <SymbolView
        name="folder"
        size={props.size}
        tintColorClassName="accent-icon-muted"
        type="monochrome"
      />
      <View
        className="absolute -right-1 -bottom-1"
        style={
          Platform.OS === "android" ? { right: -boxSize / 4, bottom: -boxSize / 4 } : undefined
        }
      >
        <SymbolView
          name="arrow.triangle.branch"
          size={Math.round((9 * props.size) / 16)}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      </View>
    </View>
  );
}

type NewTaskDraftScreenProps = {
  readonly initialProjectRef?: {
    readonly environmentId?: string;
    readonly projectId?: string;
    readonly branch?: string | null;
    readonly worktreePath?: string | null;
    /** The project was just added by a clone that is still running. */
    readonly cloning?: boolean;
  };
  /** Queued outbox message id when editing an existing pending task. */
  readonly pendingTaskId?: string;
  /** Existing new-task draft key to resume (a Draft row in the thread list). */
  readonly draftId?: string;
  /** Durable native share inbox item to merge into this project draft. */
  readonly incomingShareId?: string;
};

/** The draft's harness look: Claude Code on a model that isn't Claude keeps the user's theme. */
function draftHarnessDriver(
  flow: ReturnType<typeof useNewTaskFlow>,
  config: unknown,
): string | null {
  const driver =
    flow.selectedProviderStatus?.driver ?? flow.selectedModelOption?.providerDriver ?? null;
  if (driver === null) return null;
  const selection = flow.selectedModelOption?.selection;
  return harnessThemeDriver({
    driver,
    instanceId: selection?.instanceId ?? flow.selectedProviderStatus?.instanceId ?? null,
    model: selection?.model ?? null,
    agentId: harnessMascotAgentId(driver, config),
  });
}

export function NewTaskDraftScreen(props: NewTaskDraftScreenProps) {
  const flow = useNewTaskFlow();
  const serverConfig = useEnvironmentServerConfig(flow.selectedProject?.environmentId ?? null);
  const instanceId =
    flow.selectedModelOption?.selection.instanceId ?? flow.selectedProviderStatus?.instanceId;
  return (
    <HarnessThemeScope
      driver={draftHarnessDriver(
        flow,
        instanceId ? serverConfig?.settings.providerInstances[instanceId]?.config : null,
      )}
    >
      <NewTaskDraftContent {...props} />
    </HarnessThemeScope>
  );
}

function NewTaskDraftContent(props: NewTaskDraftScreenProps) {
  const privateLabel = usePrivacyLabel();
  const projects = useProjects();
  const flow = useNewTaskFlow();
  const navigation = useNavigation();
  const {
    consumeShare,
    getShare,
    isLoading: isIncomingShareInboxLoading,
    releaseShareReservation,
    reserveShare,
  } = useIncomingShare();
  const screenRef = useRef<ViewInstance>(null);
  const insets = useSafeAreaInsets();
  const isKeyboardVisible = useKeyboardState((state) => state.isVisible);
  const { fontScale, height: windowHeight } = useWindowDimensions();
  // Room for the dashboard's cards; it reports the height it really takes.
  const dashboardRoom = Math.min(440, Math.max(200, windowHeight * 0.46));
  const [dashboardShownHeight, setDashboardShownHeight] = useState<number | null>(null);
  const [composerDockHeight, setComposerDockHeight] = useState<number | null>(null);
  /** The resting composer's top in this screen, so the hero fits above it. */
  const [composerTop, setComposerTop] = useState<number | null>(null);
  /** The scratch hero without its mascot, so the mascot can give way when the composer grows. */
  const [heroTextHeight, setHeroTextHeight] = useState<number | null>(null);
  const dashboardHeight = dashboardShownHeight ?? Math.min(340, dashboardRoom);
  const controlsBottomPadding = Math.max(insets.bottom, 10);
  const [newChatDashboardEnabled] = useNewChatDashboardEnabled();
  // The model button's left edge in the toolbar, so the suggestion above it lines up.
  const modelButtonOffsetsRef = useRef({ group: 0, button: 0 });
  const [modelButtonX, setModelButtonX] = useState(0);
  const onModelGroupLayout = useCallback((event: LayoutChangeEvent) => {
    modelButtonOffsetsRef.current.group = event.nativeEvent.layout.x;
    const { group, button } = modelButtonOffsetsRef.current;
    setModelButtonX(group + button);
  }, []);
  const onModelButtonLayout = useCallback((event: LayoutChangeEvent) => {
    modelButtonOffsetsRef.current.button = event.nativeEvent.layout.x;
    const { group, button } = modelButtonOffsetsRef.current;
    setModelButtonX(group + button);
  }, []);
  const [chatBackdropEnabled] = useChatBackdropEnabled();
  const showsBackdrop =
    (newChatDashboardEnabled || chatBackdropEnabled) && !flow.editingPendingTask;
  const showsDashboard =
    newChatDashboardEnabled &&
    !isKeyboardVisible &&
    !flow.editingPendingTask &&
    flow.selectedEnvironmentId !== null;
  const layout = resolveNewChatLayout({
    platform: Platform.OS,
    windowHeight,
    showsDashboard,
    fontScale,
    composerTop,
    isProjectDraft: !flow.isScratchDraft,
    scratchHeroTextHeight: heroTextHeight,
  });
  const dashboardHeroClearance =
    dashboardHeight +
    (Platform.OS === "ios"
      ? (composerDockHeight ?? estimatedComposerCardHeight(layout.composerPaddingTop) + 10) + 12
      : 236);
  const keyboardOpenedOffset = Math.max(0, controlsBottomPadding - 8);
  const { projectScopes, selectedProject, selectedProjectKey, setProject } = flow;
  // The picker and sidebar name a project by its repository scope; a workspace
  // inside it (e.g. apps/server) is titled by its folder, which reads as
  // ambiguous on its own.
  const selectedProjectLabel = useMemo(() => {
    if (!selectedProject) return null;
    const scope = projectScopes.find((candidate) =>
      candidate.projectRefs.some(
        (ref) =>
          ref.environmentId === selectedProject.environmentId &&
          ref.projectId === selectedProject.id,
      ),
    );
    return scope?.title ?? selectedProject.title;
  }, [projectScopes, selectedProject]);
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const { state: catalogState } = useWorkspaceState();
  const serverConfigs = useServerConfigs();
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const machineEnvironments = connectedEnvironments;
  const scratchStart = useMemo(
    () =>
      resolveScratchStart({
        environments: machineEnvironments,
        usualEnvironmentId: flow.usualEnvironmentId,
        preferredEnvironmentId: flow.preferredEnvironmentId,
        selectedEnvironmentId: flow.selectedEnvironmentId,
        offersScratch: (environmentId) => {
          const environment = machineEnvironments.find(
            (candidate) => candidate.environmentId === environmentId,
          );
          return (
            environment !== undefined &&
            availableScratchWorkspaceRoot(
              environment.connectionState,
              serverConfigs.get(environmentId),
            ) !== null
          );
        },
        projects,
        isScratchProject: (project) =>
          isScratchProject(project, serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot),
      }),
    [
      flow.selectedEnvironmentId,
      flow.usualEnvironmentId,
      flow.preferredEnvironmentId,
      machineEnvironments,
      projects,
      serverConfigs,
    ],
  );
  const environmentsSettling =
    catalogState.isLoadingConnections ||
    catalogState.connectingEnvironments.some(
      (environment) => environment.connectionState === "connecting",
    );
  const selectedEnvironmentServerConfig = useEnvironmentServerConfig(
    selectedProject?.environmentId ?? null,
  );
  const [autoModelEnabled] = useAutoModelEnabled(selectedProject?.environmentId ?? null);
  // Which of the user's accounts this chat could start a model on: its project, hidden models.
  const acceptsAccount = useMemo(
    () =>
      accountAcceptsModel(
        selectedEnvironmentServerConfig?.settings,
        flow.selectedProject?.id ?? null,
      ),
    [selectedEnvironmentServerConfig?.settings, flow.selectedProject?.id],
  );
  const planTipProviders = useMemo(
    () =>
      resolveProvidersEnabledForProject(
        selectedEnvironmentServerConfig,
        flow.selectedProject?.id ?? null,
      ),
    [selectedEnvironmentServerConfig, flow.selectedProject?.id],
  );
  const environmentConnected =
    selectedProject !== null &&
    connectedEnvironments.find(
      (environment) => environment.environmentId === selectedProject.environmentId,
    )?.connectionState === "connected";
  const canOperate = useEnvironmentScope(
    selectedProject?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const taskPermissionReason =
    environmentConnected && !canOperate ? "This connection cannot start chats." : null;
  const modelUnavailable = environmentConnected && flow.selectedModelOption?.isUnavailable === true;
  // A project added by cloning exists before its files do: the prompt can be
  // written meanwhile, but Start waits for the clone.
  const projectCloneState = useProjectClone(
    selectedProject
      ? { environmentId: selectedProject.environmentId, projectId: selectedProject.id }
      : null,
  );
  const projectClone = projectCloneState === "pending" ? null : projectCloneState;
  // Before the clone stream delivers, only the project this draft was opened
  // for by Add Project is known to be cloning; any other project (offline
  // included) must still be able to queue a task.
  const awaitingKnownClone =
    projectCloneState === "pending" &&
    props.initialProjectRef?.cloning === true &&
    selectedProject !== null &&
    selectedProject.id === props.initialProjectRef.projectId &&
    selectedProject.environmentId === props.initialProjectRef.environmentId;
  const cloneBlocksStart =
    awaitingKnownClone || (projectClone !== null && projectClone.phase !== "done");
  const cancelProjectClone = useAtomCommand(sourceControlEnvironment.cancelProjectClone, {
    reportFailure: false,
  });
  const retryProjectClone = useAtomCommand(sourceControlEnvironment.retryProjectClone, {
    reportFailure: false,
  });
  // The banner only reflects the server's state, so a request that never got
  // there needs its own feedback.
  const runCloneAction = async (
    title: string,
    action: () => Promise<AsyncResult.AsyncResult<unknown, unknown>>,
  ) => {
    const result = await action();
    if (AsyncResult.isFailure(result)) {
      const error = Cause.squash(result.cause);
      Alert.alert(title, error instanceof Error ? error.message : "An error occurred.");
    }
  };
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });
  const createScheduledThread = useAtomCommand(threadEnvironment.create, { reportFailure: false });
  const upsertScheduledMessage = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    reportFailure: false,
  });
  const recordAutoModelFeedback = useAtomCommand(serverEnvironment.recordAutoModelFeedback, {
    reportFailure: false,
  });
  const setChatControls = useAtomCommand(serverEnvironment.chatControlsCommand, {
    reportFailure: false,
  });
  const [scheduleOpen, setScheduleOpen] = useState(false);
  // Subagents stay on for a new chat; the chat's Agents sheet has the rarely used switch.
  // An edited pending task keeps the choice it was queued with.
  const subagentsOff = flow.editingPendingTask?.creation?.subagentsOff === true;
  // The delete is awaited; by then the picker may point somewhere else, and
  // only the removed project's draft should leave the screen.
  const selectedProjectRef = useRef(selectedProject);
  useEffect(() => {
    selectedProjectRef.current = selectedProject;
  }, [selectedProject]);
  const removeClonedProject = async () => {
    if (!selectedProject) return;
    const removed = selectedProject;
    const result = await deleteProject({
      environmentId: removed.environmentId,
      input: { projectId: removed.id },
    });
    if (AsyncResult.isFailure(result)) {
      const error = Cause.squash(result.cause);
      Alert.alert(
        "Failed to remove project",
        error instanceof Error ? error.message : "An error occurred.",
      );
      return;
    }
    const current = selectedProjectRef.current;
    if (current?.id === removed.id && current.environmentId === removed.environmentId) {
      navigation.dispatch(StackActions.replace("Home"));
    }
  };
  const uploadStates = useAtomValue(composerAttachmentUploadsAtom);
  const attachmentBlockReason = selectedProject
    ? composerAttachmentUploadBlockReason({
        environmentId: selectedProject.environmentId,
        attachments: flow.attachments,
        connected: environmentConnected,
        serverConfig: selectedEnvironmentServerConfig,
        states: uploadStates,
      })
    : null;
  // A connected composer with uploads still in flight queues the task rather
  // than making the user wait: the outbox drain finishes the upload and sends.
  const attachmentsUploading =
    environmentConnected &&
    selectedProject !== null &&
    composerAttachmentsStillUploading({
      environmentId: selectedProject.environmentId,
      attachments: flow.attachments,
      serverConfig: selectedEnvironmentServerConfig,
      states: uploadStates,
    });
  const queuesInsteadOfStarting = !environmentConnected || attachmentsUploading;
  const promptInputRef = useRef<ComposerEditorHandle>(null);
  const flushingInputRef = useRef(false);
  const loadedBranchesProjectKeyRef = useRef<string | null>(null);
  const [isComposerFocused, setIsComposerFocused] = useState(false);
  const [previewVideo, setPreviewVideo] = useState<VideoPreviewSource | null>(null);
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const wasFocusedBeforePreviewRef = useRef(false);
  const openVideoPreview = useCallback(
    (attachment: DraftComposerFileAttachment, sourceIdentifier: string) => {
      wasFocusedBeforePreviewRef.current = isComposerFocused;
      setPreviewFile(null);
      setPreviewVideo((current) => current ?? { type: "local", attachment, sourceIdentifier });
    },
    [isComposerFocused],
  );
  const openFilePreview = useCallback(
    (source: FilePreviewSource) => {
      wasFocusedBeforePreviewRef.current = isComposerFocused;
      setPreviewVideo(null);
      setPreviewFile((current) => current ?? source);
    },
    [isComposerFocused],
  );
  const closeMediaPreview = useCallback(() => {
    setPreviewVideo(null);
    setPreviewFile(null);
    if (wasFocusedBeforePreviewRef.current) {
      setTimeout(() => {
        if (navigation.isFocused()) promptInputRef.current?.focus();
      }, 100);
    }
  }, [navigation]);
  const settingsSheetPresentation = useThreadSettingsSheetPresentation({
    editorRef: promptInputRef,
    isEditorFocused: isComposerFocused,
  });
  useEffect(() => {
    if (Platform.OS !== "ios") {
      return;
    }

    navigation.getParent()?.setOptions({ gestureEnabled: !isKeyboardVisible });
  }, [isKeyboardVisible, navigation]);
  useEffect(() => {
    return () => {
      if (Platform.OS === "ios") {
        navigation.getParent()?.setOptions({ gestureEnabled: true });
      }
    };
  }, [navigation]);
  const settingsRoutePresentedRef = useRef(false);
  useEffect(() => {
    if (!settingsSheetPresentation.isVisible || settingsRoutePresentedRef.current) {
      return;
    }

    settingsRoutePresentedRef.current = true;
    navigation.dispatch(StackActions.push("ThreadSettings"));
  }, [navigation, settingsSheetPresentation.isVisible]);
  useFocusEffect(
    useCallback(() => {
      if (!settingsRoutePresentedRef.current) {
        return;
      }

      settingsRoutePresentedRef.current = false;
      settingsSheetPresentation.onDismissed();
    }, [settingsSheetPresentation.onDismissed]),
  );
  useEffect(
    () =>
      // UIKit's completion callback for the sheet dismissal, surfaced by the
      // native-stack patch. This is when the queued keyboard restore runs.
      (navigation as unknown as NavigationWithFinishTransitioning).addListener(
        "finishTransitioning",
        settingsSheetPresentation.onStackTransitionsFinished,
      ),
    [navigation, settingsSheetPresentation.onStackTransitionsFinished],
  );
  const [importingShareKey, setImportingShareKey] = useState<string | null>(null);
  const [isCancellingShareImport, setIsCancellingShareImport] = useState(false);
  const [cancelledIncomingShareId, setCancelledIncomingShareId] = useState<string | null>(null);
  const [scratchFallback, setScratchFallback] = useState<{
    readonly preserveDraftId: string | null;
    readonly releaseStaleShareReservation: boolean;
    readonly replaceRoute: boolean;
  } | null>(null);
  const [fallbackNavigationAction, setFallbackNavigationAction] = useState<NavigationAction | null>(
    null,
  );
  const scratchFallbackInFlightRef = useRef(false);
  const scratchFallbackMountedRef = useRef(true);
  const [submitNavigationAction, setSubmitNavigationAction] = useState<NavigationAction | null>(
    null,
  );
  const [shareImportAttempt, setShareImportAttempt] = useState(0);
  const startedShareImportKeyRef = useRef<string | null>(null);
  const cancellingShareImportKeyRef = useRef<string | null>(null);
  const shareImportDraftBackupRef = useRef(new Map<string, ComposerDraft>());
  const activeShareImportTokenRef = useRef<symbol | null>(null);
  const shareImportMountedRef = useRef(true);
  const pendingPastedTextAttachmentCountRef = useRef(0);
  const [pendingPastedTextAttachmentCount, setPendingPastedTextAttachmentCount] = useState(0);
  const pastedTextFileNamesRef = useRef<{ draftKey: string | null; names: Set<string> }>({
    draftKey: null,
    names: new Set(),
  });
  const latestDraftKeyRef = useRef(flow.draftKey);
  const latestIncomingShareIdRef = useRef(props.incomingShareId);
  latestDraftKeyRef.current = flow.draftKey;
  latestIncomingShareIdRef.current = props.incomingShareId;
  const isImportingShare = importingShareKey !== null;
  const alertedUnavailableIncomingShareIdRef = useRef<string | null>(null);
  // The share this screen already moved into its draft. Sending clears the
  // draft (and its importedShareIds receipt) a frame before the screen leaves,
  // and the inbox entry is long gone by then; without this the re-render in
  // between reads as "shared content vanished" and alerts on every send.
  const consumedIncomingShareIdRef = useRef<string | null>(null);
  const incomingShare = props.incomingShareId ? getShare(props.incomingShareId) : null;
  const requestedInitialProjectAvailable = Boolean(
    props.initialProjectRef?.environmentId &&
    props.initialProjectRef.projectId &&
    projects.some(
      (project) =>
        project.environmentId === props.initialProjectRef?.environmentId &&
        project.id === props.initialProjectRef?.projectId,
    ),
  );
  const isFallbackNavigationActive =
    (scratchFallback !== null || fallbackNavigationAction !== null) &&
    !requestedInitialProjectAvailable;
  const isIncomingShareAwaitingServerConfig = Boolean(
    incomingShare?.attachments.some((attachment) => attachment.type === "file") &&
    selectedEnvironmentServerConfig === null,
  );
  const isIncomingShareTransferPending = Boolean(
    incomingShare &&
    cancelledIncomingShareId !== props.incomingShareId &&
    !isIncomingShareAwaitingServerConfig,
  );
  const contextImports = useAtomValue(composerContextImportsAtom);
  const compressingVideo = useCompressingComposerVideo(flow.draftKey);
  const isImportingContext = flow.draftKey ? contextImports[flow.draftKey] === true : false;
  const isComposerInteractionLocked =
    isIncomingShareTransferPending || flow.submitting || isImportingContext;
  // Hardware keyboard: step to the next machine, from the one a switch in
  // progress is heading to so repeated presses keep advancing.
  const { environments, selectedEnvironmentId, switchEnvironment, switchingToEnvironmentId } = flow;
  const cycleEnvironment = useCallback(() => {
    if (isComposerInteractionLocked) return true;
    const next = nextEnvironmentId(environments, switchingToEnvironmentId ?? selectedEnvironmentId);
    if (next !== null) void switchEnvironment(next);
    return true;
  }, [
    environments,
    isComposerInteractionLocked,
    selectedEnvironmentId,
    switchEnvironment,
    switchingToEnvironmentId,
  ]);
  const cycleEnvironmentCommands = useMemo(
    () => (environments.length > 1 ? (["cycleHost"] as const) : []),
    [environments.length],
  );
  useHardwareKeyboardCommand(cycleEnvironmentCommands, cycleEnvironment);
  // Also guard while a submit is in flight: an Android back press or iOS
  // Cancel would otherwise abandon the screen while the task still starts.
  // T3 owns /usage-limits only where Limits has data for the selected provider.
  const offersUsageLimits =
    flow.selectedProviderStatus !== null &&
    hasProviderUsageLimits(
      flow.selectedProviderStatus.driver,
      selectedEnvironmentServerConfig?.providers ?? [],
      selectedEnvironmentServerConfig?.usageLimitSources ?? [],
    );
  const composerWorkspaceCwd =
    (flow.workspaceMode === "worktree"
      ? selectedProject?.workspaceRoot
      : (flow.selectedWorktreePath ?? selectedProject?.workspaceRoot)) || null;
  // Media needs its thumbnail; every other file already reads as its inline chip.
  const stripAttachments = useMemo(
    () => composerStripAttachments(flow.attachments),
    [flow.attachments],
  );
  const modelCatalogInput = useModelMentionCatalog(selectedEnvironmentServerConfig?.settings);
  const draftModelLabel = flow.selectedModelOption?.label ?? "Choose model";
  const draftAcpInstanceName = composerAcpInstanceName({
    providerDriver: flow.selectedModelOption?.providerDriver,
    providerIconUrl: flow.selectedModelOption?.providerIconUrl,
    providerLabel: flow.selectedModelOption?.providerLabel ?? "",
    instanceId: flow.selectedModelOption?.providerKey,
    providers: selectedEnvironmentServerConfig?.providers,
  });
  const mentionModelOptions = useMemo(
    () =>
      buildModelOptions(
        selectedEnvironmentServerConfig,
        null,
        undefined,
        selectedProject?.id ?? null,
      ),
    [selectedEnvironmentServerConfig, selectedProject?.id],
  );
  const sharedSkills = useSharedSkillsCatalog(selectedProject?.environmentId ?? null);
  const composerMenu = useComposerCommandMenu({
    sharedSkills,
    modelOptions: mentionModelOptions,
    modelCatalogInput,
    modelProviders: selectedEnvironmentServerConfig?.providers,
    draftMessage: flow.prompt,
    ownerKey: flow.draftKey,
    environmentId: selectedProject?.environmentId ?? null,
    pullRequestProjectId: selectedEnvironmentServerConfig?.environment.capabilities.pullRequests
      ? (selectedProject?.id ?? null)
      : null,
    pullRequestRepository: selectedProject?.repositoryIdentity?.displayName ?? null,
    projectCwd: composerWorkspaceCwd,
    selectedProviderStatus: flow.selectedProviderStatus,
    hasThread: false,
    hasCompactableConversation: false,
    offersUsageLimits: offersUsageLimits,
    enabled: isComposerFocused && !isComposerInteractionLocked,
    onChangeDraftMessage: flow.setPrompt,
    onUpdateInteractionMode: flow.planModeEnabled ? flow.setInteractionMode : undefined,
  });
  const voiceInput = useVoiceInputController({
    ownerKey: flow.draftKey,
    label:
      selectedProjectLabel && !flow.isScratchDraft
        ? `New chat in ${selectedProjectLabel}`
        : "New chat",
    readDraftMessage: () => (flow.draftKey ? getComposerDraftSnapshot(flow.draftKey).text : null),
    subscribeToDraftChanges: (onChange) => appAtomRegistry.subscribe(composerDraftsAtom, onChange),
    selection: composerMenu.selection,
    disabled: isIncomingShareTransferPending || isImportingShare || flow.submitting,
    onChangeDraftMessage: flow.setPrompt,
    onChangeSelection: composerMenu.onSelectionChange,
  });
  const voicePresentation = resolveVoiceComposerPresentation(
    voiceInput.state,
    voiceInput.elapsedSeconds,
  );
  const isVoiceInputPresented = voicePresentation.statusLabel !== null;
  const preventRemove =
    (isIncomingShareTransferPending && !isFallbackNavigationActive) ||
    isCancellingShareImport ||
    flow.submitting;
  usePreventRemove(preventRemove, () => undefined);
  useEffect(() => {
    if (preventRemove || submitNavigationAction === null) {
      return;
    }
    // Give the guard update a frame to reach the parent sheet before navigating,
    // just like the project-picker fallback below.
    const frame = requestAnimationFrame(() => {
      setSubmitNavigationAction(null);
      (navigation.getParent() ?? navigation).dispatch(submitNavigationAction);
    });
    return () => cancelAnimationFrame(frame);
  }, [navigation, preventRemove, submitNavigationAction]);
  const hasImportedIncomingShare = Boolean(
    props.incomingShareId &&
    (consumedIncomingShareIdRef.current === props.incomingShareId ||
      (flow.draftKey &&
        getComposerDraftSnapshot(flow.draftKey).importedShareIds?.includes(props.incomingShareId))),
  );
  const isIncomingShareUnavailable = Boolean(
    props.incomingShareId &&
    !isIncomingShareInboxLoading &&
    !incomingShare &&
    !hasImportedIncomingShare,
  );
  const isIncomingShareReady =
    !props.incomingShareId ||
    (hasImportedIncomingShare && !incomingShare) ||
    isIncomingShareUnavailable;
  const appliedInitialProjectKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (cancelledIncomingShareId === props.incomingShareId) {
      navigation.goBack();
    }
  }, [cancelledIncomingShareId, navigation, props.incomingShareId]);
  const {
    beginEditingPendingTask,
    cancelEditingPendingTask,
    editingPendingTask,
    openDraft,
    openDraftOnProject,
  } = flow;
  const activeDraftWithContentId = useCallback((): string | null => {
    const draftKey = latestDraftKeyRef.current;
    if (!draftKey || !isNewTaskDraftKey(draftKey)) {
      return null;
    }
    return isComposerDraftEmpty(getComposerDraftSnapshot(draftKey)) ? null : draftKey;
  }, []);
  useEffect(() => {
    if (preventRemove || fallbackNavigationAction === null) {
      return;
    }
    // Let usePreventRemove commit its disabled state before replacing this
    // route, otherwise the transfer guard can swallow the fallback action.
    const frame = requestAnimationFrame(() => {
      setFallbackNavigationAction(null);
      navigation.dispatch(fallbackNavigationAction);
    });
    return () => cancelAnimationFrame(frame);
  }, [fallbackNavigationAction, navigation, preventRemove]);
  useEffect(() => {
    if (scratchFallback === null || scratchFallbackInFlightRef.current) {
      return;
    }
    if (scratchFallback.releaseStaleShareReservation && requestedInitialProjectAvailable) {
      setScratchFallback(null);
      return;
    }
    const outcome =
      scratchFallback.preserveDraftId === null &&
      !scratchFallback.releaseStaleShareReservation &&
      scratchFallback.replaceRoute
        ? resolvePendingTaskFallback({
            scratchStart,
            environmentsSettling,
          })
        : resolveDraftScratchFallback({
            scratchStart,
            environmentsSettling,
            preserveDraftId: scratchFallback.preserveDraftId,
          });
    if (outcome.kind === "wait") {
      return;
    }

    const openMachinePicker = (preserveDraftId: string | null) => {
      setFallbackNavigationAction(
        StackActions.replace("NewTask", {
          ...(props.incomingShareId ? { incomingShareId: props.incomingShareId } : {}),
          ...(preserveDraftId ? { draftId: preserveDraftId } : {}),
          pickMachine: "1",
        }),
      );
    };

    const finishWithScratchProject = async (
      project: EnvironmentProject,
      preserveDraftId: string | null,
    ) => {
      if (
        scratchFallback.releaseStaleShareReservation &&
        incomingShare?.destination &&
        (incomingShare.destination.environmentId !== project.environmentId ||
          incomingShare.destination.projectId !== project.id)
      ) {
        try {
          await releaseShareReservation(incomingShare.id, incomingShare.destination);
        } catch {
          if (scratchFallbackMountedRef.current) {
            scratchFallbackInFlightRef.current = false;
            openMachinePicker(preserveDraftId);
          }
          return;
        }
      }
      if (!scratchFallbackMountedRef.current) {
        return;
      }
      if (preserveDraftId) {
        openDraftOnProject(preserveDraftId, project);
      } else {
        setProject(project);
      }
      if (scratchFallback.replaceRoute) {
        setFallbackNavigationAction(
          StackActions.replace("NewTaskDraft", {
            environmentId: project.environmentId,
            projectId: project.id,
            title: project.title,
            instant: "1",
            ...(preserveDraftId ? { draftId: preserveDraftId } : {}),
            ...(props.incomingShareId ? { incomingShareId: props.incomingShareId } : {}),
          }),
        );
        return;
      }
      scratchFallbackInFlightRef.current = false;
      setScratchFallback(null);
    };

    if (outcome.kind === "pick_machine") {
      scratchFallbackInFlightRef.current = true;
      openMachinePicker(outcome.preserveDraftId);
      return;
    }

    scratchFallbackInFlightRef.current = true;
    if (outcome.kind === "open_scratch") {
      if (outcome.refresh) {
        void openScratch({ environmentId: outcome.project.environmentId, input: {} });
      }
      void finishWithScratchProject(outcome.project, outcome.preserveDraftId);
      return;
    }

    void openScratch({ environmentId: outcome.environmentId, input: {} }).then((result) => {
      if (!scratchFallbackMountedRef.current) {
        return;
      }
      if (result._tag === "Success") {
        void finishWithScratchProject(result.value, outcome.preserveDraftId);
        return;
      }
      scratchFallbackInFlightRef.current = false;
      openMachinePicker(outcome.preserveDraftId);
    });
  }, [
    environmentsSettling,
    incomingShare,
    openDraftOnProject,
    openScratch,
    props.incomingShareId,
    releaseShareReservation,
    requestedInitialProjectAvailable,
    scratchFallback,
    scratchStart,
    setProject,
  ]);
  useEffect(() => {
    if (!shareImportMountedRef.current) {
      startedShareImportKeyRef.current = null;
    }
    shareImportMountedRef.current = true;
    scratchFallbackMountedRef.current = true;
    return () => {
      appliedInitialProjectKeyRef.current = null;
      shareImportMountedRef.current = false;
      scratchFallbackMountedRef.current = false;
      scratchFallbackInFlightRef.current = false;
      activeShareImportTokenRef.current = null;
      cancellingShareImportKeyRef.current = null;
    };
  }, []);

  // A Draft row opens its own draft; a fresh New Task never reuses one.
  // Drafts hydrate from disk and projects arrive with the shell snapshot, so
  // on a cold launch the draft or its project can be missing for a moment;
  // wait for hydration and retry while projects load. Attempt each id once
  // after that so a draft discarded mid-session does not keep bouncing.
  const attemptedDraftIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!props.draftId || props.pendingTaskId) {
      return;
    }
    const draftId = props.draftId;
    if (attemptedDraftIdRef.current === draftId) {
      return;
    }
    let cancelled = false;
    void waitForComposerDraftsLoaded().then(() => {
      if (cancelled || attemptedDraftIdRef.current === draftId) {
        return;
      }
      const draftOpened = openDraft(draftId);
      const snapshot = getComposerDraftSnapshot(draftId);
      const outcome = resolveDraftOpenFallback({
        draftId,
        draftOpened,
        draftHasProjectStamp: snapshot.project !== undefined,
        draftHasContent: isNewTaskDraftKey(draftId) && !isComposerDraftEmpty(snapshot),
        projectsCount: projects.length,
        environmentsSettling,
        hasPendingShellSnapshot: catalogState.hasPendingShellSnapshot,
        scratchStart,
      });
      if (outcome.kind === "opened") {
        attemptedDraftIdRef.current = draftId;
        return;
      }
      if (outcome.kind === "wait") {
        return;
      }
      attemptedDraftIdRef.current = draftId;
      setScratchFallback(
        (current) =>
          current ?? {
            preserveDraftId: outcome.preserveDraftId,
            releaseStaleShareReservation: false,
            replaceRoute: true,
          },
      );
    });
    return () => {
      cancelled = true;
    };
  }, [
    catalogState.hasPendingShellSnapshot,
    environmentsSettling,
    openDraft,
    projects,
    props.draftId,
    props.pendingTaskId,
    scratchStart,
  ]);

  const attemptedPendingTaskIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!props.pendingTaskId || editingPendingTask?.messageId === props.pendingTaskId) {
      return;
    }
    // Attempt each pending task once: after it is delivered or deleted the
    // editing session legitimately ends, and re-running must not navigate.
    if (attemptedPendingTaskIdRef.current === props.pendingTaskId) {
      return;
    }
    attemptedPendingTaskIdRef.current = props.pendingTaskId;
    if (!beginEditingPendingTask(props.pendingTaskId)) {
      // The queued task no longer exists (sent or deleted before opening).
      setScratchFallback(
        (current) =>
          current ?? {
            preserveDraftId: null,
            releaseStaleShareReservation: false,
            replaceRoute: true,
          },
      );
    }
  }, [beginEditingPendingTask, editingPendingTask?.messageId, props.pendingTaskId]);

  useEffect(() => {
    if (!props.pendingTaskId) return;
    return () => {
      // Allow a later navigation for the same pending task to re-hydrate it.
      attemptedPendingTaskIdRef.current = null;
      cancelEditingPendingTask();
    };
  }, [props.pendingTaskId, cancelEditingPendingTask]);

  const { themeAppearance } = useAppearancePreferences();
  const theme = useUniwindTheme();
  const foregroundColor = theme["--color-foreground"];
  const regularFontFamily = useFontFamily("regular");
  const bodyText = useScaledTextRole("body");

  // A new navigation to this mounted screen delivers a fresh initialProjectRef
  // reference — treat it as a new request and let it apply again.
  const lastInitialProjectRefRef = useRef(props.initialProjectRef);

  useEffect(() => {
    // Pending-task editing and draft resumption own project selection (and
    // must not fall through to the scratch fallback while their hydration is
    // in flight).
    if (props.pendingTaskId || props.draftId) {
      return;
    }
    if (lastInitialProjectRefRef.current !== props.initialProjectRef) {
      lastInitialProjectRefRef.current = props.initialProjectRef;
      appliedInitialProjectKeyRef.current = null;
    }
    const initialEnvironmentId = props.initialProjectRef?.environmentId;
    const initialProjectId = props.initialProjectRef?.projectId;
    if (initialEnvironmentId && initialProjectId) {
      const directProject =
        projects.find(
          (project) =>
            project.environmentId === initialEnvironmentId && project.id === initialProjectId,
        ) ?? null;

      const initialOutcome = resolveInitialProjectFallback({
        directProject,
        projectsCount: projects.length,
        environmentsSettling,
        hasPendingShellSnapshot: catalogState.hasPendingShellSnapshot,
        scratchStart,
        preserveDraftId: activeDraftWithContentId(),
      });
      if (initialOutcome.kind === "apply") {
        const target = initialOutcome.project;
        // Apply the route's project once. Re-applying on every change would
        // instantly revert environment/project switches made in the picker.
        const directProjectKey = `${target.environmentId}:${target.id}`;
        if (appliedInitialProjectKeyRef.current === directProjectKey) {
          return;
        }
        if (props.initialProjectRef?.branch) {
          if (
            selectedProject?.environmentId !== target.environmentId ||
            selectedProject.id !== target.id
          ) {
            setProject(target);
            return;
          }
          if (!flow.draftKey) return;
          // The route completes checkout before mounting this composer. Local
          // mode reuses an existing worktree; worktree mode would create another.
          updateComposerDraftSettings(flow.draftKey, {
            workspaceSelection: {
              mode: "local",
              branch: props.initialProjectRef.branch,
              worktreePath: props.initialProjectRef.worktreePath ?? null,
              startFromOrigin: false,
            },
          });
        }
        appliedInitialProjectKeyRef.current = directProjectKey;
        if (
          selectedProject?.environmentId === target.environmentId &&
          selectedProject.id === target.id
        ) {
          return;
        }
        setProject(target);
        return;
      }

      if (initialOutcome.kind === "wait") {
        return;
      }

      // Never fall through to the flow provider's temporary first-project
      // default or a project list. Recover to a project-less draft on the usual
      // machine, keeping any existing draft content and incoming share intact.
      setScratchFallback(
        (current) =>
          current ?? {
            preserveDraftId: initialOutcome.preserveDraftId,
            releaseStaleShareReservation: true,
            replaceRoute: true,
          },
      );
      return;
    }

    const selection = resolveDraftProjectSelection(selectedProjectKey, projects);
    if (selection.kind === "preserve") {
      return;
    }

    setScratchFallback(
      (current) =>
        current ?? {
          preserveDraftId: activeDraftWithContentId(),
          releaseStaleShareReservation: false,
          replaceRoute: false,
        },
    );
  }, [
    activeDraftWithContentId,
    catalogState.hasPendingShellSnapshot,
    environmentsSettling,
    projects,
    flow.draftKey,
    props.initialProjectRef,
    props.incomingShareId,
    props.pendingTaskId,
    props.draftId,
    scratchStart,
    selectedProject,
    selectedProjectKey,
    setProject,
  ]);

  useEffect(() => {
    if (!selectedProject) {
      loadedBranchesProjectKeyRef.current = null;
      return;
    }
    const projectKey = `${selectedProject.environmentId}:${selectedProject.id}`;
    if (loadedBranchesProjectKeyRef.current === projectKey) {
      return;
    }
    loadedBranchesProjectKeyRef.current = projectKey;
    flow.loadBranches();
  }, [flow.loadBranches, selectedProject]);

  useEffect(() => {
    const shareId = props.incomingShareId;
    const draftKey = flow.draftKey;
    const destinationProject = selectedProject;
    const initialEnvironmentId = props.initialProjectRef?.environmentId;
    const initialProjectId = props.initialProjectRef?.projectId;
    const selectedProjectMatchesRoute =
      !initialEnvironmentId ||
      !initialProjectId ||
      (destinationProject?.environmentId === initialEnvironmentId &&
        destinationProject.id === initialProjectId);
    if (
      !shareId ||
      !draftKey ||
      !destinationProject ||
      !selectedProjectMatchesRoute ||
      cancelledIncomingShareId === shareId
    ) {
      return;
    }
    const importKey = `${shareId}:${draftKey}`;
    if (
      startedShareImportKeyRef.current === importKey ||
      cancellingShareImportKeyRef.current === importKey
    ) {
      return;
    }

    if (!incomingShare) {
      if (isIncomingShareUnavailable && alertedUnavailableIncomingShareIdRef.current !== shareId) {
        alertedUnavailableIncomingShareIdRef.current = shareId;
        Alert.alert(
          "Shared content unavailable",
          "The shared content is no longer in the inbox. You can keep editing this draft.",
        );
      }
      return;
    }

    if (
      incomingShare.attachments.some((attachment) => attachment.type === "file") &&
      selectedEnvironmentServerConfig === null
    ) {
      return;
    }

    if (alertedUnavailableIncomingShareIdRef.current === shareId) {
      alertedUnavailableIncomingShareIdRef.current = null;
    }
    startedShareImportKeyRef.current = importKey;
    const draftBackup =
      shareImportDraftBackupRef.current.get(importKey) ?? getComposerDraftSnapshot(draftKey);
    shareImportDraftBackupRef.current.set(importKey, draftBackup);
    const importToken = Symbol(importKey);
    let didReserveShare = false;
    let didConsumeShare = false;
    let needsDraftRestore = false;
    activeShareImportTokenRef.current = importToken;
    setImportingShareKey(importKey);
    void (async () => {
      await reserveShare(shareId, {
        environmentId: String(destinationProject.environmentId),
        projectId: String(destinationProject.id),
      });
      didReserveShare = true;
      if (
        !shareImportMountedRef.current ||
        activeShareImportTokenRef.current !== importToken ||
        latestDraftKeyRef.current !== draftKey ||
        latestIncomingShareIdRef.current !== shareId
      ) {
        return;
      }
      const selectedAttachments = selectIncomingShareAttachmentsForServer({
        attachments: incomingShare.attachments,
        serverConfig: appAtomRegistry.get(
          serverEnvironment.configValueAtom(destinationProject.environmentId),
        ),
      });
      if (selectedAttachments.status === "pending") {
        throw new Error("Server attachment support is still loading.");
      }
      needsDraftRestore = true;
      const { skippedAttachmentCount } = await mergeComposerDraftContent(draftKey, {
        text: incomingShare.text,
        attachments: selectedAttachments.attachments,
        sourceShareId: shareId,
      });
      if (
        !shareImportMountedRef.current ||
        activeShareImportTokenRef.current !== importToken ||
        latestDraftKeyRef.current !== draftKey ||
        latestIncomingShareIdRef.current !== shareId
      ) {
        // The durable reservation makes an interrupted transfer resume only
        // in this project instead of copying into a second project draft.
        return;
      }
      await consumeShare(shareId);
      didConsumeShare = true;
      consumedIncomingShareIdRef.current = shareId;
      // The consumed inbox draft was the last owner of files that never made
      // it into the composer draft (unsupported server, oversize, limit
      // skips). Release them before any early return: an unmount or a
      // superseding import must not leak them, and the sweep re-checks
      // ownership so it cannot delete a file another draft picked up.
      const retainedAttachmentIds = new Set(
        getComposerDraftSnapshot(draftKey).attachments.map((attachment) => attachment.id),
      );
      scheduleUnusedComposerAttachmentCleanup(
        incomingShare.attachments.filter((attachment) => !retainedAttachmentIds.has(attachment.id)),
      );
      if (!shareImportMountedRef.current || activeShareImportTokenRef.current !== importToken) {
        return;
      }
      const warnings = [...incomingShare.warnings, ...selectedAttachments.warnings];
      if (skippedAttachmentCount > 0) {
        warnings.push(
          `${skippedAttachmentCount} shared file${skippedAttachmentCount === 1 ? " was" : "s were"} skipped because this draft reached the attachment limit.`,
        );
      }
      if (warnings.length > 0) {
        Alert.alert("Some shared content was skipped", warnings.join("\n"));
      }
      shareImportDraftBackupRef.current.delete(importKey);
    })()
      .catch((error) => {
        if (!shareImportMountedRef.current || activeShareImportTokenRef.current !== importToken) {
          return;
        }
        Alert.alert(
          "Could not import shared content",
          error instanceof Error ? error.message : "The shared content could not be saved.",
          [
            {
              text: "Cancel import",
              style: "cancel",
              onPress: () => {
                const cancelImport = async (): Promise<void> => {
                  if (!shareImportMountedRef.current) {
                    return;
                  }
                  // Latch synchronously before restoring the draft. The
                  // restore publishes atom state and can re-run the import
                  // effect before React commits the cancelling state update.
                  cancellingShareImportKeyRef.current = importKey;
                  setIsCancellingShareImport(true);
                  try {
                    if (needsDraftRestore) {
                      // The restore drops the share's merged-in attachments
                      // from the draft. Sweep them only when the inbox entry
                      // was consumed: before that, the inbox still references
                      // these files and must keep them for a later import.
                      const mergedAttachments = getComposerDraftSnapshot(draftKey).attachments;
                      await restoreComposerDraftSnapshot(draftKey, draftBackup);
                      needsDraftRestore = false;
                      if (didConsumeShare) {
                        scheduleUnusedComposerAttachmentCleanup(mergedAttachments);
                      }
                    }
                    if (didReserveShare) {
                      await releaseShareReservation(shareId, {
                        environmentId: String(destinationProject.environmentId),
                        projectId: String(destinationProject.id),
                      });
                    }
                    shareImportDraftBackupRef.current.delete(importKey);
                    if (shareImportMountedRef.current) {
                      setIsCancellingShareImport(false);
                      setCancelledIncomingShareId(shareId);
                    }
                  } catch (cancelError) {
                    if (!shareImportMountedRef.current) {
                      return;
                    }
                    Alert.alert(
                      "Could not cancel import",
                      cancelError instanceof Error
                        ? cancelError.message
                        : "The shared content could not be restored safely.",
                      [
                        {
                          text: "Retry import",
                          onPress: () => {
                            cancellingShareImportKeyRef.current = null;
                            setIsCancellingShareImport(false);
                            setShareImportAttempt((attempt) => attempt + 1);
                          },
                        },
                        {
                          text: "Retry cancel",
                          onPress: () => void cancelImport(),
                        },
                      ],
                      { cancelable: false },
                    );
                  }
                };
                void cancelImport();
              },
            },
            {
              text: "Retry",
              onPress: () => setShareImportAttempt((attempt) => attempt + 1),
            },
          ],
          { cancelable: false },
        );
      })
      .finally(() => {
        if (startedShareImportKeyRef.current === importKey) {
          // Every terminal path, including an invalidated operation, must
          // release the synchronous start latch so this transfer can retry.
          startedShareImportKeyRef.current = null;
        }
        if (shareImportMountedRef.current && activeShareImportTokenRef.current === importToken) {
          activeShareImportTokenRef.current = null;
          setImportingShareKey(null);
        }
      });
  }, [
    consumeShare,
    cancelledIncomingShareId,
    flow.draftKey,
    hasImportedIncomingShare,
    incomingShare,
    isIncomingShareInboxLoading,
    isIncomingShareUnavailable,
    props.incomingShareId,
    props.initialProjectRef?.environmentId,
    props.initialProjectRef?.projectId,
    releaseShareReservation,
    reserveShare,
    selectedEnvironmentServerConfig,
    selectedProject,
    shareImportAttempt,
  ]);

  const selectedEnvironmentLabel = privateLabel(
    "Computer",
    String(flow.selectedEnvironmentId),
    flow.environments.find(
      (environment) => environment.environmentId === flow.selectedEnvironmentId,
    )?.environmentLabel ?? "Environment",
  );
  const modelFallbackNote = newTaskModelFallbackNote(
    flow.unavailableSwitchedModel,
    selectedEnvironmentLabel,
    flow.selectedModelOption?.label ?? flow.selectedModel?.model ?? null,
  );
  const availableCurrentBranchName =
    flow.availableBranches.find((branch) => branch.current)?.name ??
    flow.availableBranches.find((branch) => branch.isDefault)?.name ??
    null;
  const selectedBranchName = resolveProjectThreadCreationBranch({
    workspaceMode: flow.workspaceMode,
    selectedBranch:
      flow.selectedBranchName ??
      (flow.workspaceMode === "worktree" ? availableCurrentBranchName : null),
    currentCheckoutBranch: flow.currentCheckoutBranchName,
  });
  const selectedBranchLabel = resolveNewTaskBranchLabel({
    branchName: selectedBranchName,
    startFromOrigin: flow.startFromOrigin,
    workspaceMode: flow.workspaceMode,
    pullRequestReference: flow.pullRequestReference,
  });
  const workspaceLabel = resolveNewTaskWorkspaceLabel({
    workspaceMode: flow.workspaceMode,
    worktreePath: flow.selectedWorktreePath,
  });
  const showBranchLoading = flow.branchesLoading && flow.availableBranches.length === 0;

  const {
    appendAttachments,
    draftKey: currentDraftKey,
    modelOptions: flowModelOptions,
    selectedModel: flowSelectedModel,
    setSelectedModelKey,
  } = flow;
  const handlePickAttachments = useCallback(
    async (source: "library" | "camera" | "files" = "library"): Promise<void> => {
      if (!currentDraftKey || isComposerInteractionLocked || voiceInput.isBusy) {
        return;
      }
      const capabilities = selectedEnvironmentServerConfig?.environment.capabilities;
      const maxBytes = capabilities?.fileAttachments?.maxUploadBytes;
      if (source === "files" && maxBytes === undefined) {
        Alert.alert("File attachments are not available on this server.");
        return;
      }
      const insertion = captureComposerDraftInsertion(currentDraftKey);
      const existingCount = countComposerDraftAttachmentsAfterSelection(currentDraftKey, insertion);
      const { error, rejectedCount } = await withComposerVideoPreparation(
        currentDraftKey,
        async (onCompressing) => {
          const result =
            source === "files"
              ? await pickComposerFiles({ existingCount, maxBytes, onCompressing })
              : await pickComposerMedia({
                  source,
                  existingCount,
                  maxVideoBytes: capabilities?.attachmentUploads === true ? maxBytes : undefined,
                  onCompressing,
                });
          const attachments = "files" in result ? result.files : result.attachments;
          if (!shareImportMountedRef.current || latestDraftKeyRef.current !== currentDraftKey) {
            scheduleUnusedComposerAttachmentCleanup(attachments);
            return { error: null, rejectedCount: 0 };
          }
          return {
            error: result.error,
            rejectedCount: attachments.length > 0 ? appendAttachments(attachments, insertion) : 0,
          };
        },
      );
      const problems = [
        ...(error ? [error] : []),
        ...(rejectedCount > 0
          ? [`You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} files per message.`]
          : []),
      ];
      if (problems.length > 0) {
        Alert.alert(
          source === "files" ? "Could not attach file" : "Could not attach photo or video",
          problems.join("\n\n"),
        );
      }
    },
    [
      appendAttachments,
      currentDraftKey,
      isComposerInteractionLocked,
      selectedEnvironmentServerConfig,
      voiceInput.isBusy,
    ],
  );
  const handlePickCamera = useCallback(
    () => handlePickAttachments("camera"),
    [handlePickAttachments],
  );
  const handlePickFiles = useCallback(
    () => handlePickAttachments("files"),
    [handlePickAttachments],
  );
  const handleOpenSchedule = useCallback(() => {
    void Promise.resolve(promptInputRef.current?.flushPendingInput()).finally(() => {
      promptInputRef.current?.blur();
      setScheduleOpen(true);
    });
  }, []);
  const draftModelId = flow.selectedModel?.model;
  const draftModelIconUrl = flow.selectedModelOption?.providerIconUrl;
  const draftModelDriver = flow.selectedModelOption?.providerDriver;
  const renderDraftModelIcon = useCallback(
    (size: number) => (
      <ProviderIcon
        model={modelOptionIconSource(flow.selectedModelOption, draftModelId)}
        iconUrl={draftModelIconUrl}
        provider={draftModelDriver}
        size={size}
      />
    ),
    [draftModelDriver, draftModelIconUrl, draftModelId, flow.selectedModelOption],
  );
  const handlePickDashboardAccount = useCallback(
    (instanceId: string) => {
      const option = flowSelectedModel
        ? flowModelOptions.find(
            (candidate) =>
              candidate.selection.instanceId === instanceId &&
              candidate.selection.model === flowSelectedModel.model,
          )
        : undefined;
      // The Usage card names the account: this chat stays on it.
      if (option) setSelectedModelKey(option.key, flowSelectedModel?.options, true);
    },
    [flowModelOptions, flowSelectedModel, setSelectedModelKey],
  );
  const draftPromptHint = isClaudeUltrathinkPrompt(flow.prompt) ? "ultrathink" : undefined;
  // The draft spans the sheet (see its route options) and pads its own content, so the
  // smoke and UIKit's header blur run under a side strip such as the folded iPhone Duo's.
  const sideInset = Platform.OS === "ios" ? { left: insets.left, right: insets.right } : null;

  const handleNativePasteImages = useCallback(
    async (uris: ReadonlyArray<string>) => {
      try {
        const insertion = flow.draftKey ? captureComposerDraftInsertion(flow.draftKey) : undefined;
        const images = await convertPastedImagesToAttachments({
          uris,
          existingCount:
            flow.draftKey && insertion
              ? countComposerDraftAttachmentsAfterSelection(flow.draftKey, insertion)
              : flow.attachments.length,
        });
        if (images.length > 0) {
          flow.appendAttachments(images, insertion);
        }
      } catch (error) {
        console.error("[native paste] error converting images", error);
      }
    },
    [flow],
  );

  const handleNativePasteText = useCallback(
    async (paste: ComposerTextPaste) => {
      const draftKey = flow.draftKey;
      if (!draftKey) return;
      const insertion = { text: paste.value, ...paste.selection };
      const insertPaste = () => {
        const insertion = replaceTextSelection({
          value: paste.value,
          selection: paste.selection,
          text: paste.text,
        });
        const selection = { start: insertion.cursor, end: insertion.cursor };
        flow.setPrompt(insertion.value);
        composerMenu.onSelectionChange(selection);
      };
      const capabilities = selectedEnvironmentServerConfig?.environment.capabilities;
      const advertisedMax =
        capabilities?.attachmentUploads === true
          ? capabilities.fileAttachments?.maxUploadBytes
          : undefined;
      const maxBytes = advertisedMax === undefined ? null : streamedFileUploadBytes(advertisedMax);
      const wouldExceedInputLimit =
        paste.value.length -
          Math.max(0, paste.selection.end - paste.selection.start) +
          paste.text.length >
        PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
      const canAttach =
        maxBytes !== null &&
        countComposerDraftAttachmentsAfterSelection(draftKey, insertion) <
          PROVIDER_SEND_TURN_MAX_ATTACHMENTS &&
        new TextEncoder().encode(paste.text).byteLength <= maxBytes;
      if (
        pastedTextDisposition({
          text: paste.text,
          wouldExceedInputLimit,
          canAttach: true,
        }) === "attachment"
      ) {
        if (canAttach && maxBytes !== null) {
          pendingPastedTextAttachmentCountRef.current += 1;
          setPendingPastedTextAttachmentCount(pendingPastedTextAttachmentCountRef.current);
          try {
            if (pastedTextFileNamesRef.current.draftKey !== draftKey) {
              pastedTextFileNamesRef.current = { draftKey, names: new Set() };
            }
            const reservedNames = pastedTextFileNamesRef.current.names;
            for (const attachment of flow.attachments) reservedNames.add(attachment.name);
            const name = nextPastedTextFileName([...reservedNames]);
            reservedNames.add(name);
            const attachment = await createPastedTextComposerAttachment({
              text: paste.text,
              name,
              maxBytes,
            });
            if (latestDraftKeyRef.current !== draftKey) {
              await removePersistedComposerAttachmentFile(attachment.fileUri);
              return;
            }
            if (flow.appendAttachments([attachment], insertion) > 0) {
              await removePersistedComposerAttachmentFile(attachment.fileUri);
              Alert.alert(
                "Could not attach pasted text",
                `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} files per message.`,
              );
            }
          } catch (error) {
            Alert.alert(
              "Could not attach pasted text",
              error instanceof Error ? error.message : "Try again.",
            );
          } finally {
            pendingPastedTextAttachmentCountRef.current = Math.max(
              0,
              pendingPastedTextAttachmentCountRef.current - 1,
            );
            setPendingPastedTextAttachmentCount(pendingPastedTextAttachmentCountRef.current);
          }
        } else if (!wouldExceedInputLimit) {
          insertPaste();
        } else {
          Alert.alert(
            wouldExceedInputLimit
              ? "Pasted text is too large for this message"
              : "Could not attach pasted text",
            wouldExceedInputLimit
              ? "Remove some text or an attachment, then paste again."
              : "Remove an attachment or use a smaller paste, then try again.",
          );
        }
        return;
      }

      insertPaste();
    },
    [composerMenu, flow, selectedEnvironmentServerConfig],
  );

  async function scheduleMessage(runAt: string, commandId: CommandId): Promise<void> {
    const unavailable = scheduledMessageUnavailableReason(selectedEnvironmentServerConfig);
    if (unavailable) throw new Error(unavailable);
    await promptInputRef.current?.flushPendingInput();
    const project = flow.selectedProject;
    const draftKey = flow.draftKey;
    if (
      !project ||
      !draftKey ||
      !environmentConnected ||
      !readEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope)
    )
      throw new Error("Connect to the environment before scheduling.");
    const readPendingWork = () => ({
      pastedTextAttachments: pendingPastedTextAttachmentCountRef.current,
      compressingVideo: isCompressingComposerVideo(draftKey),
      importingContext: appAtomRegistry.get(composerContextImportsAtom)[draftKey] === true,
    });
    const draft = getComposerDraftSnapshot(draftKey);
    const contentReason = scheduledComposerMessageReason(draft, readPendingWork());
    if (contentReason) throw new Error(contentReason);
    if (flow.editingPendingTask)
      throw new Error("Finish editing the queued task before scheduling.");
    const message = flow.buildPendingTaskMessage(
      { ...makeTurnCommandMetadata(), commandId, threadId: `scheduled-message:${commandId}` },
      { currentCheckoutBranch: flow.currentCheckoutBranchName },
    );
    if (
      !message?.creation ||
      !message.modelSelection ||
      !message.runtimeMode ||
      !message.interactionMode
    )
      throw new Error("Choose a project and model first.");
    const { modelSelection, runtimeMode, interactionMode } = message;
    const creation = message.creation;
    if (creation.workspaceMode === "worktree" && !creation.branch)
      throw new Error("Choose a base branch before scheduling.");
    if (creation.pullRequestReference)
      throw new Error("Choose a branch instead of a pull request before scheduling.");
    const title = deriveThreadTitleSeed({ text: message.text, attachments: [] });
    const threadId = ThreadId.make(message.threadId);
    const scheduled = await persistScheduledComposerMessage({
      draft,
      readDraft: () => getComposerDraftSnapshot(draftKey),
      readPendingWork,
      prepare: async () => {
        const created = await createScheduledThread({
          environmentId: project.environmentId,
          input: {
            commandId: CommandId.make(`scheduled-message-thread:${commandId}`),
            threadId,
            projectId: project.id,
            title,
            modelSelection,
            runtimeMode,
            interactionMode,
            branch: creation.branch,
            worktreePath: creation.worktreePath,
            createdAt: message.createdAt,
          },
        });
        if (created._tag === "Failure") throw squashAtomCommandFailure(created);
        if (subagentsOff) {
          const switched = await setChatControls({
            environmentId: project.environmentId,
            input: { action: "subagents", threadId, enabled: false },
          });
          if (switched._tag === "Failure") throw squashAtomCommandFailure(switched);
        }
      },
      persist: () =>
        upsertScheduledMessage({
          environmentId: project.environmentId,
          input: {
            commandId,
            title,
            prompt: message.text,
            enabled: true,
            schedule: { type: "once", runAt, prepareWorkspace: true },
            projectId: project.id,
            threadId,
            modelSelection,
            runtimeMode,
            interactionMode,
            creationSource: "mobile",
            workspaceStrategy: creation.worktreePath
              ? { type: "existing_worktree", worktreePath: creation.worktreePath }
              : creation.workspaceMode === "worktree" && creation.branch
                ? {
                    type: "worktree",
                    baseRef: creation.branch,
                    startFromOrigin: creation.startFromOrigin ?? false,
                  }
                : { type: "root", ...(creation.branch ? { branch: creation.branch } : {}) },
          },
        }),
    });
    if (scheduled._tag === "Failure") throw squashAtomCommandFailure(scheduled);
    const currentDraft = getComposerDraftSnapshot(draftKey);
    if (
      currentDraft.text === draft.text &&
      scheduledComposerMessageReason(currentDraft, readPendingWork()) === null
    )
      clearComposerDraftContent(draftKey, {
        clearModelSelection: true,
        clearWorkspaceSelection: true,
      });
    setSubmitNavigationAction(
      StackActions.replace("Thread", {
        environmentId: String(project.environmentId),
        threadId: String(threadId),
      }),
    );
    Alert.alert(
      "Message scheduled",
      `${new Date(runAt).toLocaleString()}. Edit or cancel it in Settings › Scheduled tasks.`,
    );
  }

  async function handleStart(): Promise<void> {
    if (voiceInput.blocksSubmission || pendingPastedTextAttachmentCountRef.current > 0) return;
    const selectedProject = flow.selectedProject;
    const draftKey = flow.draftKey;
    if (!selectedProject || !draftKey) {
      return;
    }
    if (
      environmentConnected &&
      !readEnvironmentScope(selectedProject.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    if (!(await flushComposerEditorInput(promptInputRef.current, flushingInputRef))) return;
    if (pendingPastedTextAttachmentCountRef.current > 0 || isCompressingComposerVideo(draftKey))
      return;
    const draft = getComposerDraftSnapshot(draftKey);
    if (appAtomRegistry.get(composerContextImportsAtom)[draftKey]) return;
    const workspaceMode = draft.workspaceSelection?.mode ?? flow.workspaceMode;
    const selectedBranchName = draft.workspaceSelection?.branch ?? flow.selectedBranchName;
    const initialMessageText = draft.text.trim();

    if (
      attachmentBlockReason !== null ||
      (initialMessageText.length === 0 && draft.attachments.length === 0) ||
      flow.submitting ||
      (workspaceMode === "worktree" && !selectedBranchName)
    ) {
      return;
    }
    // T3's own limits command is answered by the thread composer; a new task would
    // send it to the agent. A provider's same-named command, or a prompt carrying
    // attachments, goes through as usual.
    if (
      offersUsageLimits &&
      isUsageLimitsCommand(initialMessageText) &&
      draft.attachments.length === 0
    ) {
      Alert.alert(
        "Usage limits",
        "Send /usage-limits inside a chat, or open Settings › Usage › Limits.",
      );
      return;
    }
    // A failed-send restore can leave the draft over the cap on purpose (it
    // never drops the user's files); starting anyway would upload everything
    // and have the server reject the turn.
    if (draft.attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      Alert.alert(
        "Too many attachments",
        `Remove attachments until there are at most ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS}.`,
      );
      return;
    }

    const contextBlockReason = composerContextSendBlockReason(draft.context);
    if (contextBlockReason) {
      Alert.alert("Too much context", contextBlockReason);
      return;
    }

    const editingPendingTask = flow.editingPendingTask;

    // Every submission goes through the outbox: the drain uploads the
    // attachments and delivers the creation, retrying across reconnects.
    // When it can send now the thread screen opens immediately with the
    // queued prompt and reports setup progress there, like the web draft
    // does. Offline, or with uploads still in flight, the task stays a
    // pending task and the sheet closes. Editing an existing pending task
    // re-queues it under its original identifiers.
    const metadata = editingPendingTask
      ? {
          threadId: editingPendingTask.threadId,
          commandId: editingPendingTask.commandId,
          messageId: editingPendingTask.messageId,
          createdAt: editingPendingTask.createdAt,
        }
      : makeTurnCommandMetadata();
    const builtMessage = flow.buildPendingTaskMessage(metadata, {
      // A task that waits in the outbox cannot know the checkout it will
      // drain against; one that sends now runs against the live one.
      currentCheckoutBranch: queuesInsteadOfStarting ? null : flow.currentCheckoutBranchName,
    });
    const modelSelection = builtMessage?.modelSelection;
    if (!builtMessage || !modelSelection) return;
    if (
      environmentConnected &&
      isModelSelectionUnavailable(
        selectedEnvironmentServerConfig,
        modelSelection,
        selectedProject.id,
      )
    ) {
      const { title, detail } = describeUnavailableModelSelection(
        selectedEnvironmentServerConfig,
        modelSelection,
        selectedProject.id,
      );
      Alert.alert(title, detail);
      return;
    }
    const message =
      subagentsOff && builtMessage.creation
        ? { ...builtMessage, creation: { ...builtMessage.creation, subagentsOff: true } }
        : builtMessage;
    if (!queuesInsteadOfStarting) {
      // Arm the lock-screen card before the async thread creation: backgrounding
      // the app right after tapping submit would otherwise reject the foreground
      // -only Activity start. If creation fails, the token registration's replay
      // finds no work and ends the card within seconds.
      armAgentAwarenessLiveActivityForLocalWork({
        environmentId: selectedProject.environmentId,
        threadTitle: deriveThreadTitleSeed({
          text: initialMessageText,
          attachments: draft.attachments,
        }),
        projectTitle: selectedProject.title,
      });
    }
    // Persist before clearing the draft or leaving its editor. This only waits
    // for the local outbox write; server and worktree setup run on the thread.
    flow.setSubmitting(true);
    try {
      if (!editingPendingTask) freshThreadCreations.add(message);
      await enqueueThreadOutboxMessage(message);
    } catch (error) {
      Alert.alert(
        "Could not queue chat",
        error instanceof Error ? error.message : "The chat could not be saved to send later.",
      );
      return;
    } finally {
      flow.setSubmitting(false);
    }
    playThreadFeedback("sent");
    if (!editingPendingTask) {
      // The first message's outcome, recorded like web does once the chat is under way.
      // A chat queued offline is not recorded. Never carries the prompt.
      const autoModel = readAutoModelDraft(draftKey);
      clearAutoModelDraft(draftKey);
      if (
        !queuesInsteadOfStarting &&
        message.modelSelection &&
        selectedEnvironmentServerConfig?.environment.capabilities.autoModelFeedback === true &&
        readEnvironmentScope(selectedProject.environmentId, AuthSettingsWriteScope)
      ) {
        void recordAutoModelFeedback({
          environmentId: selectedProject.environmentId,
          input: {
            threadId: ThreadId.make(message.threadId),
            at: message.createdAt,
            task: autoTaskKind(initialMessageText),
            ...autoModelOutcome(autoModel),
            chosenModel: message.modelSelection,
          },
        });
      }
    }
    const draftSnapshot = getComposerDraftSnapshot(draftKey);
    if (editingPendingTask) {
      flow.finishEditingPendingTask();
    } else {
      // Drop draft-local model/workspace selections with the content. The
      // next task re-resolves project defaults before sticky app defaults.
      // The queued message owns the attachments now, so the sweep is deferred
      // until the write confirms it.
      clearComposerDraftContent(draftKey, {
        clearModelSelection: true,
        clearWorkspaceSelection: true,
        deferAttachmentCleanup: true,
      });
    }
    // The cloud this screen shows dissolves on the thread's screen as the sheet leaves.
    if (!queuesInsteadOfStarting && showsBackdrop) markCloudSettle(String(message.threadId));
    setSubmitNavigationAction(
      queuesInsteadOfStarting
        ? CommonActions.goBack()
        : StackActions.replace("Thread", {
            environmentId: String(message.environmentId),
            threadId: String(message.threadId),
          }),
    );
    scheduleUnusedComposerAttachmentCleanup(draftSnapshot.attachments);
  }

  const [heroVisible, setHeroVisible] = useState(false);
  const heroRef = useRef<ViewInstance>(null);
  const heroViewportRef = useRef<ViewInstance>(null);
  const measureHeroVisibility = useCallback(() => {
    if (layout.heroSize === 0) return;
    heroViewportRef.current?.measureInWindow((_x, viewportY, _width, viewportHeight) => {
      heroRef.current?.measureInWindow((_heroX, heroY) =>
        setHeroVisible(heroY + layout.heroSize > viewportY && heroY < viewportY + viewportHeight),
      );
    });
  }, [layout.heroSize]);

  if (!selectedProject || scratchFallback !== null) {
    return (
      <View className="flex-1 bg-sheet" collapsable={false}>
        {Platform.OS === "android" ? (
          <>
            <NativeStackScreenOptions options={{ headerShown: false }} />
            <AndroidScreenHeader
              title="New chat"
              hideBottomBorder
              onBack={() => navigation.goBack()}
            />
          </>
        ) : (
          <NativeStackScreenOptions options={{ title: "New chat" }} />
        )}
      </View>
    );
  }

  const isAndroid = Platform.OS === "android";
  const canStart =
    !isImportingContext &&
    !compressingVideo &&
    !cloneBlocksStart &&
    taskPermissionReason === null &&
    attachmentBlockReason === null &&
    !modelUnavailable &&
    Boolean(flow.selectedProject) &&
    Boolean(flow.selectedModel) &&
    (flow.prompt.trim().length > 0 || flow.attachments.length > 0) &&
    isIncomingShareReady &&
    !isImportingShare &&
    !flow.submitting &&
    pendingPastedTextAttachmentCount === 0 &&
    !voiceInput.blocksSubmission &&
    !(flow.workspaceMode === "worktree" && !flow.selectedBranchName);
  const openDraftDocument = (attachment: ComposerDocumentAttachment) => {
    // A draft attachment lives only in the draft. Without its key the screen would fall through
    // to a remote lookup for bytes the server has never seen.
    const draftKey = flow.draftKey;
    if (!draftKey) return;
    promptInputRef.current?.blur();
    void KeyboardController.dismiss({ animated: true });
    navigation.dispatch(
      StackActions.push("NewTaskAttachment", {
        environmentId: String(selectedProject.environmentId),
        attachmentId: attachment.attachmentId,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: String(attachment.sizeBytes),
        draftKey,
      }),
    );
  };
  const promptEditor = (
    <>
      <ComposerEditor
        draftKey={flow.draftKey}
        environmentId={selectedProject.environmentId}
        onOpenAttachment={openDraftDocument}
        onOpenMention={(path) => {
          if (!composerWorkspaceCwd) return;
          promptInputRef.current?.blur();
          void KeyboardController.dismiss({ animated: true });
          navigation.dispatch(
            StackActions.push("NewTaskFile", {
              environmentId: String(selectedProject.environmentId),
              cwd: composerWorkspaceCwd,
              projectName: selectedProject.title,
              path: fileRoutePathSegments(path),
            }),
          );
        }}
        ref={promptInputRef}
        // The context-first screen intentionally opens with the keyboard closed.
        // Focusing is a user action, so presenting the form sheet has one motion.
        autoFocus={false}
        // Clipboard imports use the editor's read-only mode to retain keyboard focus.
        editable={!isIncomingShareTransferPending && !flow.submitting}
        readOnly={voiceInput.freezesEditor}
        multiline
        scrollEnabled
        value={flow.prompt}
        skills={composerMenu.skills}
        selection={composerMenu.selection}
        onChangeText={flow.setPrompt}
        onSubmit={() => {
          if (canStart) void handleStart();
        }}
        onSelectionChange={composerMenu.onSelectionChange}
        onFocus={() => setIsComposerFocused(true)}
        onBlur={() => setIsComposerFocused(false)}
        onPasteImages={(uris) => void handleNativePasteImages(uris)}
        onPasteText={(paste) => void handleNativePasteText(paste)}
        placeholder="Ask anything…"
        singleLineCentered={false}
        contentInsetVertical={0}
        style={EXPANDED_COMPOSER_EDITOR_STYLE}
        textStyle={{ ...bodyText, color: foregroundColor, fontFamily: regularFontFamily }}
      />
    </>
  );

  const closeNewTask = () => {
    void KeyboardController.dismiss({ animated: true });
    const parentNavigation = navigation.getParent();
    if (parentNavigation) {
      parentNavigation.goBack();
      return;
    }
    navigation.goBack();
  };
  const chooseMachine = () => {
    if (isComposerInteractionLocked) {
      return;
    }
    promptInputRef.current?.blur();
    void KeyboardController.dismiss({ animated: true });
    navigation.dispatch(
      StackActions.push("NewTask", { incomingShareId: props.incomingShareId, pickMachine: "1" }),
    );
  };
  const openContextPicker = (routeName: "NewTaskBranch" | "NewTaskEnvironment") => {
    if (isComposerInteractionLocked) {
      return;
    }
    promptInputRef.current?.blur();
    void KeyboardController.dismiss({ animated: true });
    navigation.dispatch(StackActions.push(routeName));
  };

  const enabledMachineCount = useMemo(
    () => machineEnvironments.filter((environment) => environment.isEnabled).length,
    [machineEnvironments],
  );
  const canSwitchEnvironment = flow.isScratchDraft
    ? enabledMachineCount > 1
    : flow.environments.length > 1;
  const environmentControl = (
    <ComposerInlineControl
      accessibilityLabel={`Environment: ${selectedEnvironmentLabel}`}
      chevronDirection="right"
      disabled={isComposerInteractionLocked || voiceInput.isBusy}
      // It sits on the backdrop's cloud, where muted text disappears.
      emphasized
      renderIcon={(size) => (
        <EnvironmentMachineSymbol
          kind={resolveEnvironmentMachineKind(selectedEnvironmentServerConfig)}
          size={size}
          tintColorClassName="accent-icon"
        />
      )}
      label={`on ${selectedEnvironmentLabel}`}
      // The machine stands alone under the question now, so it gets the room
      // a full name needs ("on Alex's MacBook Pro").
      maxWidth={260}
      onPress={
        canSwitchEnvironment
          ? flow.isScratchDraft
            ? chooseMachine
            : () => openContextPicker("NewTaskEnvironment")
          : undefined
      }
      showChevron={canSwitchEnvironment}
      static={!canSwitchEnvironment}
    />
  );
  // A thread without a project has no project to name, so it asks plainly,
  // like web, and opens the machine picker from its location chip.
  const heroDriver =
    flow.selectedProviderStatus?.driver ?? flow.selectedModelOption?.providerDriver ?? null;
  const heroInstanceId =
    flow.selectedProviderStatus?.instanceId ?? flow.selectedModelOption?.selection.instanceId;
  const heroIdentity = harnessMascotIdentity({
    driver: heroDriver,
    instanceId: heroInstanceId ?? null,
    model: flow.selectedModelOption?.selection.model ?? null,
    agentId: harnessMascotAgentId(
      heroDriver,
      heroInstanceId
        ? selectedEnvironmentServerConfig?.settings.providerInstances[heroInstanceId]?.config
        : null,
    ),
  });
  const { heroSize } = layout;
  const heroMascot =
    heroSize > 0 ? (
      <MascotCompanion
        key={heroInstanceId ?? heroDriver}
        state="greet"
        size={heroSize}
        visible={heroVisible}
      >
        {(state) => (
          <HarnessMascot {...heroIdentity} state={state} size={heroSize} visible={heroVisible} />
        )}
      </MascotCompanion>
    ) : null;
  const hero = flow.isScratchDraft ? (
    <View
      ref={heroRef}
      onLayout={(event) => {
        measureHeroVisibility();
        const text = scratchHeroTextHeight(event.nativeEvent.layout.height, layout.heroSize);
        setHeroTextHeight((previous) => (previous === text ? previous : text));
      }}
      className="items-center gap-2 px-6"
      testID="new-task-hero"
    >
      {heroMascot}
      <Text className="text-center text-2xl font-t3-medium tracking-tight text-foreground">
        What should we work on?
      </Text>
      {/* No project or folder: chats work across the whole machine. */}
      <View className="flex-row flex-wrap items-center justify-center gap-x-1">
        {environmentControl}
      </View>
    </View>
  ) : (
    <View
      ref={heroRef}
      onLayout={measureHeroVisibility}
      className={layout.compactProjectHero ? "items-center gap-2 px-6" : "items-center gap-6 px-6"}
      testID="new-task-hero"
    >
      {heroMascot}
      <View className="w-full items-center gap-1.5">
        <Text className="text-center text-2xl font-t3-medium tracking-tight text-foreground">
          What should we build
        </Text>
        <View className="max-w-full flex-row items-center justify-center">
          <Text className="text-2xl font-t3-medium tracking-tight text-foreground">in </Text>
          <Pressable
            accessibilityHint="Opens the machine picker"
            accessibilityLabel={privateLabel(
              "Project",
              selectedProject.id,
              selectedProjectLabel ?? selectedProject.title,
            )}
            accessibilityRole="button"
            disabled={isComposerInteractionLocked}
            onPress={chooseMachine}
            className="min-w-0 max-w-[250px] border-b border-foreground-muted active:opacity-65"
          >
            <Text
              className="text-2xl font-t3-medium tracking-tight text-foreground"
              numberOfLines={1}
            >
              {privateLabel(
                "Project",
                selectedProject.id,
                selectedProjectLabel ?? selectedProject.title,
              )}
            </Text>
          </Pressable>
          <Text className="text-2xl font-t3-medium tracking-tight text-foreground">?</Text>
        </View>
      </View>

      {environmentControl}
    </View>
  );
  const heroViewport = (
    <View
      ref={heroViewportRef}
      onLayout={measureHeroVisibility}
      className="flex-1"
      style={
        layout.heroViewportHeight === null ? undefined : { maxHeight: layout.heroViewportHeight }
      }
      collapsable={false}
    >
      <ScrollView
        alwaysBounceVertical={isKeyboardVisible}
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        // Centred in the space above the composer, like Claude's and Codex's
        // new chats; back near the top while the keyboard covers the middle.
        contentContainerClassName={
          isKeyboardVisible
            ? "grow items-center pb-[236px] pt-12 ios:pt-[72px]"
            : showsDashboard
              ? // Clears the sheet's see-through header, as the keyboard layout does.
                "grow items-center justify-center pt-12 ios:pt-[72px]"
              : "grow items-center justify-center pb-[236px] pt-12"
        }
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingLeft: sideInset?.left,
          paddingRight: sideInset?.right,
          paddingBottom:
            showsDashboard && layout.heroViewportHeight === null
              ? dashboardHeroClearance
              : undefined,
        }}
        testID="new-task-hero-scroll"
        scrollEventThrottle={100}
        onScroll={measureHeroVisibility}
      >
        {hero}
      </ScrollView>
    </View>
  );

  const workspaceControls = (
    <View className="flex-row items-center gap-1 px-2">
      <View className="min-w-0 shrink">
        <ComposerInlineControl
          accessibilityHint={`Switches to ${flow.workspaceMode === "local" ? "a new worktree" : "the current checkout"}`}
          accessibilityLabel={workspaceLabel}
          disabled={isComposerInteractionLocked || voiceInput.isBusy}
          renderIcon={(size) => (
            <NewTaskWorkspaceIcon
              workspaceMode={flow.workspaceMode}
              worktreePath={flow.selectedWorktreePath}
              size={size}
            />
          )}
          label={workspaceLabel}
          maxWidth={flow.workspaceMode === "local" ? 220 : 148}
          onPress={() =>
            flow.setWorkspaceMode(flow.workspaceMode === "local" ? "worktree" : "local")
          }
          showChevron={false}
        />
      </View>

      <View className="min-w-0 shrink">
        <ComposerInlineControl
          accessibilityLabel={`${flow.workspaceMode === "worktree" ? "Base branch" : "Branch"}: ${selectedBranchLabel}`}
          chevronDirection="right"
          disabled={isComposerInteractionLocked}
          icon="arrow.triangle.branch"
          label={showBranchLoading ? "Loading branches…" : selectedBranchLabel}
          maxWidth={190}
          onPress={() => openContextPicker("NewTaskBranch")}
        />
      </View>
    </View>
  );

  const composerDock = (
    <View
      onLayout={
        Platform.OS === "ios" && showsDashboard
          ? ({ nativeEvent }) => setComposerDockHeight(Math.ceil(nativeEvent.layout.height))
          : undefined
      }
      className={cn(
        "px-[12px] pt-1",
        composerDockFill({ platform: Platform.OS, showsBackdrop, showsDashboard }),
      )}
      style={{ paddingBottom: showsDashboard ? 6 : controlsBottomPadding }}
    >
      {!voiceInput.isBusy && composerMenu.trigger ? (
        <ComposerCommandPopover
          screenRef={screenRef}
          draftDock={{ keyboardOpenedOffset }}
          query={composerMenu.trigger.query}
          items={composerMenu.items}
          triggerKind={composerMenu.trigger.kind}
          isLoading={composerMenu.isLoading}
          error={composerMenu.error}
          onSelect={composerMenu.onSelect}
        />
      ) : null}
      {/* Above the workspace controls so they keep their place relative to
          the composer when the banner goes away once the clone lands. */}
      {projectClone && projectClone.phase !== "done" && selectedProject ? (
        <View className="px-1 pb-2">
          <ProjectCloneBanner
            clone={projectClone}
            onCancel={() =>
              void runCloneAction("Failed to cancel clone", () =>
                cancelProjectClone({
                  environmentId: selectedProject.environmentId,
                  input: { projectId: selectedProject.id },
                }),
              )
            }
            onRetry={() =>
              void runCloneAction("Failed to retry clone", () =>
                retryProjectClone({
                  environmentId: selectedProject.environmentId,
                  input: { projectId: selectedProject.id },
                }),
              )
            }
            onRemove={() => void removeClonedProject()}
          />
        </View>
      ) : null}
      {flow.canChooseWorkspace ? <View className="pb-1">{workspaceControls}</View> : null}

      {taskPermissionReason ? (
        <Text className="px-3 py-2 text-xs text-foreground-muted">{taskPermissionReason}</Text>
      ) : null}

      {modelUnavailable ? (
        <Pressable
          accessibilityRole="button"
          className="mb-2 rounded-2xl border border-warning-border bg-warning px-3.5 py-2 active:opacity-70"
          disabled={isComposerInteractionLocked}
          onPress={settingsSheetPresentation.open}
        >
          <Text className="text-xs font-t3-medium text-warning-foreground">
            Model unavailable. Open model settings.
          </Text>
        </Pressable>
      ) : null}

      {flow.selectedModel && selectedEnvironmentServerConfig?.settings.balanceAccounts ? (
        <PlanTip
          chatKey={flow.draftKey ?? "new-chat"}
          providers={planTipProviders}
          selection={flow.selectedModel}
          blocked={settingsSheetPresentation.isActive}
          onSelect={(instanceId, model) => {
            const option = flow.modelOptions.find(
              (candidate) =>
                candidate.selection.instanceId === instanceId &&
                candidate.selection.model === model,
            );
            // Taking the tip is the user's own pick of that account: it becomes the plan
            // selected last, and only the account changes.
            if (option) {
              flow.setSelectedModelKey(
                option.key,
                model === flow.selectedModel?.model
                  ? (flow.selectedModel.options ?? [])
                  : undefined,
                true,
                { model, modelPickedAt: Date.now() },
              );
            }
          }}
        />
      ) : null}
      <ProviderCreditNotice
        provider={flow.selectedProviderStatus ?? undefined}
        model={draftModelId}
        environmentId={selectedProject.environmentId}
      />
      {flow.draftKey ? <DraftConflict draftKey={flow.draftKey} /> : null}
      <ComposerSurface
        opaque={showsBackdrop}
        style={{
          borderRadius: 26,
          overflow: "hidden",
          paddingBottom: 6,
          paddingTop: layout.composerPaddingTop,
        }}
      >
        <ComposerAudioInput
          attachments={flow.attachments}
          listens={flow.selectedModelOption?.capabilities?.audioInput}
        />
        {stripAttachments.length > 0 || compressingVideo ? (
          <View className="px-[14px] pb-2.5">
            <ComposerAttachmentStrip
              environmentId={selectedProject.environmentId}
              attachments={stripAttachments}
              compressingVideo={compressingVideo}
              imageBorderRadius={12}
              imageSize={56}
              onRemove={
                isComposerInteractionLocked || voiceInput.isBusy ? undefined : flow.removeAttachment
              }
              onPressPreview={
                isComposerInteractionLocked || voiceInput.isBusy ? undefined : openFilePreview
              }
              onPressVideo={
                isComposerInteractionLocked || voiceInput.isBusy ? undefined : openVideoPreview
              }
              onPressDocument={
                isComposerInteractionLocked || voiceInput.isBusy
                  ? undefined
                  : (attachment) =>
                      openDraftDocument({
                        attachmentId: attachment.id,
                        name: attachment.name,
                        mimeType: attachment.mimeType,
                        sizeBytes: attachment.sizeBytes,
                      })
              }
            />
          </View>
        ) : null}

        <View className="px-[14px]">{promptEditor}</View>
        <View className="h-1" />
        {flow.draftKey && flow.selectedModel && selectedEnvironmentServerConfig ? (
          <AutoModelSuggestion
            key={flow.draftKey}
            draftKey={flow.draftKey}
            environmentId={selectedProject.environmentId}
            text={flow.prompt}
            attachmentCount={flow.attachments.length}
            currentSelection={flow.selectedModel}
            modelOptions={flow.modelOptions}
            providers={selectedEnvironmentServerConfig.providers}
            eligible={autoModelEnabled && !flow.editingPendingTask}
            busy={isComposerInteractionLocked || isImportingShare || isVoiceInputPresented}
            pickerOpen={settingsSheetPresentation.isVisible}
            anchorX={modelButtonX}
            onApply={flow.applyDraftModelSelection}
          />
        ) : null}

        {modelFallbackNote ? (
          <Text className="px-3 py-2 text-xs text-foreground-muted">{modelFallbackNote}</Text>
        ) : null}

        <Animated.View layout={COMPOSER_LAYOUT_TRANSITION} collapsable={false}>
          <ComposerDictationToolbar showsDictation={isVoiceInputPresented}>
            <ComposerToolbarRow
              paddingBottom={0}
              paddingHorizontal={0}
              paddingTop={0}
              style={{ gap: 0 }}
            >
              <ComposerDictationCancelAction
                presentation={voicePresentation}
                onCancel={voiceInput.cancel}
              />
              {isVoiceInputPresented ? (
                <ComposerDictationStatus
                  audioLevels={voiceInput.audioLevels}
                  elapsedSeconds={voiceInput.elapsedSeconds}
                  phase={voiceInput.state.phase}
                  presentation={voicePresentation}
                  onDismissError={voiceInput.cancel}
                />
              ) : (
                <>
                  <ComposerAttachmentButton
                    scheduleUnavailableReason={scheduledMessageUnavailableReason(
                      selectedEnvironmentServerConfig,
                    )}
                    onScheduleMessage={handleOpenSchedule}
                    disabled={isComposerInteractionLocked}
                    supportsFiles={Boolean(
                      selectedEnvironmentServerConfig?.environment.capabilities.fileAttachments,
                    )}
                    onPickMedia={handlePickAttachments}
                    onPickCamera={handlePickCamera}
                    onPickFiles={handlePickFiles}
                  />
                  <View
                    className="min-w-0 flex-1 flex-row items-center justify-end gap-2"
                    onLayout={onModelGroupLayout}
                  >
                    <View className="min-w-0 shrink" onLayout={onModelButtonLayout}>
                      <ComposerModelControl
                        capabilities={flow.selectedModelOption?.capabilities}
                        selection={flow.selectedModel}
                        onAcpSpeedChange={flow.setSelectedModelOptions}
                        disabled={isComposerInteractionLocked}
                        emphasized
                        renderIcon={renderDraftModelIcon}
                        label={draftModelLabel}
                        shortName={flow.selectedModelOption?.shortName}
                        instanceLabel={draftAcpInstanceName}
                        prompt={draftPromptHint}
                        maxWidth="100%"
                        onPress={settingsSheetPresentation.open}
                      />
                    </View>
                    {flow.planModeEnabled &&
                    !findAcpApprovalModes(
                      flow.selectedModelOption?.capabilities?.optionDescriptors ?? [],
                    )?.plan ? (
                      <ComposerInlineControl
                        accessibilityHint={`Switches to ${flow.interactionMode === "plan" ? "Build" : "Plan"} mode`}
                        accessibilityLabel={`Interaction mode: ${flow.interactionMode === "plan" ? "Plan" : "Build"}`}
                        disabled={isComposerInteractionLocked}
                        emphasized
                        icon={
                          flow.interactionMode === "plan"
                            ? { ios: "list.bullet.clipboard", android: "auto_awesome" }
                            : { ios: "hammer", android: "construction" }
                        }
                        label={flow.interactionMode === "plan" ? "Plan" : "Build"}
                        onPress={() =>
                          flow.setInteractionMode(
                            flow.interactionMode === "plan" ? "default" : "plan",
                          )
                        }
                        showChevron={false}
                      />
                    ) : null}
                  </View>
                </>
              )}
              <ComposerDictationPrimaryAction
                state={voiceInput.state}
                presentation={voicePresentation}
                isAvailable={voiceInput.isAvailable}
                disabled={isIncomingShareTransferPending || isImportingShare || flow.submitting}
                onStart={voiceInput.start}
                onConfirm={voiceInput.stop}
                onCancel={voiceInput.cancel}
              />
              {voicePresentation.showsSend ? (
                <ComposerActionButton
                  accessibilityLabel={
                    taskPermissionReason ??
                    attachmentBlockReason ??
                    (compressingVideo ? "Compressing video" : null) ??
                    (cloneBlocksStart
                      ? projectClone === null || projectClone.phase === "running"
                        ? "Cloning repository"
                        : "Repository not cloned"
                      : pendingPastedTextAttachmentCount > 0
                        ? "Attaching pasted text"
                        : flow.submitting
                          ? queuesInsteadOfStarting
                            ? "Queuing"
                            : "Sending"
                          : attachmentsUploading
                            ? "Queue, sends when uploads finish"
                            : environmentConnected
                              ? "Send"
                              : "Queue, sends on reconnect")
                  }
                  disabled={!canStart}
                  icon={queuesInsteadOfStarting ? "tray.and.arrow.up" : "arrow.up"}
                  onPress={() => void handleStart()}
                  variant="primary"
                />
              ) : null}
            </ComposerToolbarRow>
          </ComposerDictationToolbar>
        </Animated.View>
      </ComposerSurface>
      {scheduleOpen ? (
        <ScheduleMessageSheet
          prompt={flow.prompt}
          disabledReason={
            scheduledMessageUnavailableReason(selectedEnvironmentServerConfig) ??
            (!environmentConnected
              ? "Connect to the environment first."
              : flow.submitting ||
                  cloneBlocksStart ||
                  modelUnavailable ||
                  voiceInput.blocksSubmission
                ? "Finish the current action and choose an available model first."
                : flow.editingPendingTask
                  ? "Finish editing the queued task first."
                  : scheduledComposerMessageReason(
                      flow.draftKey
                        ? getComposerDraftSnapshot(flow.draftKey)
                        : { text: flow.prompt, attachments: flow.attachments },
                      {
                        pastedTextAttachments: pendingPastedTextAttachmentCount,
                        compressingVideo: compressingVideo !== undefined,
                        importingContext: isImportingContext,
                      },
                    ))
          }
          onClose={() => setScheduleOpen(false)}
          onSchedule={scheduleMessage}
        />
      ) : null}
      <VideoPreviewModal source={previewVideo} onRequestClose={closeMediaPreview} />
      <ImageMarkupDraftKey value={flow.draftKey}>
        <FilePreviewModal source={previewFile} onRequestClose={closeMediaPreview} />
      </ImageMarkupDraftKey>
    </View>
  );

  // Keep the editor in the same dock when the keyboard opens; only the cards unmount.
  const dashboard =
    showsDashboard && flow.selectedEnvironmentId ? (
      <NewChatDashboard
        environmentId={flow.selectedEnvironmentId}
        config={selectedEnvironmentServerConfig}
        driver={heroDriver}
        instanceId={heroInstanceId ?? null}
        selection={flow.selectedModel}
        balanceAccounts={selectedEnvironmentServerConfig?.settings.balanceAccounts === true}
        acceptsAccount={acceptsAccount}
        onPickAccount={handlePickDashboardAccount}
        maxHeight={dashboardRoom}
        compact={layout.compactDashboard}
        bottomInset={controlsBottomPadding}
        onHeight={setDashboardShownHeight}
      />
    ) : null;

  if (isAndroid) {
    return (
      <View className="flex-1 bg-sheet" collapsable={false}>
        {showsBackdrop ? <NewChatBackdrop {...heroIdentity} /> : null}
        <NativeStackScreenOptions options={{ headerShown: false }} />
        <AndroidScreenHeader title="New chat" hideBottomBorder onBack={closeNewTask} />
        <MaterialScreenContent>
          {heroViewport}

          <KeyboardStickyView
            style={{ position: "absolute", bottom: 0, left: 0, right: 0 }}
            offset={{ closed: 0, opened: keyboardOpenedOffset }}
          >
            {composerDock}
            {dashboard}
          </KeyboardStickyView>
        </MaterialScreenContent>
      </View>
    );
  }

  return (
    <View ref={screenRef} className="flex-1 bg-sheet" collapsable={false}>
      {showsBackdrop ? <NewChatBackdrop {...heroIdentity} /> : null}
      <NativeStackScreenOptions
        options={{
          headerBackVisible: false,
          headerShadowVisible: false,
          headerStyle: { backgroundColor: theme["--color-sheet-solid"] },
          headerTintColor: theme["--color-header-foreground"],
          headerTitleStyle: { color: theme["--color-header-foreground"] },
          contentStyle: { backgroundColor: theme["--color-sheet-solid"] },
          statusBarStyle: themeAppearance === "dark" ? "light" : "dark",
          title: "New chat",
        }}
      />
      <NativeHeaderToolbar placement="left">
        <NativeHeaderToolbar.Button
          accessibilityLabel="Cancel new chat"
          label="Cancel"
          onPress={closeNewTask}
        />
      </NativeHeaderToolbar>

      {heroViewport}
      <KeyboardStickyView
        pointerEvents="box-none"
        style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0 }}
        offset={{ closed: 0, opened: keyboardOpenedOffset }}
      >
        <Animated.View
          layout={COMPOSER_LAYOUT_TRANSITION}
          pointerEvents="box-none"
          style={{
            position: "absolute",
            bottom: 0,
            left: sideInset?.left ?? 0,
            right: sideInset?.right ?? 0,
          }}
          // The composer dock leads this column, so its top is the composer's top.
          onLayout={(event) => {
            if (isKeyboardVisible) return;
            const top = Math.round(event.nativeEvent.layout.y);
            setComposerTop((previous) => (previous === top ? previous : top));
          }}
        >
          {composerDock}
          {dashboard}
        </Animated.View>
      </KeyboardStickyView>
    </View>
  );
}
