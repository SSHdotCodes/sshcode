import { DraftSyncCoordinator } from "./state/DraftSyncCoordinator";
import { MOBILE_AGENTS_SETTINGS_EXTENSIONS } from "./features/settings/agents/extensions";
import {
  createV5StackNavigator as createNativeStackNavigator,
  createV5SheetStackNavigator,
} from "./native/createV5StackNavigator";
import { createWorkspaceStackNavigator } from "./features/layout/createWorkspaceStackNavigator";
import {
  createPathConfigForStaticNavigation,
  getPathFromState,
  NavigationState,
  StackActions,
  useNavigation,
} from "@react-navigation/native";
import {
  createNativeStackScreen,
  type NativeStackNavigationOptions,
} from "@react-navigation/native-stack";
import { useEffect, useRef, type ReactNode } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import { useResolveClassNames } from "uniwind";

import { AppText as Text } from "./components/AppText";
import { getCompactBrandHeaderOptions } from "./components/CompactBrandTitle";
import { WorkspaceRootScreen } from "./features/workspace/WorkspaceRootScreen";
import { AndroidWorkspaceTabsProvider } from "./features/workspace/AndroidWorkspaceTabsProvider";
import {
  RenderErrorBoundary,
  RenderFailureView,
  type RenderFailureProps,
} from "./components/RenderErrorBoundary";
import { useAgentNotificationNavigation } from "./features/agent-awareness/notificationNavigation";
import { useConnectOnboardingNavigation } from "./features/cloud/connectOnboardingNavigation";
import { AdaptiveWorkspaceLayout } from "./features/layout/AdaptiveWorkspaceLayout";
import { selectedPullRequestKey } from "./features/pull-requests/pullRequestSelection";
import {
  HardwareKeyboardCommandOverlay,
  HardwareKeyboardCommandProvider,
} from "./features/keyboard/HardwareKeyboardCommandProvider";
import { ExistingThreadSettingsRouteProvider } from "./features/threads/existing-thread-settings-context";
import { NewTaskFlowProvider } from "./features/threads/new-task-flow-provider";
import { ScheduledTaskEditorProvider } from "./features/settings/scheduled-task-editor";
import { SettingsEnvironmentFilterProvider } from "./features/settings/settings-environment-filter";
import { ShowcaseCaptureCoordinator } from "./features/showcase/ShowcaseCaptureCoordinator";
import {
  SettingsLegalDocumentCloseHeaderButton,
  SettingsLegalDocumentExternalHeaderButton,
} from "./features/settings/components/SettingsLegalDocumentRouteScreen";
import { useAppShortcuts } from "./features/shortcuts/useAppShortcuts";
import { useIncomingShare } from "./features/sharing/IncomingShareProvider";
import {
  EMPTY_INCOMING_SHARE_PRESENTATION_STATE,
  transitionIncomingSharePresentation,
} from "./features/sharing/incoming-share-presentation";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "./native/native-glass";
import { deriveLayout } from "./lib/layout";
import { keepOpenRoutePresentation } from "./lib/sheet-presentation";
import { useNativeLayoutMetrics } from "./native/native-layout-metrics";
import { nativeHeaderScrollEdgeEffects, SELF_INSET_SCREEN_OPTIONS } from "./native/StackHeader";
import { FORM_SHEET_PRESENTATION_OPTIONS } from "./native/sheet-surface";
import { useThreadOutboxDrain } from "./state/use-thread-outbox-drain";
import { usePendingSendDrain } from "./state/use-pending-send-drain";
import { useComposerAttachmentUploadWorker } from "./state/composer-attachment-uploads";

import { deferredScreen } from "./lib/deferred-screen";

// Keep secondary screens out of the first chat list's module evaluation path.
const NotesRouteScreen = deferredScreen(
  () =>
    (
      require("./features/notes/NotesRouteScreen") as typeof import("./features/notes/NotesRouteScreen")
    ).NotesRouteScreen,
);
const OverviewSheet = deferredScreen(
  () =>
    (
      require("./features/overview/OverviewSheet") as typeof import("./features/overview/OverviewSheet")
    ).OverviewSheet,
);
const PullRequestGuideStopScreen = deferredScreen(
  () =>
    (
      require("./features/pull-requests/guide/PullRequestGuideScreen") as typeof import("./features/pull-requests/guide/PullRequestGuideScreen")
    ).PullRequestGuideStopScreen,
);
const PullRequestInlineCommentScreen = deferredScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestInlineCommentScreen") as typeof import("./features/pull-requests/PullRequestInlineCommentScreen")
    ).PullRequestInlineCommentScreen,
);
const PullRequestDiscussionScreen = deferredScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestDiscussionScreen") as typeof import("./features/pull-requests/PullRequestDiscussionScreen")
    ).PullRequestDiscussionScreen,
);
const PullRequestRouteScreen = deferredScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestRouteScreen") as typeof import("./features/pull-requests/PullRequestRouteScreen")
    ).PullRequestRouteScreen,
);
const PullRequestFileRouteScreen = deferredScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestRouteScreen") as typeof import("./features/pull-requests/PullRequestRouteScreen")
    ).PullRequestFileRouteScreen,
);
const PullRequestFilesRouteScreen = deferredScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestRouteScreen") as typeof import("./features/pull-requests/PullRequestRouteScreen")
    ).PullRequestFilesRouteScreen,
);
const PullRequestReviewSheet = deferredScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestReviewSheet") as typeof import("./features/pull-requests/PullRequestReviewSheet")
    ).PullRequestReviewSheet,
);
const PullRequestReviewersScreen = deferredScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestReviewersScreen") as typeof import("./features/pull-requests/PullRequestReviewersScreen")
    ).PullRequestReviewersScreen,
);
const ArchivedThreadsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/archive/ArchivedThreadsRouteScreen") as typeof import("./features/archive/ArchivedThreadsRouteScreen")
    ).ArchivedThreadsRouteScreen,
);
const ConnectOnboardingRouteScreen = deferredScreen(
  () =>
    (
      require("./features/cloud/ConnectOnboardingRouteScreen") as typeof import("./features/cloud/ConnectOnboardingRouteScreen")
    ).ConnectOnboardingRouteScreen,
);
const AttachmentFileScreen = deferredScreen(
  () =>
    (
      require("./features/files/AttachmentFileScreen") as typeof import("./features/files/AttachmentFileScreen")
    ).AttachmentFileScreen,
);
const ThreadFilesTreeScreen = deferredScreen(
  () =>
    (
      require("./features/files/ThreadFilesRouteScreen") as typeof import("./features/files/ThreadFilesRouteScreen")
    ).ThreadFilesTreeScreen,
);
const ThreadFileScreen = deferredScreen(
  () =>
    (
      require("./features/files/ThreadFilesRouteScreen") as typeof import("./features/files/ThreadFilesRouteScreen")
    ).ThreadFileScreen,
);
const ReviewCommentComposerSheet = deferredScreen(
  () =>
    (
      require("./features/review/ReviewCommentComposerSheet") as typeof import("./features/review/ReviewCommentComposerSheet")
    ).ReviewCommentComposerSheet,
);
const ReviewSheet = deferredScreen(
  () =>
    (require("./features/review/ReviewSheet") as typeof import("./features/review/ReviewSheet"))
      .ReviewSheet,
);
const ThreadTerminalRouteScreen = deferredScreen(
  () =>
    (
      require("./features/terminal/ThreadTerminalRouteScreen") as typeof import("./features/terminal/ThreadTerminalRouteScreen")
    ).ThreadTerminalRouteScreen,
);
const GitBranchesSheet = deferredScreen(
  () =>
    (
      require("./features/threads/git/GitBranchesSheet") as typeof import("./features/threads/git/GitBranchesSheet")
    ).GitBranchesSheet,
);
const GitCommitSheet = deferredScreen(
  () =>
    (
      require("./features/threads/git/GitCommitSheet") as typeof import("./features/threads/git/GitCommitSheet")
    ).GitCommitSheet,
);
const GitConfirmSheet = deferredScreen(
  () =>
    (
      require("./features/threads/git/GitConfirmSheet") as typeof import("./features/threads/git/GitConfirmSheet")
    ).GitConfirmSheet,
);
const GitOverviewSheet = deferredScreen(
  () =>
    (
      require("./features/threads/git/GitOverviewSheet") as typeof import("./features/threads/git/GitOverviewSheet")
    ).GitOverviewSheet,
);
const ThreadAgentsSheet = deferredScreen(
  () =>
    (
      require("./features/threads/ThreadAgentsSheet") as typeof import("./features/threads/ThreadAgentsSheet")
    ).ThreadAgentsSheet,
);
const ThreadProgressSheet = deferredScreen(
  () =>
    (
      require("./features/threads/ThreadProgressSheet") as typeof import("./features/threads/ThreadProgressSheet")
    ).ThreadProgressSheet,
);
const ThreadTeamBoardSheet = deferredScreen(
  () =>
    (
      require("./features/threads/ThreadTeamBoardSheet") as typeof import("./features/threads/ThreadTeamBoardSheet")
    ).ThreadTeamBoardSheet,
);
const TerminalSessionRouteScreen = deferredScreen(
  () =>
    (
      require("./features/terminalSessions/TerminalSessionRouteScreen") as typeof import("./features/terminalSessions/TerminalSessionRouteScreen")
    ).TerminalSessionRouteScreen,
);
const ThreadSideChatSheet = deferredScreen(
  () =>
    (
      require("./features/threads/ThreadSideChatSheet") as typeof import("./features/threads/ThreadSideChatSheet")
    ).ThreadSideChatSheet,
);
const ThreadQueueSheet = deferredScreen(
  () =>
    (
      require("./features/threads/ThreadQueueControl") as typeof import("./features/threads/ThreadQueueControl")
    ).ThreadQueueSheet,
);
const ThreadRouteScreen = deferredScreen(
  () =>
    (
      require("./features/threads/ThreadRouteScreen") as typeof import("./features/threads/ThreadRouteScreen")
    ).ThreadRouteScreen,
);
const McpAppFullscreenScreen = deferredScreen(
  () =>
    (
      require("./features/threads/McpAppFullscreenScreen") as typeof import("./features/threads/McpAppFullscreenScreen")
    ).McpAppFullscreenScreen,
);
const ConnectionsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/connection/ConnectionsRouteScreen") as typeof import("./features/connection/ConnectionsRouteScreen")
    ).ConnectionsRouteScreen,
);
const ConnectionsNewRouteScreen = deferredScreen(
  () =>
    (
      require("./features/connection/ConnectionsNewRouteScreen") as typeof import("./features/connection/ConnectionsNewRouteScreen")
    ).ConnectionsNewRouteScreen,
);
const AddProjectDestinationRoute = deferredScreen(
  () =>
    (
      require("./features/projects/AddProjectDestinationRoute") as typeof import("./features/projects/AddProjectDestinationRoute")
    ).AddProjectDestinationRoute,
);
const AddProjectLocalRoute = deferredScreen(
  () =>
    (
      require("./features/projects/AddProjectLocalRoute") as typeof import("./features/projects/AddProjectLocalRoute")
    ).AddProjectLocalRoute,
);
const AddProjectNewRoute = deferredScreen(
  () =>
    (
      require("./features/projects/AddProjectNewRoute") as typeof import("./features/projects/AddProjectNewRoute")
    ).AddProjectNewRoute,
);
const AddProjectRepositoryRoute = deferredScreen(
  () =>
    (
      require("./features/projects/AddProjectRepositoryRoute") as typeof import("./features/projects/AddProjectRepositoryRoute")
    ).AddProjectRepositoryRoute,
);
const AddProjectSourceRoute = deferredScreen(
  () =>
    (
      require("./features/projects/AddProjectSourceRoute") as typeof import("./features/projects/AddProjectSourceRoute")
    ).AddProjectSourceRoute,
);
const NewTaskDraftRouteScreen = deferredScreen(
  () =>
    (
      require("./features/threads/NewTaskDraftRouteScreen") as typeof import("./features/threads/NewTaskDraftRouteScreen")
    ).NewTaskDraftRouteScreen,
);
const NewTaskBranchPickerRouteScreen = deferredScreen(
  () =>
    (
      require("./features/threads/NewTaskContextPickerScreens") as typeof import("./features/threads/NewTaskContextPickerScreens")
    ).NewTaskBranchPickerRouteScreen,
);
const NewTaskEnvironmentPickerRouteScreen = deferredScreen(
  () =>
    (
      require("./features/threads/NewTaskContextPickerScreens") as typeof import("./features/threads/NewTaskContextPickerScreens")
    ).NewTaskEnvironmentPickerRouteScreen,
);
const ExistingThreadSettingsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/threads/ThreadSettingsSheet") as typeof import("./features/threads/ThreadSettingsSheet")
    ).ExistingThreadSettingsRouteScreen,
);
const NewTaskThreadSettingsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/threads/ThreadSettingsSheet") as typeof import("./features/threads/ThreadSettingsSheet")
    ).NewTaskThreadSettingsRouteScreen,
);
const NewTaskRouteScreen = deferredScreen(
  () =>
    (
      require("./features/threads/NewTaskRouteScreen") as typeof import("./features/threads/NewTaskRouteScreen")
    ).NewTaskRouteScreen,
);
const UsageLimitAccountScreen = deferredScreen(
  () =>
    (
      require("./features/usage/UsageLimitsPooled") as typeof import("./features/usage/UsageLimitsPooled")
    ).UsageLimitAccountScreen,
);
const DevicePreviewRouteScreen = deferredScreen(
  () =>
    (
      require("./features/devices/DevicePreviewRouteScreen") as typeof import("./features/devices/DevicePreviewRouteScreen")
    ).DevicePreviewRouteScreen,
);
const BrowserPreviewRouteScreen = deferredScreen(
  () =>
    (
      require("./features/browser/BrowserPreviewRouteScreen") as typeof import("./features/browser/BrowserPreviewRouteScreen")
    ).BrowserPreviewRouteScreen,
);
const SettingsAppearanceRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsAppearanceRouteScreen") as typeof import("./features/settings/SettingsAppearanceRouteScreen")
    ).SettingsAppearanceRouteScreen,
);
const SettingsClientStorageRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsClientStorageRouteScreen") as typeof import("./features/settings/SettingsClientStorageRouteScreen")
    ).SettingsClientStorageRouteScreen,
);
const SettingsDiagnosticsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/diagnostics/SettingsDiagnosticsRouteScreen") as typeof import("./features/diagnostics/SettingsDiagnosticsRouteScreen")
    ).SettingsDiagnosticsRouteScreen,
);
const SettingsProviderAccountsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsProviderAccountsRouteScreen") as typeof import("./features/settings/SettingsProviderAccountsRouteScreen")
    ).SettingsProviderAccountsRouteScreen,
);
const SettingsModelRankingsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsModelRankingsRouteScreen") as typeof import("./features/settings/SettingsModelRankingsRouteScreen")
    ).SettingsModelRankingsRouteScreen,
);
const SettingsBotsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsBotsRouteScreen") as typeof import("./features/settings/SettingsBotsRouteScreen")
    ).SettingsBotsRouteScreen,
);
const BotEditorSheet = deferredScreen(
  () =>
    (require("./features/bots/BotEditorSheet") as typeof import("./features/bots/BotEditorSheet"))
      .BotEditorSheet,
);
const BotInfoSheet = deferredScreen(
  () =>
    (require("./features/bots/BotInfoSheet") as typeof import("./features/bots/BotInfoSheet"))
      .BotInfoSheet,
);
const LinkChatSheet = deferredScreen(
  () =>
    (
      require("./features/threads/LinkChatSheet") as typeof import("./features/threads/LinkChatSheet")
    ).LinkChatSheet,
);
const LinkSettingsSheet = deferredScreen(
  () =>
    (
      require("./features/threads/LinkSettingsSheet") as typeof import("./features/threads/LinkSettingsSheet")
    ).LinkSettingsSheet,
);
const BotSendSheet = deferredScreen(
  () =>
    (require("./features/bots/BotSendSheet") as typeof import("./features/bots/BotSendSheet"))
      .BotSendSheet,
);
const SettingsAgentsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsAgentsRouteScreen") as typeof import("./features/settings/SettingsAgentsRouteScreen")
    ).SettingsAgentsRouteScreen,
);
const SettingsToolsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsToolsRouteScreen") as typeof import("./features/settings/SettingsToolsRouteScreen")
    ).SettingsToolsRouteScreen,
);
const SettingsComputerUseRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsComputerUseRouteScreen") as typeof import("./features/settings/SettingsComputerUseRouteScreen")
    ).SettingsComputerUseRouteScreen,
);
const SettingsAuthRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsAuthRouteScreen") as typeof import("./features/settings/SettingsAuthRouteScreen")
    ).SettingsAuthRouteScreen,
);
const SettingsEnvironmentDetailRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsEnvironmentDetailRouteScreen") as typeof import("./features/settings/SettingsEnvironmentDetailRouteScreen")
    ).SettingsEnvironmentDetailRouteScreen,
);
const SettingsEnvironmentsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsEnvironmentsRouteScreen") as typeof import("./features/settings/SettingsEnvironmentsRouteScreen")
    ).SettingsEnvironmentsRouteScreen,
);
const SettingsSkillsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsSkillsRouteScreen") as typeof import("./features/settings/SettingsSkillsRouteScreen")
    ).SettingsSkillsRouteScreen,
);
const SettingsFollowUpRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsFollowUpRouteScreen") as typeof import("./features/settings/SettingsFollowUpRouteScreen")
    ).SettingsFollowUpRouteScreen,
);
const SettingsStatusAccessoryRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsStatusAccessoryRouteScreen") as typeof import("./features/settings/SettingsStatusAccessoryRouteScreen")
    ).SettingsStatusAccessoryRouteScreen,
);
const SettingsEnvironmentAgentBehaviorRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsServerControlsRouteScreen") as typeof import("./features/settings/SettingsServerControlsRouteScreen")
    ).SettingsEnvironmentAgentBehaviorRouteScreen,
);
const SettingsEnvironmentMaintenanceRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsServerControlsRouteScreen") as typeof import("./features/settings/SettingsServerControlsRouteScreen")
    ).SettingsEnvironmentMaintenanceRouteScreen,
);
const SettingsEnvironmentNewThreadsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsServerControlsRouteScreen") as typeof import("./features/settings/SettingsServerControlsRouteScreen")
    ).SettingsEnvironmentNewThreadsRouteScreen,
);
const SettingsEnvironmentSourceControlRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsServerControlsRouteScreen") as typeof import("./features/settings/SettingsServerControlsRouteScreen")
    ).SettingsEnvironmentSourceControlRouteScreen,
);
const SettingsScheduledTasksRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsScheduledTasksRouteScreen") as typeof import("./features/settings/SettingsScheduledTasksRouteScreen")
    ).SettingsScheduledTasksRouteScreen,
);
const SettingsScheduledTaskNewRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsScheduledTasksRouteScreen") as typeof import("./features/settings/SettingsScheduledTasksRouteScreen")
    ).SettingsScheduledTaskNewRouteScreen,
);
const SettingsScheduledTaskEditRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsScheduledTasksRouteScreen") as typeof import("./features/settings/SettingsScheduledTasksRouteScreen")
    ).SettingsScheduledTaskEditRouteScreen,
);
const WorkflowsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/workflows/WorkflowsRouteScreen") as typeof import("./features/workflows/WorkflowsRouteScreen")
    ).WorkflowsRouteScreen,
);
const ScheduledTaskModelPickerRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/ScheduledTaskPickerScreens") as typeof import("./features/settings/ScheduledTaskPickerScreens")
    ).ScheduledTaskModelPickerRouteScreen,
);
const ScheduledTaskBranchPickerRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/ScheduledTaskPickerScreens") as typeof import("./features/settings/ScheduledTaskPickerScreens")
    ).ScheduledTaskBranchPickerRouteScreen,
);
const SettingsKeyboardRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsKeyboardRouteScreen") as typeof import("./features/settings/SettingsKeyboardRouteScreen")
    ).SettingsKeyboardRouteScreen,
);
const SettingsLegalRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsLegalRouteScreen") as typeof import("./features/settings/SettingsLegalRouteScreen")
    ).SettingsLegalRouteScreen,
);
const SettingsMicrophoneRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsMicrophoneRouteScreen") as typeof import("./features/settings/SettingsMicrophoneRouteScreen")
    ).SettingsMicrophoneRouteScreen,
);
const SettingsOpenSourceLicenseRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsOpenSourceLicensesRouteScreen") as typeof import("./features/settings/SettingsOpenSourceLicensesRouteScreen")
    ).SettingsOpenSourceLicenseRouteScreen,
);
const SettingsOpenSourceLicensesRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsOpenSourceLicensesRouteScreen") as typeof import("./features/settings/SettingsOpenSourceLicensesRouteScreen")
    ).SettingsOpenSourceLicensesRouteScreen,
);
const SettingsProjectGroupingRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsProjectGroupingRouteScreen") as typeof import("./features/settings/SettingsProjectGroupingRouteScreen")
    ).SettingsProjectGroupingRouteScreen,
);
const SettingsProjectOverviewRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsProjectOverviewRouteScreen") as typeof import("./features/settings/SettingsProjectOverviewRouteScreen")
    ).SettingsProjectOverviewRouteScreen,
);
const UsageRouteScreen = deferredScreen(
  () =>
    (
      require("./features/usage/UsageRouteScreen") as typeof import("./features/usage/UsageRouteScreen")
    ).UsageRouteScreen,
);
const SettingsAboutRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsAboutRouteScreen") as typeof import("./features/settings/SettingsAboutRouteScreen")
    ).SettingsAboutRouteScreen,
);
const SettingsNotificationsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsNotificationsRouteScreen") as typeof import("./features/settings/SettingsNotificationsRouteScreen")
    ).SettingsNotificationsRouteScreen,
);
const SettingsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsRouteScreen") as typeof import("./features/settings/SettingsRouteScreen")
    ).SettingsRouteScreen,
);
const SettingsThreadsRouteScreen = deferredScreen(
  () =>
    (
      require("./features/settings/SettingsThreadsRouteScreen") as typeof import("./features/settings/SettingsThreadsRouteScreen")
    ).SettingsThreadsRouteScreen,
);

const HEADER_SCROLL_EDGE_EFFECTS = nativeHeaderScrollEdgeEffects(Platform.OS, Platform.Version);

type AppScreenOptions = NativeStackNavigationOptions & {
  readonly unstable_navigationItemStyle?: "editor";
};

// Shared header presets. Screens only override genuinely dynamic values (titles,
// subtitles, toolbar items, search callbacks) via NativeStackScreenOptions.
//
// GLASS: transparent header over the screen's primary scroll view on supported
// iOS versions. Pre-glass iOS gets the same solid material as internal-scroll
// surfaces so content is laid out below the bar instead of underlapping it.
const GLASS_HEADER_OPTIONS: AppScreenOptions = {
  headerBackButtonDisplayMode: "minimal",
  headerBackTitle: "",
  headerLargeTitle: false,
  headerShadowVisible: false,
  headerShown: true,
  headerStyle: NATIVE_LIQUID_GLASS_SUPPORTED ? { backgroundColor: "transparent" } : undefined,
  headerTitleStyle: { fontSize: 18, fontWeight: "800" },
  headerTransparent: NATIVE_LIQUID_GLASS_SUPPORTED,
  scrollEdgeEffects: NATIVE_LIQUID_GLASS_SUPPORTED ? HEADER_SCROLL_EDGE_EFFECTS : undefined,
  unstable_navigationItemStyle: NATIVE_LIQUID_GLASS_SUPPORTED ? "editor" : undefined,
};

const NOTES_HEADER_OPTIONS: AppScreenOptions = {
  ...GLASS_HEADER_OPTIONS,
  title: "Notes",
  headerLargeTitle: true,
  unstable_navigationItemStyle: undefined,
  headerShown: Platform.OS !== "android",
};

// Android PR screens render their own Material toolbar.
const PULL_REQUEST_HEADER_OPTIONS: AppScreenOptions = {
  ...GLASS_HEADER_OPTIONS,
  headerShown: Platform.OS !== "android",
};

// SOLID: opaque sheet-colored header for surfaces that manage their own viewport.
const SOLID_HEADER_OPTIONS: AppScreenOptions = {
  headerBackButtonDisplayMode: "minimal",
  headerBackTitle: "",
  headerLargeTitle: false,
  headerShadowVisible: false,
  headerShown: true,
  headerTitleStyle: { fontSize: 18, fontWeight: "800" },
  headerTransparent: false,
  unstable_navigationItemStyle: Platform.OS === "ios" ? "editor" : undefined,
};

// Solid header variant for screens inside sheets (centered title, no editor style).
const SHEET_SOLID_HEADER_OPTIONS: AppScreenOptions = {
  ...SOLID_HEADER_OPTIONS,
  unstable_navigationItemStyle: undefined,
};

// A native glass header for a sheet screen whose primary child is a scroll
// view. The centered sheet title stays stable while UIKit supplies scroll-edge
// fading from that child.
const SHEET_GLASS_HEADER_OPTIONS: AppScreenOptions = {
  ...GLASS_HEADER_OPTIONS,
  unstable_navigationItemStyle: undefined,
};

const LEGAL_DOCUMENT_HEADER_OPTIONS: AppScreenOptions = {
  ...SHEET_SOLID_HEADER_OPTIONS,
  headerBackVisible: false,
  headerLeft: SettingsLegalDocumentCloseHeaderButton,
  headerRight: () => <SettingsLegalDocumentExternalHeaderButton />,
  presentation: "fullScreenModal",
};

// A navigator container leaves horizontal safe-area handling to its leaf screens. Inset
// the container too and its native header ends short of a side strip (iPhone Duo).
const NESTED_NAVIGATOR_OPTIONS = { ...SELF_INSET_SCREEN_OPTIONS, headerShown: false };

// Sheets an installed Settings › Agents extension adds; none in public builds. Untyped
// on purpose: extensions open them by name.
const settingsExtensionScreens = Object.fromEntries(
  MOBILE_AGENTS_SETTINGS_EXTENSIONS.flatMap((ext) => ext.screens).map((route) => [
    route.routeName,
    createNativeStackScreen({
      screen: route.Screen,
      linking: route.linkingPath,
      options: {
        // The sheet draws its own header and Done button.
        ...NESTED_NAVIGATOR_OPTIONS,
        title: route.title,
        ...(Platform.OS === "android"
          ? { presentation: "card" as const }
          : {
              ...FORM_SHEET_PRESENTATION_OPTIONS,
              sheetAllowedDetents: [1],
              sheetGrabberVisible: true,
            }),
      },
    }),
  ]),
) as Record<never, never>;

const SettingsContentStack = createV5SheetStackNavigator({
  initialRouteName: "Settings",
  screenOptions: {
    ...GLASS_HEADER_OPTIONS,
    // Sheets read better with the iOS-default centered title (no editor style).
    unstable_navigationItemStyle: undefined,
  },
  screens: {
    Settings: createNativeStackScreen({
      screen: SettingsRouteScreen,
      linking: "",
      options: {
        title: "Settings",
      },
    }),
    SettingsEnvironments: createNativeStackScreen({
      screen: SettingsEnvironmentsRouteScreen,
      linking: "environments",
      options: {
        title: "Environments",
      },
    }),
    SettingsEnvironmentDetail: createNativeStackScreen({
      screen: SettingsEnvironmentDetailRouteScreen,
      linking: "environments/:environmentId",
      options: { title: "Environment" },
    }),
    SettingsEnvironmentNewThreads: createNativeStackScreen({
      screen: SettingsEnvironmentNewThreadsRouteScreen,
      linking: "new-threads",
      options: { title: "New chats" },
    }),
    SettingsEnvironmentSourceControl: createNativeStackScreen({
      screen: SettingsEnvironmentSourceControlRouteScreen,
      linking: "source-control",
      options: { title: "Source control" },
    }),
    SettingsEnvironmentAgentBehavior: createNativeStackScreen({
      screen: SettingsEnvironmentAgentBehaviorRouteScreen,
      linking: "agent-behavior",
      options: { title: "Agent behavior" },
    }),
    SettingsProviderAccounts: createNativeStackScreen({
      screen: SettingsProviderAccountsRouteScreen,
      linking: "provider-accounts",
      options: { title: "Provider accounts" },
    }),
    SettingsModelRankings: createNativeStackScreen({
      screen: SettingsModelRankingsRouteScreen,
      linking: "model-rankings",
      options: { title: "Model family rankings" },
    }),
    SettingsAgents: createNativeStackScreen({
      screen: SettingsAgentsRouteScreen,
      linking: "agents",
      options: { title: "Agents" },
    }),
    SettingsBots: createNativeStackScreen({
      screen: SettingsBotsRouteScreen,
      linking: "bots",
      options: { title: "Bots" },
    }),
    SettingsTools: createNativeStackScreen({
      screen: SettingsToolsRouteScreen,
      linking: "tools",
      options: { title: "Tools" },
    }),
    SettingsComputerUse: createNativeStackScreen({
      screen: SettingsComputerUseRouteScreen,
      linking: "computer-use",
      options: { title: "Computer use" },
    }),
    SettingsEnvironmentMaintenance: createNativeStackScreen({
      screen: SettingsEnvironmentMaintenanceRouteScreen,
      linking: "maintenance",
      options: { title: "Maintenance" },
    }),
    SettingsNotifications: createNativeStackScreen({
      screen: SettingsNotificationsRouteScreen,
      linking: "notifications",
      options: { title: "Notifications" },
    }),
    SettingsThreads: createNativeStackScreen({
      screen: SettingsThreadsRouteScreen,
      linking: "thread-preferences",
      options: { title: "Chats" },
    }),
    SettingsAbout: createNativeStackScreen({
      screen: SettingsAboutRouteScreen,
      linking: "about",
      options: { title: "About SSHCode" },
    }),
    SettingsEnvironmentNew: createNativeStackScreen({
      screen: ConnectionsNewRouteScreen,
      linking: "environment-new",
      options: {
        title: "Add Environment",
      },
    }),
    SettingsArchive: createNativeStackScreen({
      screen: ArchivedThreadsRouteScreen,
      linking: "archive",
      options: {
        title: "Archived chats",
      },
    }),
    SettingsAppearance: createNativeStackScreen({
      screen: SettingsAppearanceRouteScreen,
      linking: "appearance",
      options: {
        title: "Appearance",
      },
    }),
    SettingsProjectGrouping: createNativeStackScreen({
      screen: SettingsProjectGroupingRouteScreen,
      linking: "project-grouping",
      options: {
        title: "Project grouping",
      },
    }),
    SettingsOrganization: createNativeStackScreen({
      screen: SettingsProjectGroupingRouteScreen,
      linking: "organization",
      options: {
        title: "Project grouping",
      },
    }),
    SettingsProjectOverview: createNativeStackScreen({
      screen: SettingsProjectOverviewRouteScreen,
      linking: "project",
      options: { title: "Project overview" },
    }),
    SettingsKeyboard: createNativeStackScreen({
      screen: SettingsKeyboardRouteScreen,
      linking: "keyboard",
      options: {
        title: "Keyboard",
      },
    }),
    SettingsMicrophone: createNativeStackScreen({
      screen: SettingsMicrophoneRouteScreen,
      linking: "microphone",
      options: {
        title: "Microphone",
      },
    }),
    SettingsFollowUp: createNativeStackScreen({
      screen: SettingsFollowUpRouteScreen,
      linking: "follow-ups",
      options: {
        title: "Follow-up messages",
      },
    }),
    SettingsNotes: createNativeStackScreen({
      screen: NotesRouteScreen,
      linking: "notes",
      options: { title: "Notes" },
    }),
    SettingsSkills: createNativeStackScreen({
      screen: SettingsSkillsRouteScreen,
      linking: "skills",
      options: { title: "Skills" },
    }),
    SettingsStatusAccessory: createNativeStackScreen({
      screen: SettingsStatusAccessoryRouteScreen,
      linking: "bottom-bar",
      options: {
        title: "Bottom bar",
      },
    }),
    SettingsScheduledTasks: createNativeStackScreen({
      screen: SettingsScheduledTasksRouteScreen,
      linking: "scheduled-tasks",
      options: {
        title: "Scheduled tasks",
        // Leave room to center UIKit's title beside the two trailing actions.
        headerTitleStyle: { fontSize: 16, fontWeight: "800" },
      },
    }),
    SettingsScheduledTaskNew: createNativeStackScreen({
      screen: SettingsScheduledTaskNewRouteScreen,
      linking: "scheduled-tasks/new",
      options: { title: "New scheduled task" },
    }),
    SettingsScheduledTaskEdit: createNativeStackScreen({
      screen: SettingsScheduledTaskEditRouteScreen,
      options: { title: "Edit scheduled task" },
    }),
    SettingsScheduledTaskBranch: createNativeStackScreen({
      screen: ScheduledTaskBranchPickerRouteScreen,
      options: { title: "Base branch" },
    }),
    SettingsScheduledTaskModel: createNativeStackScreen({
      screen: ScheduledTaskModelPickerRouteScreen,
      options: {
        ...NESTED_NAVIGATOR_OPTIONS,
        ...(Platform.OS === "android"
          ? { presentation: "card" as const }
          : {
              ...FORM_SHEET_PRESENTATION_OPTIONS,
              sheetAllowedDetents: [1],
              sheetGrabberVisible: true,
            }),
      },
    }),
    SettingsClientStorage: createNativeStackScreen({
      screen: SettingsClientStorageRouteScreen,
      linking: "client-storage",
      options: {
        title: "Client Storage",
      },
    }),
    SettingsDiagnostics: createNativeStackScreen({
      screen: SettingsDiagnosticsRouteScreen,
      linking: "diagnostics",
      options: {
        title: "Diagnostics",
      },
    }),
    // Deliberately the one settings screen with no `linking:` path. Its params
    // are a tap-time snapshot, not a stable resource address: `now` is the
    // wall-clock of the tap, `environmentIds` is the usage screen's local
    // filter selection, and the window id/kind identify freshly aggregated
    // pools. React Navigation round-trips non-path params through the URL as
    // query strings, so a path here would bake in a permanently stale
    // timestamp and filter. The deep linkable surface is the list at
    // `settings/usage`, which rebuilds this state and pushes the detail from a
    // tapped account segment.
    SettingsUsageAccount: createNativeStackScreen({
      screen: UsageLimitAccountScreen,
      options: { title: "Account" },
    }),
    SettingsOpenSourceLicenses: createNativeStackScreen({
      screen: SettingsOpenSourceLicensesRouteScreen,
      linking: "open-source-licenses",
      options: {
        title: "Open source licenses",
      },
    }),
    SettingsOpenSourceLicense: createNativeStackScreen({
      screen: SettingsOpenSourceLicenseRouteScreen,
      linking: "open-source-licenses/:entryKey",
      options: {
        title: "License notice",
      },
    }),
    SettingsUsage: createNativeStackScreen({
      screen: UsageRouteScreen,
      linking: "usage",
      options: {
        title: "Usage",
      },
    }),
    ...settingsExtensionScreens,
  },
});

// The outer stack never owns visible chrome. Settings routes render inside a
// nested stack whose native header remains mounted, while Clerk owns auth chrome.
// Keeping bar visibility invariant avoids iOS 26's headerless-to-headered jump.
const SettingsSheetStack = createV5SheetStackNavigator({
  initialRouteName: "SettingsContent",
  screenOptions: {
    headerShown: false,
  },
  screens: {
    SettingsContent: createNativeStackScreen({
      screen: SettingsContentStack,
      options: NESTED_NAVIGATOR_OPTIONS,
      linking: "",
      layout: ({ children }) => (
        <SettingsEnvironmentFilterProvider>
          <ScheduledTaskEditorProvider>{children}</ScheduledTaskEditorProvider>
        </SettingsEnvironmentFilterProvider>
      ),
    }),
    SettingsAuth: createNativeStackScreen({
      screen: SettingsAuthRouteScreen,
      linking: "auth",
    }),
    SettingsWaitlist: createNativeStackScreen({
      // Keep the old deep link working after the Connect GA launch.
      screen: SettingsAuthRouteScreen,
      linking: "waitlist",
    }),
  },
});

// Thread routes live FLAT in the root stack (not in a nested navigator). A nested
// stack means a second UINavigationController with its own UINavigationBar, which
// breaks iOS 26's shared-header morphing between Home and Thread (each pair inside
// one bar morphs; across two bars the whole screen slides). Flat linking paths keep
// the same deep-link URLs the nested config produced.
const THREAD_LINKING_PREFIX = "threads/:environmentId/:threadId";

// New-task / add-project flow: the nested navigator owns the header and pushes
// whether the flow opens in the workspace or in a compact form sheet.
const NewTaskSheetStack = createNativeStackNavigator({
  initialRouteName: "NewTask",
  screenOptions: {
    ...SHEET_GLASS_HEADER_OPTIONS,
    // The form-sheet host owns the one opaque adaptive surface. Child screens
    // and the navigation bar stay transparent over it, avoiding visible color
    // slabs as view controllers move horizontally.
    contentStyle: Platform.OS === "ios" ? { backgroundColor: "transparent" } : undefined,
    // UIKit's default push adds a dimming shadow and independently transitions
    // the navigation bar. Both read as mismatched sheet backgrounds here.
    // simple_push retains native push/pop gestures without either artifact.
    animation: Platform.OS === "ios" ? "simple_push" : undefined,
    animationDuration: Platform.OS === "ios" ? 350 : undefined,
  },
  screens: {
    NewTask: createNativeStackScreen({
      screen: NewTaskRouteScreen,
      linking: "",
      options: {
        title: "New chat",
      },
    }),
    NewTaskDraft: createNativeStackScreen({
      screen: NewTaskDraftRouteScreen,
      linking: "draft",
      options: ({ route }) => ({
        ...SELF_INSET_SCREEN_OPTIONS,
        headerBackVisible: false,
        title: "",
        // Stands in for the project list on open; a push there would read as
        // a second screen sliding in.
        ...((route.params as { readonly instant?: unknown } | undefined)?.instant
          ? { animation: "none" as const }
          : {}),
      }),
    }),
    NewTaskEnvironment: createNativeStackScreen({
      screen: NewTaskEnvironmentPickerRouteScreen,
      linking: "draft/environment",
      options: {
        title: "Environment",
      },
    }),
    NewTaskBranch: createNativeStackScreen({
      screen: NewTaskBranchPickerRouteScreen,
      linking: "draft/branch",
      options: {
        title: "Branch",
      },
    }),
    // The same file view the thread composer pushes. A draft has no thread, so it names its
    // own workspace through route params instead of resolving one from a selected thread.
    NewTaskFile: createNativeStackScreen({
      screen: ThreadFileScreen,
      linking: "draft/files/:path*",
      options: SOLID_HEADER_OPTIONS,
    }),
    NewTaskAttachment: createNativeStackScreen({
      screen: AttachmentFileScreen,
      linking: "draft/attachments/:attachmentId",
      options: SOLID_HEADER_OPTIONS,
    }),
    ThreadSettings: createNativeStackScreen({
      screen: NewTaskThreadSettingsRouteScreen,
      linking: "draft/settings",
      options: {
        ...NESTED_NAVIGATOR_OPTIONS,
        gestureEnabled: true,
        ...(Platform.OS === "android"
          ? { presentation: "card" as const }
          : {
              ...FORM_SHEET_PRESENTATION_OPTIONS,
              sheetAllowedDetents: [1],
              sheetGrabberVisible: true,
            }),
      },
    }),
    AddProject: createNativeStackScreen({
      screen: AddProjectSourceRoute,
      linking: "add-project",
      options: {
        title: "Add Project",
      },
    }),
    AddProjectRepository: createNativeStackScreen({
      screen: AddProjectRepositoryRoute,
      linking: "add-project/repository",
    }),
    AddProjectDestination: createNativeStackScreen({
      screen: AddProjectDestinationRoute,
      linking: "add-project/destination",
    }),
    AddProjectLocal: createNativeStackScreen({
      screen: AddProjectLocalRoute,
      linking: "add-project/local",
    }),
    AddProjectNew: createNativeStackScreen({
      screen: AddProjectNewRoute,
      linking: "add-project/new",
    }),
  },
});

// Routes presented as sheets/overlays ON TOP of the workspace. They must not
// influence the adaptive workspace layout: opening Settings over Home should
// not flip the sidebar in or change the active thread.
const WORKSPACE_OVERLAY_ROUTES = new Set([
  "PullRequestReview",
  "PullRequestInlineComment",
  "ConnectOnboarding",
  "Connections",
  "ConnectionsNew",
  "GitBranches",
  "GitCommit",
  "GitConfirm",
  "GitOverview",
  "NewTaskSheet",
  "SettingsLegal",
  "SettingsSheet",
  "ThreadAgents",
  "ThreadProgress",
  "ThreadTeamBoard",
  "ThreadQueue",
  "ThreadSideChat",
  "BotEditor",
  "BotInfo",
  "BotSend",
  "LinkChat",
  "ThreadReviewComment",
  "ThreadDevicePreview",
  "ThreadBrowserPreview",
  "ThreadSettingsSheet",
]);

/**
 * Location of the topmost non-overlay route, including its key so thread
 * selection can dismiss sheets without replacing the wrong destination.
 */
function workspaceLocationFromState(state: NavigationState) {
  const routes = state.routes.filter((route) => !WORKSPACE_OVERLAY_ROUTES.has(route.name));
  const effectiveState =
    routes.length > 0 && routes.length !== state.routes.length
      ? ({ ...state, routes, index: routes.length - 1 } as NavigationState)
      : state;
  const path = getPathFromState(effectiveState, navigationPathConfig);
  return {
    pathname: path.startsWith("/") ? path : `/${path}`,
    routeKey: effectiveState.routes[effectiveState.index]?.key,
  };
}

// The drain hook subscribes to the outbox, all thread shells, projects, and
// connection statuses. Hosting it in a null-rendering leaf keeps those
// updates from re-rendering RootStackLayout (and with it every screen) on
// each enqueue, shell change, or reconnect.
function ThreadOutboxDrainWorker() {
  useThreadOutboxDrain();
  usePendingSendDrain();
  useComposerAttachmentUploadWorker();
  return null;
}

function RootStackLayout(props: {
  readonly children: React.ReactNode;
  readonly state: NavigationState;
}) {
  const navigation = useNavigation();
  const { pendingShare } = useIncomingShare();
  const sharePresentationRef = useRef(EMPTY_INCOMING_SHARE_PRESENTATION_STATE);
  // Keyboard commands follow the top route; notification suppression follows
  // the thread beneath overlay sheets.
  const path = getPathFromState(props.state, navigationPathConfig);
  const pathname = path.startsWith("/") ? path : `/${path}`;
  const workspaceLocation = workspaceLocationFromState(props.state);
  useAgentNotificationNavigation(workspaceLocation.pathname);
  // Presents the T3 Connect onboarding sheet after an in-session sign-in.
  useConnectOnboardingNavigation();
  // Launcher app shortcuts: routes shortcut taps and tracks opened threads.
  useAppShortcuts(props.state);
  useEffect(() => {
    const topRouteName = props.state.routes[props.state.index]?.name;
    const transition = transitionIncomingSharePresentation(sharePresentationRef.current, {
      isShareSheetPresented: topRouteName === "NewTaskSheet",
      pendingShareId: pendingShare?.id ?? null,
    });
    sharePresentationRef.current = transition.state;
    if (!transition.shareIdToPresent) {
      return;
    }
    navigation.navigate("NewTaskSheet", {
      screen: "NewTask",
      params: { incomingShareId: transition.shareIdToPresent },
    });
  }, [navigation, pendingShare, props.state]);

  return (
    <HardwareKeyboardCommandProvider pathname={pathname}>
      <ThreadOutboxDrainWorker />
      <DraftSyncCoordinator />
      <ShowcaseCaptureCoordinator pathname={pathname} />
      <ExistingThreadSettingsRouteProvider>
        <AndroidWorkspaceTabsProvider>
          <AdaptiveWorkspaceLayout
            pathname={workspaceLocation.pathname}
            workspaceRouteKey={workspaceLocation.routeKey}
            selectedPullRequestKey={selectedPullRequestKey(props.state)}
          >
            {props.children}
            <HardwareKeyboardCommandOverlay />
          </AdaptiveWorkspaceLayout>
        </AndroidWorkspaceTabsProvider>
      </ExistingThreadSettingsRouteProvider>
    </HardwareKeyboardCommandProvider>
  );
}

function NotFoundScreen() {
  const navigation = useNavigation();
  const screenBgStyle = StyleSheet.flatten(useResolveClassNames("bg-screen"));
  const primaryBgStyle = StyleSheet.flatten(useResolveClassNames("bg-primary"));
  const returnHomeButtonStyle = StyleSheet.flatten([
    {
      borderRadius: 999,
      paddingHorizontal: 20,
      paddingVertical: 14,
    },
    primaryBgStyle,
  ]);

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        flexGrow: 1,
        alignItems: "center",
        justifyContent: "center",
        gap: 16,
        paddingHorizontal: 24,
        paddingVertical: 32,
      }}
      style={[{ flex: 1 }, screenBgStyle]}
    >
      <Text className="text-3xl font-t3-bold text-foreground" selectable>
        Route not found
      </Text>
      <Pressable
        style={returnHomeButtonStyle}
        onPress={() => navigation.dispatch(StackActions.replace("Home"))}
      >
        <Text className="text-base font-t3-bold text-primary-foreground">Return home</Text>
      </Pressable>
    </ScrollView>
  );
}

const RootStackConfig = createWorkspaceStackNavigator({
  initialRouteName: "Home",
  layout: RootStackLayout,
  screenOptions: {
    headerShown: false,
  },
  screens: {
    Home: createNativeStackScreen({
      screen: WorkspaceRootScreen,
      linking: "",
      options: {
        ...GLASS_HEADER_OPTIONS,
        contentStyle: { backgroundColor: "transparent" },
        headerBackVisible: false,
        // The home chat list pads itself, so the home sky runs under a side strip.
        ...SELF_INSET_SCREEN_OPTIONS,
        ...getCompactBrandHeaderOptions(),
      },
    }),
    Workflows: createNativeStackScreen({
      screen: WorkflowsRouteScreen,
      linking: "workflows",
      options: { ...NOTES_HEADER_OPTIONS, title: "Workflows", headerLargeTitle: false },
    }),
    Notes: createNativeStackScreen({
      screen: NotesRouteScreen,
      linking: "notes",
      options: NOTES_HEADER_OPTIONS,
    }),
    PullRequest: createNativeStackScreen({
      screen: PullRequestRouteScreen,
      linking: {
        path: "pull-requests/:environmentId/:projectId/:repository/:number",
        parse: { number: Number },
      },
      options: PULL_REQUEST_HEADER_OPTIONS,
    }),
    PullRequestGuideStop: createNativeStackScreen({
      screen: PullRequestGuideStopScreen,
      options: PULL_REQUEST_HEADER_OPTIONS,
    }),
    PullRequestFile: createNativeStackScreen({
      screen: PullRequestFileRouteScreen,
      options: PULL_REQUEST_HEADER_OPTIONS,
    }),
    PullRequestFiles: createNativeStackScreen({
      screen: PullRequestFilesRouteScreen,
      options: {
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        sheetAllowedDetents: [0.6, 0.92],
        sheetGrabberVisible: true,
        headerShown: false,
      },
    }),
    PullRequestReviewers: createNativeStackScreen({
      screen: PullRequestReviewersScreen,
      options: {
        ...PULL_REQUEST_HEADER_OPTIONS,
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        sheetAllowedDetents: [0.75, 0.92],
        sheetGrabberVisible: true,
        headerBackVisible: false,
      },
    }),
    PullRequestDiscussion: createNativeStackScreen({
      screen: PullRequestDiscussionScreen,
      options: PULL_REQUEST_HEADER_OPTIONS,
    }),
    PullRequestInlineComment: createNativeStackScreen({
      screen: PullRequestInlineCommentScreen,
      options: {
        ...(Platform.OS === "android"
          ? { presentation: "fullScreenModal" as const }
          : FORM_SHEET_PRESENTATION_OPTIONS),
        sheetAllowedDetents: Platform.OS === "android" ? undefined : [0.75, 0.92],
        sheetGrabberVisible: Platform.OS !== "android",
        headerShown: false,
      },
    }),
    PullRequestReview: createNativeStackScreen({
      screen: PullRequestReviewSheet,
      options: {
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        sheetAllowedDetents: [0.75, 0.92],
        sheetGrabberVisible: true,
        headerShown: false,
      },
    }),
    Thread: createNativeStackScreen({
      screen: ThreadRouteScreen,
      linking: THREAD_LINKING_PREFIX,
      options: GLASS_HEADER_OPTIONS,
    }),
    TerminalSession: createNativeStackScreen({
      screen: TerminalSessionRouteScreen,
      linking: "terminal/:environmentId/:sessionId",
      options: GLASS_HEADER_OPTIONS,
    }),
    ThreadTerminal: createNativeStackScreen({
      screen: ThreadTerminalRouteScreen,
      linking: `${THREAD_LINKING_PREFIX}/terminal`,
      options: SOLID_HEADER_OPTIONS,
    }),
    ThreadDevicePreview: createNativeStackScreen({
      screen: DevicePreviewRouteScreen,
      linking: `${THREAD_LINKING_PREFIX}/devices`,
      options: {
        presentation: "fullScreenModal",
        headerShown: false,
        gestureEnabled: false,
        autoHideHomeIndicator: true,
        navigationBarHidden: true,
      },
    }),
    ThreadBrowserPreview: createNativeStackScreen({
      screen: BrowserPreviewRouteScreen,
      linking: `${THREAD_LINKING_PREFIX}/browser`,
      options: {
        presentation: "fullScreenModal",
        headerShown: false,
        gestureEnabled: false,
      },
    }),
    ThreadReview: createNativeStackScreen({
      screen: ReviewSheet,
      linking: `${THREAD_LINKING_PREFIX}/review`,
      options: GLASS_HEADER_OPTIONS,
    }),
    ThreadReviewComment: createNativeStackScreen({
      screen: ReviewCommentComposerSheet,
      linking: `${THREAD_LINKING_PREFIX}/review-comment`,
      options: {
        // Android cannot host the keyboard-driven comment composer inside a
        // formSheet; use a full-screen modal there instead.
        ...(Platform.OS === "android"
          ? { presentation: "fullScreenModal" as const }
          : FORM_SHEET_PRESENTATION_OPTIONS),
        sheetAllowedDetents: Platform.OS === "android" ? undefined : [0.55, 0.92],
        sheetGrabberVisible: Platform.OS !== "android",
      },
    }),
    ThreadFiles: createNativeStackScreen({
      screen: ThreadFilesTreeScreen,
      linking: `${THREAD_LINKING_PREFIX}/files`,
      options: {
        ...GLASS_HEADER_OPTIONS,
        title: "Files",
      },
    }),
    ThreadFile: createNativeStackScreen({
      screen: ThreadFileScreen,
      linking: `${THREAD_LINKING_PREFIX}/files/:path*`,
      options: GLASS_HEADER_OPTIONS,
    }),
    ThreadMcpApp: createNativeStackScreen({
      screen: McpAppFullscreenScreen,
      linking: `${THREAD_LINKING_PREFIX}/apps/:itemId`,
      options: {
        presentation: "fullScreenModal",
        headerShown: false,
        gestureEnabled: false,
      },
    }),
    ThreadAttachment: createNativeStackScreen({
      screen: AttachmentFileScreen,
      linking: `${THREAD_LINKING_PREFIX}/attachments/:attachmentId`,
      options: SOLID_HEADER_OPTIONS,
    }),
    // Deliberately the one root route with no `linking:` path. The route
    // carries zero params: its content is a session object (staged model,
    // provider groups, and live update callbacks) that the active
    // ThreadComposer presents into ExistingThreadSettingsRouteProvider before
    // pushing this screen — state no URL can reconstruct. Reached without a
    // presented session the screen navigates straight back, so a path would
    // only produce a flash-and-dismiss link. Deep links to a thread land on
    // `threads/:environmentId/:threadId`, where this sheet is one tap away.
    ThreadSettingsSheet: createNativeStackScreen({
      screen: ExistingThreadSettingsRouteScreen,
      options: {
        ...NESTED_NAVIGATOR_OPTIONS,
        gestureEnabled: true,
        ...(Platform.OS === "android"
          ? { presentation: "card" as const }
          : {
              ...FORM_SHEET_PRESENTATION_OPTIONS,
              sheetAllowedDetents: [1],
              sheetGrabberVisible: true,
            }),
      },
    }),
    ThreadQueue: createNativeStackScreen({
      screen: ThreadQueueSheet,
      options: {
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        headerShown: false,
        sheetAllowedDetents: [0.65, 0.95],
        sheetGrabberVisible: true,
      },
    }),
    // The read-only Overview prototype, opened from the top of Home.
    Overview: createNativeStackScreen({
      screen: OverviewSheet,
      linking: "overview",
      options: {
        headerShown: false,
        ...(Platform.OS === "android"
          ? { presentation: "fullScreenModal" as const }
          : {
              ...FORM_SHEET_PRESENTATION_OPTIONS,
              sheetAllowedDetents: [0.6, 0.95],
              sheetGrabberVisible: true,
            }),
      },
    }),
    // Claude Code's /btw and Codex's /side. Session state with no URL: a
    // side chat only lives while this sheet is open.
    ThreadSideChat: createNativeStackScreen({
      screen: ThreadSideChatSheet,
      options: {
        headerShown: false,
        ...(Platform.OS === "android"
          ? { presentation: "fullScreenModal" as const }
          : {
              ...FORM_SHEET_PRESENTATION_OPTIONS,
              sheetAllowedDetents: [0.6, 0.95],
              sheetGrabberVisible: true,
            }),
      },
    }),
    // Bots: New/Edit bot, a bot's info (from its chat's header) and "Send to <bot>…".
    BotEditor: createNativeStackScreen({
      screen: BotEditorSheet,
      options: {
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        headerShown: false,
        sheetAllowedDetents: [0.92],
        sheetGrabberVisible: true,
      },
    }),
    BotInfo: createNativeStackScreen({
      screen: BotInfoSheet,
      options: {
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        headerShown: false,
        sheetAllowedDetents: [0.6, 0.92],
        sheetGrabberVisible: true,
      },
    }),
    BotSend: createNativeStackScreen({
      screen: BotSendSheet,
      options: {
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        headerShown: false,
        sheetAllowedDetents: [0.5],
        sheetGrabberVisible: true,
      },
    }),
    LinkChat: createNativeStackScreen({
      screen: LinkChatSheet,
      options: {
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        headerShown: false,
        sheetAllowedDetents: [0.6, 0.92],
        sheetGrabberVisible: true,
      },
    }),
    LinkSettings: createNativeStackScreen({
      screen: LinkSettingsSheet,
      options: {
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        headerShown: false,
        sheetAllowedDetents: [0.6, 0.92],
        sheetGrabberVisible: true,
      },
    }),
    ThreadAgents: createNativeStackScreen({
      screen: ThreadAgentsSheet,
      options: {
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        headerShown: false,
        sheetAllowedDetents: [0.5, 0.9],
        sheetGrabberVisible: true,
      },
    }),
    // Token use High: the working pill opens the chat's live progress card.
    ThreadProgress: createNativeStackScreen({
      screen: ThreadProgressSheet,
      options: {
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        headerShown: false,
        sheetAllowedDetents: [0.5, 0.9],
        sheetGrabberVisible: true,
      },
    }),
    // The lead's team board: medium to start, pulled up to large.
    ThreadTeamBoard: createNativeStackScreen({
      screen: ThreadTeamBoardSheet,
      options: {
        headerShown: false,
        ...(Platform.OS === "android"
          ? { presentation: "fullScreenModal" as const }
          : {
              ...FORM_SHEET_PRESENTATION_OPTIONS,
              sheetAllowedDetents: [0.5, 1],
              sheetGrabberVisible: true,
            }),
      },
    }),
    GitOverview: createNativeStackScreen({
      screen: GitOverviewSheet,
      linking: `${THREAD_LINKING_PREFIX}/git`,
      options: {
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        sheetAllowedDetents: [0.55, 0.92],
        sheetGrabberVisible: true,
      },
    }),
    GitCommit: createNativeStackScreen({
      screen: GitCommitSheet,
      linking: `${THREAD_LINKING_PREFIX}/git/commit`,
      options: {
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        sheetAllowedDetents: [0.55, 0.92],
        sheetGrabberVisible: true,
      },
    }),
    GitBranches: createNativeStackScreen({
      screen: GitBranchesSheet,
      linking: `${THREAD_LINKING_PREFIX}/git/branches`,
      options: {
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        sheetAllowedDetents: [0.55, 0.92],
        sheetGrabberVisible: true,
      },
    }),
    GitConfirm: createNativeStackScreen({
      screen: GitConfirmSheet,
      linking: `${THREAD_LINKING_PREFIX}/git-confirm`,
      options: {
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        sheetAllowedDetents: [0.45, 0.7],
        sheetGrabberVisible: true,
      },
    }),
    SettingsSheet: createNativeStackScreen({
      screen: SettingsSheetStack,
      linking: "settings",
      options: {
        ...NESTED_NAVIGATOR_OPTIONS,
        gestureEnabled: true,
        headerShown: false,
      },
    }),
    SettingsLegal: createNativeStackScreen({
      screen: SettingsLegalRouteScreen,
      linking: "settings/legal",
      options: {
        ...LEGAL_DOCUMENT_HEADER_OPTIONS,
        title: "Legal",
      },
    }),
    ConnectOnboarding: createNativeStackScreen({
      screen: ConnectOnboardingRouteScreen,
      linking: "connect-onboarding",
      options: {
        // A root-level Android formSheet does not host the native stack bar;
        // the route renders an embedded AndroidSheetHeader instead.
        ...(Platform.OS === "android" ? { headerShown: false } : SHEET_SOLID_HEADER_OPTIONS),
        title: "Set up T3 Connect",
        gestureEnabled: true,
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        sheetAllowedDetents: [0.6, 0.95],
        sheetGrabberVisible: true,
      },
    }),
    Connections: createNativeStackScreen({
      screen: ConnectionsRouteScreen,
      linking: "connections",
      options: {
        title: "Environments",
        // Android: full page; the screen renders its own AndroidScreenHeader,
        // so the native bar stays hidden. iOS keeps the sheet.
        ...(Platform.OS === "android"
          ? { presentation: "card" as const, headerShown: false }
          : {
              ...FORM_SHEET_PRESENTATION_OPTIONS,
              sheetAllowedDetents: [0.55, 0.7],
              sheetGrabberVisible: true,
            }),
      },
    }),
    ConnectionsNew: createNativeStackScreen({
      screen: ConnectionsNewRouteScreen,
      linking: "connections/new",
      options: {
        // Keep the iOS header visible from the first render so the sheet's
        // native header stack mounts without remounting the pairing form.
        ...(Platform.OS === "ios" ? SHEET_GLASS_HEADER_OPTIONS : undefined),
        title: "Add Environment",
        ...FORM_SHEET_PRESENTATION_OPTIONS,
        sheetAllowedDetents: [0.55, 0.7],
        sheetGrabberVisible: true,
      },
    }),
    NewTaskSheet: createNativeStackScreen({
      screen: NewTaskSheetStack,
      linking: "new",
      // The whole new-task flow (choose project → draft → add project) shares
      // draft state via NewTaskFlowProvider. The expo-router era mounted it in
      // app/new/_layout.tsx; this layout wrapper is the native-stack equivalent.
      // A screen's layout replaces the navigator's screenLayout.
      layout: ({ children, route }) => (
        <GuardedScreenLayout route={route}>
          <NewTaskFlowProvider>
            <View className="flex-1 bg-sheet-solid">{children}</View>
          </NewTaskFlowProvider>
        </GuardedScreenLayout>
      ),
      options: {
        ...NESTED_NAVIGATOR_OPTIONS,
        gestureEnabled: true,
        headerShown: false,
      },
    }),
    NotFound: createNativeStackScreen({
      screen: NotFoundScreen,
      linking: "*",
    }),
  },
});

function GuardedScreenLayout(props: {
  readonly children: ReactNode;
  readonly route: { readonly name: string; readonly params?: object | undefined };
}) {
  return (
    <RenderErrorBoundary
      resetKeys={[props.route.params]}
      renderFallback={(fallback) => (
        <ScreenRenderFallback {...fallback} routeName={props.route.name} />
      )}
    >
      {props.children}
    </RenderErrorBoundary>
  );
}

function ScreenRenderFallback(props: RenderFailureProps & { readonly routeName: string }) {
  const navigation = useNavigation();
  const exit = navigation.canGoBack()
    ? { label: "Go back", onPress: () => navigation.goBack() }
    : props.routeName === "Home"
      ? { label: "Open settings", onPress: () => navigation.navigate("SettingsSheet") }
      : { label: "Return home", onPress: () => navigation.dispatch(StackActions.replace("Home")) };

  return <RenderFailureView {...props} exit={exit} />;
}

export const RootStack = RootStackConfig.with(function AdaptiveRootStack({ Navigator }) {
  const { width, height } = useWindowDimensions();
  const nativeMetrics = useNativeLayoutMetrics();
  const usesWorkspaceFlowScreens =
    Platform.OS === "android" || deriveLayout({ width, height, nativeMetrics }).usesSplitView;
  // Each open Settings or New task screen's presentation, kept through folds and resizes.
  const openSheetPresentations = useRef<Map<string, boolean>>(null);

  return (
    <Navigator
      screenLayout={GuardedScreenLayout}
      screenOptions={({ route, navigation }) => {
        if (route.name !== "SettingsSheet" && route.name !== "NewTaskSheet") {
          return {};
        }

        // Follow the workspace viewport as it resizes; compact iOS keeps sheets.
        // Full height, like Claude's and Codex's new-chat and settings sheets.
        // An open one keeps its presentation, so a fold never closes and reopens it.
        openSheetPresentations.current ??= new Map();
        const flowScreen = keepOpenRoutePresentation(openSheetPresentations.current, {
          routeKey: route.key,
          openRouteKeys: navigation.getState().routes.map((openRoute) => openRoute.key),
          current: usesWorkspaceFlowScreens,
        });
        return flowScreen
          ? { presentation: "card" }
          : {
              ...FORM_SHEET_PRESENTATION_OPTIONS,
              sheetAllowedDetents: [1],
              sheetGrabberVisible: true,
            };
      }}
    />
  );
});

type RootStackType = typeof RootStack;

const navigationPathConfig = {
  screens: createPathConfigForStaticNavigation(RootStack) ?? {},
};

declare module "@react-navigation/native" {
  interface RootNavigator extends RootStackType {}
}
